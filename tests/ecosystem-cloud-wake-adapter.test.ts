import { describe, expect, it, vi } from 'vitest';
import { createEcosystemRuntime } from '../backend/ecosystem/ecosystemRuntime_Impure.js';
import type { Query } from '../backend/ecosystem/deploymentStore_Impure.js';

const deploymentId = '123e4567-e89b-12d3-a456-426614178001';

describe('Skipo app-origin cloud registry integration', () => {
  it('refreshes by external trusted registry without app database credentials', async () => {
    const heartbeat = vi.fn(async () => undefined);
    const query = vi.fn(async () => []) as unknown as Query;
    const runtime = createEcosystemRuntime({
      appId: 'aiko',
      deploymentId,
      deploymentEnvironment: 'production',
      capabilities: { ping: async () => 'pong' },
      authenticate: async () => null,
      cloudRegistry: { heartbeat },
      query: () => query,
    });
    const env = { APP_URL: 'https://aiko.example' };
    await runtime.heartbeat(env, true);
    expect(heartbeat).toHaveBeenCalledWith(env);
    expect(query).not.toHaveBeenCalled();
    await runtime.heartbeat(env, true);
    expect(heartbeat).toHaveBeenCalledTimes(2);
  });

  it('requires persistent deployment identity and environment in cloud mode', async () => {
    const heartbeat = vi.fn(async () => undefined);
    const runtime = createEcosystemRuntime({
      appId: 'aiko',
      capabilities: { ping: async () => 'pong' },
      authenticate: async () => null,
      cloudRegistry: { heartbeat },
    });
    await expect(runtime.heartbeat({ APP_URL: 'https://aiko.example' }, true))
      .rejects.toThrow('persistent deployment ID and environment');
    expect(heartbeat).not.toHaveBeenCalled();
    await expect(runtime.heartbeat({}, true))
      .rejects.toThrow('APP_URL is required');
  });

  it('does not downgrade cloud credentials into legacy ticket invocation', () => {
    const runtime = createEcosystemRuntime({
      appId: 'aiko',
      deploymentId,
      deploymentEnvironment: 'production',
      capabilities: { ping: async () => 'pong' },
      authenticate: async () => null,
      cloudRegistry: { heartbeat: async () => undefined },
    });
    expect(() => runtime.serviceClient({ APP_URL: 'https://aiko.example' }))
      .toThrow('Kloks target authorization boundary');
  });

  it('preserves the legacy no-URL opt-out outside cloud mode', async () => {
    const query = vi.fn(async () => []) as unknown as Query;
    const runtime = createEcosystemRuntime({
      appId: 'aiko', capabilities: { ping: async () => 'pong' },
      authenticate: async () => null, query: () => query,
    });
    await expect(runtime.heartbeat({})).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });
});
