/** Trusted registry host. Never bundle this module into a generated application. */
import {
  validatedDeploymentOrigin, validStaticHandle, type Query,
} from './deploymentStore_Impure.js';
import {
  registerOrRenewVerifiedDeployment, type TrustedDeploymentAuthority,
  type VerifiedDeploymentLease,
} from './verifiedDeploymentAuthority_Impure.js';
import {
  createRankedVerifiedDeploymentDiscovery,
} from './rankedVerifiedDeployment_Impure.js';
import type {
  CapabilitySelector, VerifiedDiscoveryPolicy,
} from './verifiedCapabilityDiscovery_Impure.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const appPattern = /^[a-z][a-z0-9-]{0,62}$/;
const environments = new Set(['development', 'preview', 'staging', 'production']);
const maxBodyBytes = 2048;
type WakeClaim = { appId: string; deploymentId: string; environment: string; origin: string };

function exactObject(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...fields].sort().join(',');
}
async function requestPayload(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
    'application/json' || Number(request.headers.get('content-length') ?? 0) > maxBodyBytes) {
    throw new Error('Invalid registry payload type or length.');
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBodyBytes) {
    throw new Error('Registry payload exceeds size limit.');
  }
  return JSON.parse(text) as unknown;
}
function wakeClaim(input: unknown): WakeClaim {
  if (!exactObject(input, ['appId', 'deploymentId', 'environment', 'origin']) ||
    typeof input.appId !== 'string' || !appPattern.test(input.appId) ||
    typeof input.deploymentId !== 'string' || !uuidPattern.test(input.deploymentId) ||
    typeof input.environment !== 'string' || !environments.has(input.environment) ||
    typeof input.origin !== 'string') {
    throw new Error('Invalid stable deployment heartbeat identity.');
  }
  return { appId: input.appId, deploymentId: input.deploymentId,
    environment: input.environment, origin: validatedDeploymentOrigin(input.origin) };
}
function lookupSelector(input: unknown): CapabilitySelector {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid verified registry selector.');
  }
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(k => !['appId', 'capabilityId', 'environment',
    'revision', 'deploymentId'].includes(k)) ||
    typeof value.appId !== 'string' || !appPattern.test(value.appId) ||
    !validStaticHandle(value.capabilityId) ||
    typeof value.environment !== 'string' || !environments.has(value.environment) ||
    (value.revision !== undefined && (!Number.isSafeInteger(value.revision) ||
      (value.revision as number) < 1)) ||
    (value.deploymentId !== undefined &&
      (typeof value.deploymentId !== 'string' || !uuidPattern.test(value.deploymentId)))) {
    throw new Error('Invalid verified registry selector.');
  }
  return value as unknown as CapabilitySelector;
}
const json = (body: unknown, status = 200): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

/** Ownership authorization and Luth validation are injected by the real server authority. */
export function createVerifiedRegistryAuthorityHttp(options: {
  query: Query;
  enrollment: TrustedDeploymentAuthority;
  discovery: VerifiedDiscoveryPolicy;
}) {
  if (!options || typeof options.query !== 'function' ||
    typeof options.enrollment?.attest !== 'function' ||
    typeof options.discovery?.authenticate !== 'function') {
    throw new Error('Privileged SQL, Luth grant policy and proof authority required.');
  }
  const ranked = createRankedVerifiedDeploymentDiscovery(options.query, options.discovery);
  async function handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== '/api/ecosystem/registry/heartbeat' &&
        path !== '/api/ecosystem/registry/resolve') return null;
    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    let body: unknown;
    try { body = await requestPayload(request); }
    catch { return json({ error: 'INVALID_REGISTRY_REQUEST' }, 400); }
    if (path.endsWith('/heartbeat')) {
      let claim: WakeClaim;
      try { claim = wakeClaim(body); }
      catch { return json({ error: 'INVALID_DEPLOYMENT' }, 400); }
      try {
        // Untrusted POST fields are compared to an independently Luth-authorized,
        // origin-challenged attestation; the POST never grants its own identity.
        const attested: VerifiedDeploymentLease | null =
          await options.enrollment.attest({ request, claim });
        if (!attested ||
          attested.appId !== claim.appId || attested.deploymentId !== claim.deploymentId ||
          attested.environment !== claim.environment ||
          validatedDeploymentOrigin(attested.origin) !== claim.origin) {
          return json({ error: 'REGISTRATION_DENIED' }, 403);
        }
        await registerOrRenewVerifiedDeployment(options.query, {
          attest: async () => attested,
          authorizeRevocation: options.enrollment.authorizeRevocation,
        }, null);
        // Never change verified origin, capabilities, grants or proof from heartbeat.
        const rows = await options.query<{ deployment_id: string }>([
          'UPDATE skipo_ecosystem.deployments SET',
          'last_refresh_at=GREATEST(last_refresh_at,statement_timestamp())',
          'WHERE deployment_id=$1::uuid AND app_id=$2 AND app_url=$3',
          'AND environment=$4 AND verification_state=\'verified\'',
          'AND verification_proof_digest=$5',
          'AND lease_expires_at > statement_timestamp()',
          'RETURNING deployment_id::text',
        ].join(' '), [
          attested.deploymentId, attested.appId, claim.origin,
          attested.environment, attested.proofDigest,
        ]);
        if (rows.length !== 1 || rows[0].deployment_id !== claim.deploymentId) {
          return json({ error: 'REGISTRATION_CONFLICT' }, 409);
        }
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      } catch {
        return json({ error: 'REGISTRATION_UNAVAILABLE' }, 503);
      }
    }
    let selector: CapabilitySelector;
    try { selector = lookupSelector(body); }
    catch { return json({ error: 'INVALID_SELECTOR' }, 400); }
    try {
      if (!await options.discovery.authenticate(request, selector.appId, selector.environment)) {
        return json({ error: 'LUTH_SESSION_REQUIRED' }, 401);
      }
      const result = await ranked.candidates(request, selector);
      return json(result);
    } catch {
      return json({ error: 'VERIFIED_LOOKUP_UNAVAILABLE' }, 503);
    }
  }
  return { handle };
}
