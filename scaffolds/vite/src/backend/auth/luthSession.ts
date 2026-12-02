import { getSkipoApplicationPrincipal, getSkipoApplicationSession } from './applicationOAuthBff.js';
import { verifyLuthOAuthAccessToken } from '@ultrst-armada/kloks/backend/auth';
import appConfig from '../../../config.json' with { type: 'json' };

const PUBLIC_PATHS = new Set(['/health', '/api/health', '/api/public/routes']);

/** The Kloks first-party app session is the only browser identity authority.
 * Machine callers may use a Luth OAuth bearer verified at UserInfo. */
export async function getLuthSession(
  request: Request, env: Record<string, unknown> = {},
) {
  return getSkipoApplicationSession(request, env);
}

/** Never use a caller-supplied x-user-id, account ID, API key or query token. */
export async function authenticateLuthRequest(
  request: Request, env: Record<string, unknown> = {},
): Promise<{ request?: Request; status?: number; error?: string }> {
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith('/api/') || request.method === 'OPTIONS' ||
      PUBLIC_PATHS.has(pathname) || pathname.startsWith('/api/public/routes/')) {
    return { request };
  }
  const user = await getSkipoApplicationPrincipal(request, env);
  if (!user) return { status: 401, error: 'Verified application session or Luth OAuth bearer required.' };

  const headers = new Headers(request.headers);
  headers.delete('x-user-id');
  headers.delete('x-user-email');
  headers.delete('x-user-role');
  headers.delete('x-session-id');
  headers.delete('x-app-id');
  // A generic UserInfo bearer is checked by Luth, but must never be
  // accidentally reused as a target-specific cross-app grant.
  headers.delete('authorization');
  headers.set('x-user-id', user.id);
  headers.set('x-user-email', user.email);
  headers.set('x-user-role', 'user');
  return { request: new Request(request, { headers }) };
}

/**
 * Shared external-MCP principal resolver.
 * First-party browser requests use the app's verified opaque Luth session.
 * External OAuth clients present live UserInfo-verified bearer tokens; these
 * authenticate identity only, never roles, workspace grants or UI consent.
 * A forged/expired app cookie never falls back to a bearer.
 */
export async function getExternalLuthPrincipal(
  request: Request, env: Record<string, unknown> = {},
): Promise<{ userId: string; sessionId?: string; roles: readonly string[] } | null> {
  if (/(?:^|;\s*)(?:__Host-)?ultrst_oidc_session=/.test(request.headers.get('cookie') || '')) {
    const session = await getLuthSession(request, env);
    return session?.user?.id && session.session?.id
      ? { userId: String(session.user.id), sessionId: String(session.session.id), roles: [] }
      : null;
  }
  const token = request.headers.get('authorization')?.trim() ?? '';
  if (!/^Bearer\s+[A-Za-z0-9._~-]{16,2048}$/i.test(token)) return null;
  const principal = await verifyLuthOAuthAccessToken(token, fetch, { skipoConfig: appConfig });
  return principal?.id ? { userId: principal.id, roles: [] } : null;
}
