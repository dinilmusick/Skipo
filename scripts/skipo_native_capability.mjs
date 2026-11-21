// Packaged into native/peer/nodeBeacon.mjs only; never import from Fetch/Workers.
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const APP = /^[a-z][a-z0-9-]{0,62}$/;
const OPERATION = /^[a-z][a-z0-9._:-]{0,127}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BYTES = 65536;
const LOCAL_PATH = '/skipo/capability/v1';
const NETWORK_UNREACHABLE = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL']);

export class NativeCapabilityError extends Error {
  constructor(message, { code = 'INVALID_TARGET', status = 0, unavailable = false, uncertain = false } = {}) {
    super(message); this.name = 'NativeCapabilityError';
    this.code = code; this.status = status;
    this.unavailable = unavailable; this.uncertain = uncertain;
  }
}

// Only observed socket addresses may be routed. Never allow public, multicast,
// DNS, IPv6-mapped or arbitrary beacon-supplied URLs to become endpoints.
export function isPrivatePeerIp(address) {
  if (typeof address !== 'string' || isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254);
}

function validPort(port) { return Number.isInteger(port) && port >= 1024 && port <= 65535; }
function validScope(value) { return typeof value === 'string' && SCOPE.test(value); }
function validInvocation(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    value.schema === 'skipo.capability.v1' &&
    typeof value.requestId === 'string' && REQUEST_ID.test(value.requestId) &&
    typeof value.targetAppId === 'string' && APP.test(value.targetAppId) &&
    typeof value.callerAppId === 'string' && APP.test(value.callerAppId) &&
    typeof value.operation === 'string' && OPERATION.test(value.operation) &&
    validScope(value.workspaceId) && validScope(value.userId) &&
    Object.prototype.hasOwnProperty.call(value, 'input');
}
function response(status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  return { status, bytes };
}
function send(res, result) {
  res.writeHead(result.status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'content-length': result.bytes.length,
  });
  res.end(result.bytes);
}

// TLS keys/certificates and Luth authorization are injected by the native host.
// A verifier must validate token signature/issuer/expiry, target audience,
// user, caller application, operation, workspace grant and revocation.
export class NativeCapabilityHost {
  constructor({ appId, tlsKey, tlsCert, authorize, dispatch,
                host = '127.0.0.1', port = 0, dedupeTtlMs = 300000 } = {}) {
    if (typeof appId !== 'string' || !APP.test(appId) ||
        typeof tlsKey !== 'string' || !tlsKey ||
        typeof tlsCert !== 'string' || !tlsCert ||
        typeof authorize !== 'function' || typeof dispatch !== 'function' ||
        !['127.0.0.1', '0.0.0.0'].includes(host) ||
        !(port === 0 || validPort(port)) ||
        !Number.isInteger(dedupeTtlMs) || dedupeTtlMs < 1000) {
      throw new TypeError('Invalid native capability host configuration');
    }
    this.appId = appId; this.tlsKey = tlsKey; this.tlsCert = tlsCert;
    this.authorize = authorize; this.dispatch = dispatch;
    this.host = host; this.port = port; this.dedupeTtlMs = dedupeTtlMs;
    this.server = null; this.requests = new Map();
  }

  async start() {
    if (this.server) return this.address();
    const server = createHttpsServer({ key: this.tlsKey, cert: this.tlsCert },
      (req, res) => { void this.handle(req, res).catch(() => {
        if (!res.headersSent) send(res, response(500, { error: 'internal_failure' }));
        else res.destroy();
      }); });
    server.requestTimeout = 10000;
    server.headersTimeout = 10000;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, this.host, () => { server.off('error', reject); resolve(); });
      });
      this.server = server;
      return this.address();
    } catch (error) { server.close(); throw error; }
  }

  address() {
    const addr = this.server?.address();
    return addr ? { host: this.host, port: addr.port, appId: this.appId } : null;
  }

  async handle(req, res) {
    if (req.url !== LOCAL_PATH || req.method !== 'POST') {
      send(res, response(404, { error: 'not_found' })); return;
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      send(res, response(415, { error: 'invalid_content_type' })); return;
    }
    const authorization = req.headers.authorization;
    if (typeof authorization !== 'string' ||
        !/^Bearer [A-Za-z0-9._~+\/-]{16,8192}=?=?$/.test(authorization)) {
      send(res, response(401, { error: 'unauthorized' })); return;
    }
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BYTES) {
        send(res, response(413, { error: 'too_large' })); return;
      }
      chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { send(res, response(400, { error: 'invalid_json' })); return; }
    if (!validInvocation(payload) || payload.targetAppId !== this.appId) {
      send(res, response(400, { error: 'invalid_target' })); return;
    }
    let grant;
    try {
      grant = await this.authorize({
        token: authorization.slice(7), audience: this.appId,
        userId: payload.userId, callerAppId: payload.callerAppId,
        operation: payload.operation, workspaceId: payload.workspaceId,
      });
    } catch { send(res, response(403, { error: 'forbidden' })); return; }
    if (!grant || grant.active !== true || grant.granted !== true ||
        grant.revoked !== false || grant.audience !== this.appId ||
        grant.userId !== payload.userId || grant.callerAppId !== payload.callerAppId ||
        grant.operation !== payload.operation || grant.workspaceId !== payload.workspaceId) {
      send(res, response(403, { error: 'forbidden' })); return;
    }
    const key = [grant.userId, grant.callerAppId, grant.workspaceId, payload.requestId].join(':');
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const now = Date.now();
    for (const [k, v] of this.requests) if (v.expiresAt < now) this.requests.delete(k);
    const prior = this.requests.get(key);
    if (prior && prior.hash !== hash) {
      send(res, response(409, { error: 'idempotency_conflict' })); return;
    }
    if (!prior && this.requests.size >= 10000) {
      send(res, response(503, { error: 'capacity' })); return;
    }
    const pending = prior || {
      hash, expiresAt: now + this.dedupeTtlMs,
      promise: Promise.resolve().then(async () => {
        try {
          const output = await this.dispatch({
            operation: payload.operation, input: payload.input,
            context: Object.freeze({ userId: grant.userId, callerAppId: grant.callerAppId,
              workspaceId: grant.workspaceId, audience: grant.audience,
              requestId: payload.requestId }),
          });
          return response(200, { schema: 'skipo.capability.result.v1', requestId: payload.requestId, output });
        } catch {
          return response(500, { error: 'execution_failed', requestId: payload.requestId });
        }
      }),
    };
    if (!prior) this.requests.set(key, pending);
    send(res, await pending.promise);
  }

  async stop() {
    const server = this.server; this.server = null;
    if (server) await new Promise((resolve) => server.close(resolve));
    this.requests.clear();
  }
}

function cloudOrigin(candidate, targetAppId) {
  if (!candidate || candidate.verified !== true || candidate.eligible !== true ||
      candidate.appId !== targetAppId || typeof candidate.url !== 'string') {
    throw new NativeCapabilityError('Unverified cloud candidate');
  }
  let url;
  try { url = new URL(candidate.url); } catch { throw new NativeCapabilityError('Malformed cloud URL'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || url.port) {
    throw new NativeCapabilityError('Malformed cloud target');
  }
  return url;
}

// One authenticated invocation over TLS. LAN requires a previously paired CA
// certificate and identity, never a certificate/fingerprint from UDP metadata.
function requestCapability({ host, port, serverName, caPem, body, token, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: host, port, path: LOCAL_PATH, method: 'POST',
      headers: { 'content-type': 'application/json',
        authorization: `Bearer ${token}`, 'content-length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    };
    if (caPem !== undefined) {
      options.ca = caPem;
      options.servername = serverName;
      options.rejectUnauthorized = true;
    }
    const req = httpsRequest(options, (res) => {
      const chunks = []; let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) req.destroy(Object.assign(new Error('Oversized response'), { code: 'EBADRESPONSE' }));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status === 401 || status === 403) {
          reject(new NativeCapabilityError('Capability authorization denied', { status, code: 'DENIED' })); return;
        }
        if (status !== 200) {
          reject(new NativeCapabilityError('Capability invocation failed', {
            status, code: status === 503 ? 'UNAVAILABLE' : 'TARGET_ERROR',
            unavailable: status === 503, uncertain: true,
          })); return;
        }
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { reject(new NativeCapabilityError('Malformed capability response')); return; }
        if (!parsed || parsed.schema !== 'skipo.capability.result.v1' ||
            parsed.requestId !== JSON.parse(body).requestId ||
            !Object.prototype.hasOwnProperty.call(parsed, 'output')) {
          reject(new NativeCapabilityError('Malformed target response')); return;
        }
        resolve(parsed.output);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Capability timeout'), { code: 'ETIMEDOUT' })));
    req.once('error', (error) => {
      if (error instanceof NativeCapabilityError) { reject(error); return; }
      const unavailable = NETWORK_UNREACHABLE.has(error.code) || error.code === 'ETIMEDOUT';
      const uncertain = !NETWORK_UNREACHABLE.has(error.code);
      reject(new NativeCapabilityError('Capability transport failed', {
        code: error.code || 'TRANSPORT', unavailable, uncertain,
      }));
    });
    req.end(body);
  });
}

function shouldEscalate(error, effect) {
  return error instanceof NativeCapabilityError && error.unavailable &&
    (!error.uncertain || effect === 'read');
}

function validPairing(peer, pairing, appId) {
  return pairing && peer.appId === appId && pairing.appId === appId &&
    peer.instanceId === pairing.instanceId && validPort(peer.capabilityPort) &&
    pairing.capabilityPort === peer.capabilityPort &&
    typeof pairing.caPem === 'string' && pairing.caPem.includes('BEGIN CERTIFICATE') &&
    typeof pairing.serverName === 'string' && /^[a-z0-9.-]{1,253}$/i.test(pairing.serverName) &&
    isPrivatePeerIp(peer.observedAddress);
}

// Always consume the authoritative registry's existing candidate order.
// Never calculate or overwrite DEPM weights here.
export async function invokeNativeCapability({
  targetAppId, callerAppId, workspaceId, userId, operation, input, token,
  requestId, effect, discovery, pairings = new Map(),
  discoveryTimeoutMs = 250, transportTimeoutMs = 1500,
  resolveRankedCloudCandidates,
  invokeTransport = requestCapability,
} = {}) {
  const invocation = { schema: 'skipo.capability.v1', requestId, targetAppId,
    callerAppId, workspaceId, userId, operation, input };
  if (!validInvocation(invocation) || !['read', 'write'].includes(effect) ||
      typeof token !== 'string' || token.length < 16 || token.includes('\n') ||
      !(pairings instanceof Map) || !Number.isInteger(discoveryTimeoutMs) ||
      discoveryTimeoutMs < 0 || discoveryTimeoutMs > 5000 ||
      !Number.isInteger(transportTimeoutMs) || transportTimeoutMs < 50 || transportTimeoutMs > 10000 ||
      typeof resolveRankedCloudCandidates !== 'function' || typeof invokeTransport !== 'function') {
    throw new NativeCapabilityError('Invalid capability invocation contract');
  }
  const body = JSON.stringify(invocation);
  if (Buffer.byteLength(body) > MAX_BYTES) throw new NativeCapabilityError('Capability input too large');
  let peers = [];
  if (discovery) {
    const deadline = Date.now() + discoveryTimeoutMs;
    do {
      peers = discovery.getPeers().filter((p) => p.appId === targetAppId);
      if (peers.length || Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, Math.min(25, Math.max(1, deadline - Date.now()))));
    } while (true);
  }
  peers.sort((a, b) => b.lastSeen - a.lastSeen);
  for (const peer of peers) {
    const pairing = pairings.get(peer.instanceId);
    if (!pairing) continue;
    if (!validPairing(peer, pairing, targetAppId)) {
      throw new NativeCapabilityError('Discovered peer disagrees with pinned pairing');
    }
    try {
      return await invokeTransport({ host: peer.observedAddress, port: peer.capabilityPort,
        caPem: pairing.caPem, serverName: pairing.serverName, token, body,
        timeoutMs: transportTimeoutMs });
    } catch (error) {
      if (!shouldEscalate(error, effect)) throw error;
    }
  }
  const candidates = await resolveRankedCloudCandidates({
    targetAppId, callerAppId, workspaceId, userId, operation,
  });
  if (!Array.isArray(candidates)) throw new NativeCapabilityError('Cloud registry did not return ranked candidates');
  for (const candidate of candidates) {
    const url = cloudOrigin(candidate, targetAppId);
    try {
      return await invokeTransport({ host: url.hostname, port: 443, token, body,
        timeoutMs: transportTimeoutMs });
    } catch (error) {
      if (!shouldEscalate(error, effect)) throw error;
    }
  }
  throw new NativeCapabilityError('No reachable authorized capability target', { code: 'UNAVAILABLE', unavailable: true });
}