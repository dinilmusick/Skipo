import { afterEach, describe, expect, it, vi } from 'vitest';

const APP_ORIGIN = 'https://app.example.test';

async function loadScaffoldClient() {
  vi.resetModules();
  return await import('../scaffolds/vite/src/libraries/client/universalInitialization.js');
}

const discoverResponse = {
  application: { appId: 'my-app' },
  issuer: 'https://luth.example.test/api/auth',
};
const configResponse = {
  application: { appId: 'my-app' },
  principal: { userId: 'user-1' },
};

describe('scaffold universal initialization client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('discovers and configures over same-origin fetch without any bearer', async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), APP_ORIGIN);
      requests.push({ path: url.pathname, init: init ?? {} });
      expect(url.origin).toBe(APP_ORIGIN);
      expect(init?.credentials).toBe('same-origin');
      expect(new Headers(init?.headers).get('authorization')).toBeNull();
      return new Response(JSON.stringify(
        url.pathname === '/api/auth/oidc/discovery' ? discoverResponse : configResponse,
      ), { status: 200 });
    });
    const { universalInitialization } = await loadScaffoldClient();
    const discovery = await universalInitialization.discover();
    expect(discovery.application.appId).toBe('my-app');
    expect(discovery.issuer).toBe('https://luth.example.test/api/auth');
    const configuration = await universalInitialization.configuration();
    expect(configuration.principal.userId).toBe('user-1');
    expect(requests.map(r => r.path)).toEqual([
      '/api/auth/oidc/discovery', '/api/initialization/config',
    ]);
    for (const request of requests) {
      expect(new Headers(request.init.headers).get('authorization')).toBeNull();
    }
  });

  it('fails closed when a response binds to a different application id', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      application: { appId: 'another-app' },
      issuer: 'https://luth.example.test/api/auth',
    }), { status: 200 }));
    const { universalInitialization } = await loadScaffoldClient();
    await expect(universalInitialization.discover())
      .rejects.toThrow('APP_IDENTITY_UNVERIFIED');
  });

  it('fails closed on unauthenticated configuration', async () => {
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ error: 'AUTHENTICATION_REQUIRED' }), { status: 401 },
    ));
    const { universalInitialization } = await loadScaffoldClient();
    await expect(universalInitialization.configuration())
      .rejects.toThrow('AUTHENTICATION_REQUIRED');
  });

  it('fails closed on backend unavailability instead of faking configuration', async () => {
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 503 }));
    const { universalInitialization } = await loadScaffoldClient();
    await expect(universalInitialization.configuration())
      .rejects.toThrow('APPLICATION_CONFIGURATION_UNAVAILABLE');
  });
});
