import { beforeEach, describe, expect, it, vi } from 'vitest';

const verifyToken = vi.hoisted(() => vi.fn());
const sessionFor = vi.hoisted(() => vi.fn());
vi.mock('@ultrst-armada/kloks/backend/auth', () => ({
  verifyLuthOAuthAccessToken: verifyToken,
  createCanonicalApplicationOAuthBff: () => ({ getSession: sessionFor }),
}));

import { getExternalLuthPrincipal as generatedExternal } from
  '../scaffolds/vite/src/backend/auth/luthSession.js';
import { getExternalLuthPrincipal as rootExternal } from
  '../src/backend/auth/luthSession.js';

const sample = {
  token: 'Bearer valid_luth_access_token_123456',
  user: { id: 'alice', email: 'alice@example.test', name: 'Alice' },
};
const request = (headers?: HeadersInit) => new Request('https://unregistered-mcp-client.example/mcp', { headers });
const cookie = '__Host-ultrst_oidc_session=opaque_verified_cookie';
const env = { APP_URL: 'https://unregistered-mcp-client.example' };

beforeEach(() => {
  verifyToken.mockReset();
  sessionFor.mockReset();
});

describe.each([
  ['framework-root', rootExternal],
  ['generated-application', generatedExternal],
])('Skipo %s canonical external OAuth principal', (_name, resolve) => {
  it('revalidates a real OAuth bearer without requiring first-party cookie or app origin allowlist', async () => {
    verifyToken.mockResolvedValue(sample.user);
    const result = await resolve(request({ authorization: sample.token }), {});
    expect(result).toEqual({ userId: 'alice', roles: [] });
    expect(result).not.toHaveProperty('sessionId');
    expect(verifyToken).toHaveBeenCalledTimes(1);
    expect(verifyToken).toHaveBeenCalledWith(
      sample.token,
      expect.any(Function),
      expect.objectContaining({
        skipoConfig: expect.objectContaining({
          authentication: expect.objectContaining({ luthUrls: expect.any(Array) }),
        }),
      }),
    );
    expect(sessionFor).not.toHaveBeenCalled();
  });

  it('rejects malformed, revoked and expired external bearer without synthesizing privileges', async () => {
    for (const token of ['Bearer short', 'Basic trusted:yes', 'Bearer test bad token']) {
      expect(await resolve(request({ authorization: token }), {})).toBeNull();
    }
    expect(verifyToken).not.toHaveBeenCalled();
    verifyToken.mockResolvedValue(null);
    expect(await resolve(request({ authorization: sample.token }), {})).toBeNull();
    expect(verifyToken).toHaveBeenCalledTimes(1);
  });

  it('uses a genuine verified first-party app session only when the app cookie is present', async () => {
    sessionFor.mockResolvedValue({
      authenticated: true, user: sample.user,
      session: { id: 'live-login-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    const result = await resolve(request({ cookie, authorization: sample.token }), env);
    expect(result).toEqual({ userId: 'alice', sessionId: 'live-login-1', roles: [] });
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('does not downgrade a forged/expired cookie to an otherwise valid bearer token', async () => {
    sessionFor.mockResolvedValue(null);
    verifyToken.mockResolvedValue(sample.user);
    const result = await resolve(request({ cookie, authorization: sample.token }), env);
    expect(result).toBeNull();
    expect(verifyToken).not.toHaveBeenCalled();
  });
});
