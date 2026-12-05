import { createCanonicalApplicationOAuthBff, verifyLuthOAuthAccessToken } from '@ultrst-armada/kloks/backend/auth';
import appConfig from '../../../config.json' with { type: 'json' };
import { appId } from '../ecosystem/appIdentity_Pure.js';

export const SKIPO_OAUTH_APP_ID = appId;
export type SkipoVerifiedPrincipal = { id: string; email: string; name?: string };
export type SkipoVerifiedApplicationSession = {
  authenticated: true;
  user: SkipoVerifiedPrincipal;
  session: { id: string; expiresAt?: string };
};

function originValidatedEnv(request: Request, _env: Record<string, unknown>): Record<string, unknown> {
  const origin = new URL(request.url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback)) {
    throw new Error('INVALID_APPLICATION_ORIGIN');
  }
  // Luth owns OAuth state and sealed session authority; never pass APP_URL or app DBs.
  return {};
}

export async function createSkipoGoogleDriveAuthorizationRequest(
  request: Request,
  env: Record<string, unknown> = {},
  returnTo: string,
): Promise<{ authorizationUrl: string; expiresAt: string; setCookieHeader?: string }> {
  return createCanonicalApplicationOAuthBff(
    request,
    originValidatedEnv(request, env),
    SKIPO_OAUTH_APP_ID,
    appConfig,
  ).createGoogleDriveAuthorizationRequest(request, { returnTo });
}

/** Kloks owns the public-client PKCE flow and the first-party HttpOnly cookie. */
export async function handleSkipoApplicationOAuth(
  request: Request, env: Record<string, unknown> = {},
): Promise<Response | null> {
  // The same canonical Kloks OAuth BFF also serves same-origin universal
  // initialization: /api/auth/oidc/discovery and /api/initialization/config.
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith('/api/auth/oidc/') &&
      pathname !== '/api/initialization/config') return null;
  try {
    return await createCanonicalApplicationOAuthBff(
      request, originValidatedEnv(request, env), SKIPO_OAUTH_APP_ID, appConfig,
    ).handle(request);
  } catch {
    return Response.json({ error: 'CANONICAL_APPLICATION_OAUTH_UNAVAILABLE' }, {
      status: 503, headers: { 'cache-control': 'no-store' },
    });
  }
}

function hasAppSession(request: Request) {
  return /(?:^|;\s*)(?:__Host-)?ultrst_oidc_session=/.test(request.headers.get('cookie') || '');
}

/** A generic Luth UserInfo token is not an audience/workspace operation grant.
 * Only a verified first-party session has a genuine per-session identity. */
export async function getSkipoApplicationSession(
  request: Request, env: Record<string, unknown> = {},
): Promise<SkipoVerifiedApplicationSession | null> {
  if (!hasAppSession(request)) return null;
  try {
    const value = await createCanonicalApplicationOAuthBff(
      request, originValidatedEnv(request, env), SKIPO_OAUTH_APP_ID, appConfig,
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

  const bearer = request.headers.get('authorization')?.trim() || '';
  if (!/^Bearer\s+[A-Za-z0-9._~-]{16,2048}$/i.test(bearer)) return null;
  // Kloks is the sole resource-server token verifier; never accept
  // UserInfo fallback identifiers, app-local role claims or a redirect.
  return verifyLuthOAuthAccessToken(bearer, upstream, { skipoConfig: appConfig });

}
