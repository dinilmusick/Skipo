import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Query, StaticCapabilityDescriptor } from '../backend/ecosystem/deploymentStore_Impure.js';
import {
  createRankedVerifiedDeploymentDiscovery, invokeRankedCandidates,
} from '../backend/ecosystem/rankedVerifiedDeployment_Impure.js';
import { createAuthenticatedCloudRegistryClient } from
  '../backend/ecosystem/cloudRegistryTransport_Impure.js';
import { createVerifiedRegistryAuthorityHttp } from
  '../backend/ecosystem/verifiedRegistryAuthorityHttp_Impure.js';
import type { VerifiedDiscoveryPolicy } from
  '../backend/ecosystem/verifiedCapabilityDiscovery_Impure.js';

const first = '123e4567-e89b-12d3-a456-426614178001';
const second = '123e4567-e89b-12d3-a456-426614178002';
const descriptor: StaticCapabilityDescriptor = {
  id: 'compose.run', description: 'Verified operation',
  inputSchema: {}, outputSchema: {},
  invocation: { serviceId: 'compose', operationId: 'run' },
};
const rows = [
  { deployment_id: first, revision: 3, score: 10 },
  { deployment_id: second, revision: 5, score: 90 },
];
const urls: Record<string, string> = {
  [first]: 'https://aiko-one.example', [second]: 'https://aiko-two.example',
};
const identity = { userId: 'alice', sessionId: 'session-1', callerAppId: 'srkl',
  sourceWorkspaceId: 'source', targetWorkspaceId: 'target' };
const selector = { appId: 'aiko', capabilityId: 'compose.run',
  environment: 'production' as const };
const request = new Request('https://registry.example/api/ecosystem/registry/resolve', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(selector),
});
const policy = (): VerifiedDiscoveryPolicy => ({
  authenticate: vi.fn(async () => identity),
  authorize: vi.fn(async () => true),
});
const query = () => vi.fn(async (sql: string, args: unknown[]) => {
  if (sql.includes('deployment_route_weights')) return rows;
  return [{ deployment_id: args[4], revision: args[3],
    app_url: urls[String(args[4])], descriptor }];
}) as unknown as Query;
const candidates = [
  { deploymentId: second, url: urls[second], revision: 5, descriptor },
  { deploymentId: first, url: urls[first], revision: 3, descriptor },
];

describe('persisted DEPM ranked verified registry', () => {
  it('orders by stored DEPM scores and pins each current immutable revision', async () => {
    const q = query();
    const found = await createRankedVerifiedDeploymentDiscovery(q, policy())
      .candidates(request, selector);
    expect(found).toEqual(candidates);
    const calls = vi.mocked(q).mock.calls;
    expect(calls[0]![0]).toContain('w.score DESC');
    expect(calls[0]![0]).toContain('JOIN skipo_ecosystem.deployment_route_weights');
    expect(calls[0]![0]).toContain("w.computed_at > statement_timestamp() - interval '3 hours'");
    expect(calls[0]![0]).toContain("d.verification_state='verified'");
    expect(calls[0]![0]).toContain('d.lease_expires_at > statement_timestamp()');
    expect(calls[0]![0]).toContain("apps.status='active'");
    expect(calls[0]![0]).toContain('ORDER BY revision DESC LIMIT 1');
    expect(calls.slice(1).map((c) => c[1][4])).toEqual([second, first]);
    expect(calls.every(([sql]) => !/calculateProviderCapacity|computeWeight/i.test(sql))).toBe(true);
  });

  it('refuses anonymous, revoked grants, changed identities and forged targets', async () => {
    const none = policy();
    none.authenticate = vi.fn(async () => null);
    const q = query();
    expect(await createRankedVerifiedDeploymentDiscovery(q, none)
      .candidates(request, selector)).toEqual([]);
    expect(q).not.toHaveBeenCalled();
    const denied = policy();
    denied.authorize = vi.fn(async () => false);
    expect(await createRankedVerifiedDeploymentDiscovery(query(), denied)
      .candidates(request, selector)).toEqual([]);
    const changed = policy();
    let call = 0;
    changed.authenticate = vi.fn(async () => ({ ...identity, sessionId:
      ++call === 1 ? 'session-1' : 'revoked-session' }));
    expect(await createRankedVerifiedDeploymentDiscovery(query(), changed)
      .candidates(request, selector)).toEqual([]);
    const forged = vi.fn(async () => [{ ...rows[0], score: Infinity }]) as unknown as Query;
    await expect(createRankedVerifiedDeploymentDiscovery(forged, policy())
      .candidates(request, selector)).rejects.toThrow('Malformed');
    await expect(createRankedVerifiedDeploymentDiscovery(query(), policy())
      .candidates(request, { ...selector, deploymentId: 'malformed' })).rejects.toThrow();
  });

  it('tries next ranked target after safe timeout but stops on 401/403', async () => {
    const transport = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('timeout'), { name: 'TimeoutError' })).mockResolvedValueOnce('ok');
    const result = await invokeRankedCandidates(candidates, transport, {
      readOnly: true, revalidate: async () => true,
    });
    expect(result).toEqual({ candidate: candidates[1], value: 'ok' });
    expect(transport.mock.calls.map(([c]) => c.deploymentId)).toEqual([second, first]);
    const denied = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('forbidden'), { status: 403 }));
    await expect(invokeRankedCandidates(candidates, denied, {
      readOnly: true, revalidate: async () => true,
    })).rejects.toThrow('forbidden');
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it('never replays a potentially executed write without verified durable dedup', async () => {
    const execution = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('timeout'), { name: 'TimeoutError' })).mockResolvedValueOnce('ok');
    await expect(invokeRankedCandidates(candidates, execution, {
      readOnly: false, idempotencyKey: 'one-key',
      revalidate: async () => true,
    })).rejects.toThrow('timeout');
    expect(execution).toHaveBeenCalledTimes(1);
    const safe = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('timeout'), { name: 'TimeoutError' })).mockResolvedValueOnce('ok');
    expect((await invokeRankedCandidates(candidates, safe, {
      readOnly: false, idempotencyKey: 'one-key',
      verifyReplaySafe: async () => true, revalidate: async () => true,
    })).value).toBe('ok');
    const grant = vi.fn();
    await expect(invokeRankedCandidates(candidates, grant, {
      readOnly: true, revalidate: async () => false,
    })).rejects.toThrow('authorization changed');
    expect(grant).not.toHaveBeenCalled();
  });

  it('makes malformed origins and non-transient errors terminal', async () => {
    const malformed = [{ ...candidates[0]!, url: 'http://localhost' }, candidates[1]!];
    const inv = vi.fn();
    await expect(invokeRankedCandidates(malformed, inv, {
      readOnly: true, revalidate: async () => true,
    })).rejects.toThrow();
    expect(inv).not.toHaveBeenCalled();
    const failure = vi.fn().mockRejectedValue(Object.assign(
      new Error('invalid input'), { status: 422 }));
    await expect(invokeRankedCandidates(candidates, failure, {
      readOnly: true, revalidate: async () => true,
    })).rejects.toThrow('invalid input');
    expect(failure).toHaveBeenCalledTimes(1);
  });

  it('uses only APP_URL at the app and a fresh Luth access credential', async () => {
    const send = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }));
    const bearer = vi.fn(async () => 'luth-access-token');
    const cloud = createAuthenticatedCloudRegistryClient({
      registryOrigin: 'https://registry.example', appId: 'aiko',
      deploymentId: first, environment: 'production', getLuthBearer: bearer,
      send: send as typeof fetch,
    });
    await cloud.heartbeat({ APP_URL: 'https://aiko-one.example' });
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe('https://registry.example/api/ecosystem/registry/heartbeat');
    const options = init as RequestInit;
    expect(JSON.parse(String(options.body))).toEqual({
      appId: 'aiko', deploymentId: first,
      environment: 'production', origin: 'https://aiko-one.example',
    });
    expect(options.headers).toMatchObject({ authorization: 'Bearer luth-access-token' });
    expect(bearer).toHaveBeenCalledOnce();
    await expect(cloud.heartbeat({ APP_URL: 'https://localhost' })).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
    cloud.stop();
  });

  it('fails closed without Luth token or on registry 401/403', async () => {
    const denied = createAuthenticatedCloudRegistryClient({
      registryOrigin: 'https://registry.example', appId: 'aiko',
      deploymentId: first, environment: 'production',
      getLuthBearer: async () => null,
      send: vi.fn() as typeof fetch,
    });
    await expect(denied.heartbeat({ APP_URL: urls[first] })).rejects.toThrow('Luth');
    const forbidden = createAuthenticatedCloudRegistryClient({
      registryOrigin: 'https://registry.example', appId: 'aiko',
      deploymentId: first, environment: 'production',
      getLuthBearer: async () => 'valid-token',
      send: vi.fn(async () => new Response(null, { status: 403 })) as typeof fetch,
    });
    await expect(forbidden.heartbeat({ APP_URL: urls[first] })).rejects.toMatchObject({status:403});
  });

  it('requires a fresh independent proof and never trusts posted origin/identity', async () => {
    const q = vi.fn(async (sql: string) =>
      sql.includes('RETURNING deployment_id') ? [{ deployment_id: first }] : []) as unknown as Query;
    const attestation = { appId: 'aiko', deploymentId: first,
      origin: urls[first], environment: 'production' as const,
      proofDigest: 'a'.repeat(64),
      leaseExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
    const attest = vi.fn(async () => attestation);
    const server = createVerifiedRegistryAuthorityHttp({
      query: q, enrollment: {
        attest, authorizeRevocation: async () => null,
      }, discovery: policy(),
    });
    const makeRequest = (origin: string) => new Request(
      'https://registry.example/api/ecosystem/registry/heartbeat', {
        method: 'POST', headers: { 'content-type':'application/json' },
        body: JSON.stringify({ appId:'aiko', deploymentId:first,
          environment:'production', origin }),
      });
    expect((await server.handle(makeRequest('https://forged.example')))?.status).toBe(403);
    expect(q).not.toHaveBeenCalled();
    expect((await server.handle(makeRequest(urls[first])))?.status).toBe(204);
    const calls = vi.mocked(q).mock.calls;
    expect(calls[0]![0]).toContain('ON CONFLICT (deployment_id) DO UPDATE');
    expect(calls[1]![0]).toContain("verification_state='verified'");
    expect(calls[1]![0]).not.toContain('SET app_url');
    expect(calls[1]![0]).not.toContain('SET capabilities');
  });

  it('keeps cloud generated transport mirrored and trusted authority server-only', () => {
    for (const file of ['cloudRegistryTransport_Impure.ts','ecosystemRuntime_Impure.ts']) {
      expect(readFileSync('backend/ecosystem/' + file, 'utf8')).toBe(
        readFileSync('scaffolds/vite/src/backend/ecosystem/generated/' + file, 'utf8'));
    }
    const root = 'scaffolds/vite/src/backend/ecosystem/generated/';
    expect(readFileSync('scripts/sync-ecosystem-runtime.py', 'utf8'))
      .toContain('cloudRegistryTransport_Impure.ts');
    expect(() => readFileSync(root+'verifiedRegistryAuthorityHttp_Impure.ts', 'utf8'))
      .toThrow();
  });
});
