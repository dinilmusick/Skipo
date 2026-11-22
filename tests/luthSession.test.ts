import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@ultrst-armada/kloks/auth', () => ({
  DEFAULT_LUTH_URL: 'https://luth.example.test',
}));

import { authenticateLuthRequest } from '../scaffolds/vite/src/backend/auth/luthSession';
import { handleSkipoApplicationOAuth } from '../scaffolds/vite/src/backend/auth/applicationOAuthBff';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('Skipo Vite canonical Luth boundary', () => {
  it('rejects requests without a Luth credential', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;
    const result = await authenticateLuthRequest(new Request('https://app.example.test/api/workspaces'));
    expect(result.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses verified Luth identity instead of caller-controlled identity headers', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      sub: 'verified-user',
      email: 'verified@example.test',
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;

    const request = new Request('https://app.example.test/api/workspaces', {
      headers: {
        authorization: 'Bearer luth-session-token',
        'x-user-id': 'attacker-user',
        'x-user-role': 'admin',
      },
    });
    const result = await authenticateLuthRequest(request);
    expect(result.status).toBeUndefined();
    const headers = new Headers(result.request?.headers);
    expect(headers.get('x-user-id')).toBe('verified-user');
    expect(headers.get('x-user-email')).toBe('verified@example.test');
    expect(headers.get('x-user-role')).toBe('user');
  });

  it('does not authenticate static assets or public health requests', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;
    const asset = await authenticateLuthRequest(new Request('https://app.example.test/assets/app.js'));
    const health = await authenticateLuthRequest(new Request('https://app.example.test/api/health'));
    expect(asset.request).toBeDefined();
    expect(health.request).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delegates canonical OIDC routes to Kloks BFF', async () => {
    const request = new Request('https://app.example.test/api/auth/oidc/discovery');
    const response = await handleSkipoApplicationOAuth(request);
    expect(response).toBeDefined();
    expect(response?.status).toBeLessThan(500);
  });

  it('never provides application-local administrator login', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as typeof fetch;
    const request = new Request('https://app.example.test/api/auth/admin/login', { method: 'POST' });
    const response = await handleSkipoApplicationOAuth(request);
    expect(response).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
