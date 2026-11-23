import { createCanonicalApplicationOAuthBff } from '@ultrst-armada/kloks/backend/auth';
import { DEFAULT_LUTH_URL } from '@ultrst-armada/kloks/auth';
import { appId } from '../ecosystem/appIdentity_Pure.js';

export const SKIPO_OAUTH_APP_ID = appId;
export type SkipoVerifiedPrincipal = { id: string; email: string; name?: string };
export type SkipoVerifiedApplicationSession = {
  authenticated: true;
  user: SkipoVerifiedPrincipal;
  session: { id: string; expiresAt?: string };
};

function config(request: Request, env: Record<string, unknown>): Record<string, unknown> {
  // The deployment's APP_URL is immutable authority, never the caller's Host.
  const origin = env.APP_URL;
  if (typeof origin !== 'string' || !origin.trim()) throw new Error('APP_URL_REQUIRED');
  const parsed = new URL(origin);
  if (parsed.origin !== origin || new URL(request.url).origin !== parsed.origin)
    throw new Error('APPLICATION_ORIGIN_MISMATCH');
  // Ensure this consumer always uses Luth's canonical portable BFF, not an
  // application-local authentication database from older deployments.
  return { APP_URL: parsed.origin };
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
  return /(?:^|;\\s*)(?:__Host-)?ultrst_oidc_session=/.test(request.headers.get('cookie') || '');
}

/** A generic Luth UserInfo token is not an audience/workspace operation grant.
 * Only a verified first-party session has a genuine per-session identity. */
export async function getSkipoApplicationSession(
  request: Request, env: Record<string, unknown> = {},
): Promise<SkipoVerifiedApplicationSession | null> {
  if (!hasAppSession(request)) return null;
  try {
    const value = await createCanonicalApplicationOAuthBff(
      request, config(request, env), SKIPO_OAUTH_APP_ID,
    ).getSession(request);
    if (!value?.authenticated || !value.user?.id || !value.user.email ||
        !value.session?.id) return null;
    return { authenticated: true,
      user: { id: value.user.id, email: value.user.email,
        name: typeof value.user.name === 'string' ? value.user.name : undefined },
      session: { id: value.session.id,
        expiresAt: typeof value.session.expiresAt === 'string' ?
          value.session.expiresAt : undefined },
    };
  } catch { return null; }
}

/** Official UserInfo validates machine bearers; never trust a claimed ID or key. */
export async function getSkipoApplicationPrincipal(
  request: Request, env: Record<string, unknown> = {},
  upstream: typeof fetch = fetch,
): Promise<SkipoVerifiedPrincipal | null> {
  if (hasAppSession(request)) {
    return (await getSkipoApplicationSession(request, env))?.user ?? null;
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
        : null;
    // UserInfo never conveys privileged application roles.
    return resolvedId && email
      ? { id: resolvedId, email,
          name: typeof body.name === 'string' ? body.name :
            typeof nested.name === 'string' ? nested.name : undefined }
      : null;
  } catch { return null; }
}
