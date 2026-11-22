import { createCanonicalApplicationOAuthBff } from '@ultrst-armada/kloks/backend/auth';
import { DEFAULT_LUTH_URL } from '@ultrst-armada/kloks/auth';
import { appId } from '../ecosystem/appIdentity_Pure.js';

export const SKIPO_OAUTH_APP_ID = appId;
export type SkipoVerifiedPrincipal = { id: string; email: string; name?: string; roles?: string[] };

function config(request: Request, env: Record<string, unknown>): Record<string, unknown> {
  return { ...env, APP_URL: env.APP_URL || new URL(request.url).origin };
}

/** Kloks owns the public-client PKCE flow and the first-party HttpOnly cookie. */
export async function handleSkipoApplicationOAuth(
  request: Request, env: Record<string, unknown> = {},
): Promise<Response | null> {
  if (!new URL(request.url).pathname.startsWith('/api/auth/oidc/')) return null;
  try {
    return await createCanonicalApplicationOAuthBff(
      request, config(request, env), SKIPO_OAUTH_APP_ID,
    ).handle(request);
  } catch {
    return Response.json({ error: 'CANONICAL_APPLICATION_OAUTH_UNAVAILABLE' }, {
      status: 503, headers: { 'cache-control': 'no-store' },
    });
  }
}

function hasAppSession(request: Request) {
  return /(?:^|;\s*)(?:__Host-)?(?:ultrst_oidc_session|luth-session)=/.test(request.headers.get('cookie') || '');
}

/** Official UserInfo validates machine bearers; never trust a claimed ID or key. */
export async function getSkipoApplicationPrincipal(
  request: Request, env: Record<string, unknown> = {},
  upstream: typeof fetch = fetch,
): Promise<SkipoVerifiedPrincipal | null> {
  if (hasAppSession(request)) {
    try {
      const session = await createCanonicalApplicationOAuthBff(
        request, config(request, env), SKIPO_OAUTH_APP_ID,
      ).getSession(request);
      if (session?.authenticated && session.user?.id && session.user.email) {
        return {
          id: session.user.id,
          email: session.user.email,
          name: session.user.name,
          roles: Array.isArray((session.user as any).roles) ? (session.user as any).roles : undefined,
        };
      }
    } catch { /* Fail closed on an invalid or unavailable first-party session. */ }
    return null;
  }
  const bearer = /^Bearer\s+([A-Za-z0-9._~-]+)$/i.exec(
    request.headers.get('authorization') || '',
  );
  if (!bearer) return null;
  try {
    const response = await upstream(
      DEFAULT_LUTH_URL.replace(/\/$/, '') + '/api/auth/oauth2/userinfo', {
        method: 'GET', credentials: 'omit', redirect: 'manual', cache: 'no-store',
        headers: { authorization: 'Bearer ' + bearer[1], accept: 'application/json' },
      },
    );
    if (!response.ok) return null;
    const body = await response.json() as Record<string, unknown>;
    const nested = (typeof body.user === 'object' && body.user !== null) ? body.user as Record<string, unknown> : {};
    const resolvedId = typeof body.sub === 'string' && body.sub.length > 0
      ? body.sub
      : typeof body.id === 'string' && body.id.length > 0
        ? body.id
        : typeof nested.id === 'string' && nested.id.length > 0
          ? nested.id
          : null;
    const email = typeof body.email === 'string' && body.email.length > 0
      ? body.email
      : typeof nested.email === 'string' && nested.email.length > 0
        ? nested.email
        : 'user@application.local';
    const roles = Array.isArray(body.roles)
      ? body.roles.map(String)
      : Array.isArray(nested.roles)
        ? nested.roles.map(String)
        : undefined;
    return resolvedId
      ? {
          id: resolvedId,
          email,
          name: typeof body.name === 'string' ? body.name : typeof nested.name === 'string' ? nested.name : undefined,
          roles,
        }
      : null;
  } catch { return null; }
}
