import { getSkipoApplicationPrincipal, getSkipoApplicationSession } from './applicationOAuthBff.js';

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
