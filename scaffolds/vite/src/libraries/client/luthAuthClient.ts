import { createApplicationAuthClient } from '@ultrst-armada/kloks/auth';
export const SKIPO_ECOSYSTEM_ID = 'ultrst-armada';
export const SKIPO_APPLICATION_ID = 'my-app';
export const getSkipoApplicationId = () => SKIPO_APPLICATION_ID;

/** Browser never receives an access token; Kloks owns the first-party HttpOnly cookie. */
export const luthAuthClient = createApplicationAuthClient();

export async function luthFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input),
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin);
  if (!url.pathname.startsWith('/api/') ||
      (typeof window !== 'undefined' && url.origin !== window.location.origin)) {
    throw new Error('CROSS_ORIGIN_APPLICATION_API_REQUEST_DENIED');
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  for (const key of ['authorization', 'x-user-id', 'x-api-key', 'x-session-token']) headers.delete(key);
  return fetch(url.pathname + url.search, {
    ...init, headers, credentials: 'same-origin', cache: 'no-store',
  });
}
