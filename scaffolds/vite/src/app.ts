import { backendFacade } from "./backend/UniversalBackend.js";
import { createAppExternalInterfaces } from "./backend/externalInterfaces.js";
import { handleSkipoApplicationOAuth } from "./backend/auth/applicationOAuthBff.js";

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
  if (pathname.startsWith("/api/") || pathname === "/mcp" ||
      pathname.startsWith("/.well-known/oauth-protected-resource")) return null;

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

  const oauthResponse = await handleSkipoApplicationOAuth(request, env);
  if (oauthResponse) return oauthResponse;

  // A request-scoped verifier is necessary: a process-global interface
  // cannot see the deployment's APP_URL or the current provider bindings.
  const interfaces = createAppExternalInterfaces(backendFacade, [], env);
  const mcp = await interfaces.mcp(request);
  if (mcp) return mcp;

  const http = await interfaces.http(request);
  if (http) return http;

  return Response.json({ error: "Not Found" }, { status: 404, headers: cors });
}

export default { fetch };
