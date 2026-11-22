import { backendFacade } from "./backend/UniversalBackend.js";
import { createAppExternalInterfaces } from "./backend/externalInterfaces.js";
import { proxyLuthAuthRequest, authenticateLuthRequest } from "./backend/auth/luthSession.js";
import { createCanonicalApplicationOAuthBff } from '@ultrst-armada/kloks/backend/auth';
import skipoConfig from '../skipo.config.json';
import { SKIPO_APPLICATION_ID } from './config/applicationIdentity.js';

/**
 * Canonical Web-standard application entrypoint.
 * All provider adapters delegate to this handler; add application routes here.
 */
export interface SkipoEnv {
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  [key: string]: unknown;
}

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

async function fetchStaticAsset(
  request: Request,
  assets: SkipoEnv["ASSETS"],
): Promise<Response | null> {
  if (!assets || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith("/api/") || pathname === "/mcp") return null;

  const candidates: string[] = [];
  if (pathname === "/") {
    candidates.push("/index.html");
  } else if (!pathname.includes(".")) {
    const cleanPath = pathname.replace(/\/$/, "");
    candidates.push(`${cleanPath}.html`, `${cleanPath}/index.html`, pathname, "/index.html");
  } else {
    candidates.push(pathname);
  }

  for (const candidate of candidates) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = candidate;
    const response = await assets.fetch(new Request(assetUrl, request));
    if (response.status !== 404) return response;
  }
  return null;
}

export async function fetch(
  request: Request,
  env: SkipoEnv = {},
  _ctx?: unknown,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const assetResponse = await fetchStaticAsset(request, env.ASSETS);
  if (assetResponse) return assetResponse;

  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return Response.json({ status: "ok", runtime: "fetch" }, { headers: cors });
  }

  // Registered application OAuth + protected configuration must run before
  // generic Luth proxy and API routes. Kloks validates a first-party HttpOnly
  // session, its protected access token and exact registered app identity.
  if (url.pathname.startsWith('/api/auth/oidc/') ||
      url.pathname === '/api/initialization/config') {
    try {
      const bff = createCanonicalApplicationOAuthBff(request, env, SKIPO_APPLICATION_ID, skipoConfig);
      const response = await bff.handle(request);
      return response ?? Response.json({ error: 'NOT_FOUND' }, {
        status: 404, headers: { 'cache-control': 'no-store' },
      });
    } catch {
      return Response.json({ error: 'CANONICAL_APPLICATION_OAUTH_UNAVAILABLE' }, {
        status: 503, headers: { 'cache-control': 'no-store' },
      });
    }
  }

  const authProxy = await proxyLuthAuthRequest(request);
  if (authProxy) return authProxy;

  // All application API and MCP entrypoints require a verified, unexpired
  // first-party Luth session before any user/workspace capability executes.
  const verified = await authenticateLuthRequest(request, env);
  if (verified.status) return Response.json({ error: verified.error || "AUTH_REQUIRED" }, {
    status: verified.status, headers: { "cache-control": "no-store" } });
  const scoped = verified.request ?? request;
  // Bind the current APP_URL and verified session to this one request.
  // Never trust request identity headers or a process-global auth context.
  const scopedInterfaces = createAppExternalInterfaces(backendFacade, [], env);
  const mcp = await scopedInterfaces.mcp(scoped);
  if (mcp) return mcp;

  const http = await scopedInterfaces.http(scoped);
  if (http) return http;

  return Response.json({ error: "Not Found" }, { status: 404, headers: cors });
}

export default { fetch };
