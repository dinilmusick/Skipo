// skipo:begin auth-imports
import { ecosystem } from '../ecosystem/AppEcosystem_Impure.js';
import { handleUiSessionRequest } from '@ultrst-armada/kloks/backend/ui-session';
import { normalizeSystemEnvironment } from '@ultrst-armada/kloks/backend/resolver';
import {
  createSkipoGoogleDriveAuthorizationRequest,
  handleSkipoApplicationOAuth,
} from '../auth/applicationOAuthBff.js';
import { appId } from '../ecosystem/appIdentity_Pure.js';
import { authenticateLuthRequest } from '../auth/luthSession.js';
import { fetch as universalFetch } from '../../app.js';
// skipo:end auth-imports
// skipo:begin workspace-imports
import {
  listWorkspaces, createWorkspace, deleteWorkspace, invokeStorage,
} from '../storage/canonicalCapabilityRoutes.js';
import { decodeStorageRequest, encodeStorageResponse } from '../storage/storageHttpCodec.js';
// skipo:end workspace-imports

export interface Env {
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  [key: string]: unknown;
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Request-Id',
};
const json = (value: unknown, status = 200, extraHeaders: Record<string, string> = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors, ...extraHeaders },
});

export async function fetchHandler(request: Request, env: Env = {}): Promise<Response> {
  // skipo:begin auth-routes
  const normalizedEnv = normalizeSystemEnvironment(env, {}, request.url) as Env;
  const oauth = await handleSkipoApplicationOAuth(request, normalizedEnv);
  if (oauth) return oauth;
  await ecosystem.observe(normalizedEnv);
  const invocation = await ecosystem.handle(request, normalizedEnv);
  if (invocation) return invocation;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/auth(?=\/)/, '/api');

  if (path === '/api/health' || path === '/health') return json({ status: 'ok', service: 'skipo-application' });

  // Application capability endpoints must not be consumed by generic external interfaces.
  const capabilityRequest = path === '/api/workspaces' || path === '/api/workspace' ||
    path.startsWith('/api/workspaces/') ||
    path.startsWith('/api/storage/') || path.startsWith('/api/ui-session/');
  if (!capabilityRequest) {
    const sharedResponse = await universalFetch(request, normalizedEnv);
    if (sharedResponse.status !== 404) return sharedResponse;
  }

  const auth = await authenticateLuthRequest(request, normalizedEnv);
  if (auth.status) return json({ success: false, error: auth.error || 'Authentication required.' }, auth.status);
  request = auth.request || request;
  const userId = request.headers.get('x-user-id');
  const uiSession = await handleUiSessionRequest(request, { appId, principalId: userId || '', env: normalizedEnv });
  if (uiSession) return uiSession;
  if (!userId) return json({ success: false, error: 'Verified Luth identity required.' }, 401);
  // skipo:end auth-routes

  try {
    // skipo:begin workspace-routes
    if (path === '/api/workspaces' || path === '/api/workspace') {
      if (request.method === 'GET') return json(await listWorkspaces(userId, normalizedEnv));
      if (request.method === 'POST') return json(await createWorkspace(userId, await request.json(), normalizedEnv), 201);
    }

    const workspaceDeleteMatch = path.match(/^\/api\/workspaces\/([^/]+)$/);
    if (workspaceDeleteMatch && request.method === 'DELETE') {
      return json(await deleteWorkspace(userId, decodeURIComponent(workspaceDeleteMatch[1]), normalizedEnv));
    }

    if (path === '/api/storage/connections') {
      if (request.method === 'GET') {
        return json({ success: true, connections: await invokeStorage(userId, 'getConnections', {}, normalizedEnv) });
      }
      if (request.method === 'POST') {
        const input = await request.json() as Record<string, unknown>;
        if (input.provider !== 'backblaze_b2') return json({ success: false, error: 'Unsupported connection operation.' }, 422);
        return json(await invokeStorage(userId, 'createBackblazeConnection', input, normalizedEnv), 201);
      }
    }

    if (path === '/api/storage/test' && request.method === 'POST') {
      const input = await request.json() as Record<string, unknown>;
      return json(await invokeStorage(userId, input.provider === 'google_drive' ? 'testGoogleDriveConnection' : 'testBackblazeCredentials', input, normalizedEnv));
    }

    if (path === '/api/storage/google-drive/callback') {
      // A generated application must never receive Google codes or OAuth state.
      return json({ success: false, error: 'Use the system-owned Google Drive broker callback.' }, 410);
    }

    if (path === '/api/storage/invoke' && request.method === 'POST') {
      const body = await request.json() as { operation?: string; input?: Record<string, unknown> };
      if (body.operation === 'createGoogleDriveAuthorizationRequest') {
        const returnTo = body.input?.returnTo;
        if (typeof returnTo !== 'string') {
          return json({ success: false, error: 'Authenticated client redirect required.' }, 400);
        }
        const handoff = await createSkipoGoogleDriveAuthorizationRequest(request, normalizedEnv, returnTo);
        return json(
          { success: true, authorizationUrl: handoff.authorizationUrl, expiresAt: handoff.expiresAt },
          200,
          handoff.setCookieHeader ? { 'Set-Cookie': handoff.setCookieHeader } : {},
        );
      }
      const operation = body.operation || '';
      const result = await invokeStorage(userId, operation, decodeStorageRequest(operation, body.input), normalizedEnv);
      return json(encodeStorageResponse(operation, result));
    }
    // skipo:end workspace-routes
  } catch (cause) {
    return json({ success: false, error: cause instanceof Error ? cause.message : 'Canonical service failed.' }, 400);
  }
  return json({ error: 'Not Found', path: url.pathname }, 404);
}

export default { fetch: fetchHandler };
