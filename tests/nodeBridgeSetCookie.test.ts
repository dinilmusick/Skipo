import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchNodeRequest as dispatchRootNodeRequest,
  writeWebResponse as writeRootWebResponse,
} from '../src/providers/nodeRequestAdapter.js';
import {
  dispatchNodeRequest as dispatchViteNodeRequest,
  writeWebResponse as writeViteWebResponse,
} from '../scaffolds/vite/src/providers/nodeRequestAdapter.js';
import { startGoogleDriveAuthorization } from '../scaffolds/vite/src/backend/storage/canonicalCapabilityRoutes.js';

afterEach(() => {
  vi.restoreAllMocks();
});

async function captureServerResponse(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
): Promise<{ status: number; setCookies: string[] }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/api/auth/oidc/callback`, {
      redirect: 'manual',
    });
    return {
      status: response.status,
      setCookies: response.headers.getSetCookie(),
    };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('Node HTTP bridges preserve multi-Set-Cookie headers', () => {
  it.each([
    ['root dispatchNodeRequest', dispatchRootNodeRequest],
    ['vite dispatchNodeRequest', dispatchViteNodeRequest],
  ])('%s preserves both session and cleared flow Set-Cookie headers', async (_label, dispatch) => {
    const fetchHandler = async () => {
      const headers = new Headers({
        location: 'https://app.example.test/',
        'cache-control': 'no-store',
      });
      headers.append('set-cookie', '__Host-ultrst_oidc_session=s1.salt.sig; Path=/; HttpOnly; SameSite=Lax; Secure');
      headers.append('set-cookie', '__Host-ultrst_oidc_flow=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure');
      return new Response(null, { status: 302, headers });
    };

    const result = await captureServerResponse((req, res) => dispatch(req, res, fetchHandler, {}));
    expect(result.status).toBe(302);
    expect(result.setCookies).toHaveLength(2);
    expect(result.setCookies[0]).toContain('__Host-ultrst_oidc_session=s1.salt.sig');
    expect(result.setCookies[1]).toContain('__Host-ultrst_oidc_flow=;');
  });

  it.each([
    ['root writeWebResponse', writeRootWebResponse],
    ['vite writeWebResponse', writeViteWebResponse],
  ])('%s preserves multiple Set-Cookie headers via node:http', async (_label, writeResponse) => {
    const result = await captureServerResponse(async (_req, res) => {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', '__Host-ultrst_oidc_session=opaque; Path=/; HttpOnly');
      headers.append('set-cookie', '__Host-ultrst_oidc_issuer=https%3A%2F%2Fluth.example; Path=/; HttpOnly');
      await writeResponse(res, new Response(JSON.stringify({ ok: true }), { status: 200, headers }));
    });
    expect(result.status).toBe(200);
    expect(result.setCookies).toHaveLength(2);
    expect(result.setCookies[0]).toContain('__Host-ultrst_oidc_session=opaque');
    expect(result.setCookies[1]).toContain('__Host-ultrst_oidc_issuer=');
  });
});

describe('Canonical storage Google Drive authorization without APP_URL dependency', () => {
  it('succeeds when env.APP_URL is absent or differs from request origin', async () => {
    const requestAuthorization = vi.fn(async () => ({
      authorizationUrl: 'https://luth.example.test/api/storage/connections/google/start?state=signed',
    }));
    const env = {
      APP_URL: 'http://localhost:3000',
      CANONICAL_STORAGE_BROKER: { requestAuthorization },
    };
    const result = await startGoogleDriveAuthorization(
      'user-1',
      'https://deployed-app.workers.dev/settings',
      env,
      'https://deployed-app.workers.dev',
    );
    expect(result.authorizationUrl).toContain('https://luth.example.test/api/storage/connections/google/start');
    expect(requestAuthorization).toHaveBeenCalledWith({
      verifiedUserId: 'user-1',
      applicationId: 'my-app',
      returnTo: 'https://deployed-app.workers.dev/settings',
    });
  });

  it('still rejects cross-origin returnTo when requestOrigin is provided and rejects insecure http non-loopback', async () => {
    const broker = { requestAuthorization: vi.fn() };
    await expect(
      startGoogleDriveAuthorization('user-1', 'https://attacker.invalid/cb', { CANONICAL_STORAGE_BROKER: broker }, 'https://app.example.test'),
    ).rejects.toThrow(/OAuth return URI/);
    await expect(
      startGoogleDriveAuthorization('user-1', 'http://insecure.example.test/cb', { CANONICAL_STORAGE_BROKER: broker }),
    ).rejects.toThrow(/OAuth return URI/);
  });
});
