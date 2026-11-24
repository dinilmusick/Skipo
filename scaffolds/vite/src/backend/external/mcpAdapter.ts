import { CapabilityRegistry } from "./registry.js";
import { ExternalCapabilityContext, ExternalInterfaceError, ExternalPrincipal } from "./contract.js";

export interface McpAdapterOptions {
  registry: CapabilityRegistry;
  authenticate(request: Request): Promise<ExternalPrincipal | null>;
  serverName?: string;
  serverVersion?: string;
  /** Canonical Luth issuer URL; only the application composition supplies this. */
  authorizationServer?: string;
}

type RpcRequest = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
type RpcId = string | number | null;
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const SUPPORTED = [MODERN, ...LEGACY];
const MAX_BYTES = 1024 * 1024;
const METADATA_PATHS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/api/mcp",
];
function challenge(request: Request): Response {
  const url = new URL(request.url);
  const metadata = new URL("/.well-known/oauth-protected-resource", url.origin).href;
  return new Response(JSON.stringify({ error: "UNAUTHENTICATED", message: "OAuth authorization required." }), {
    status: 401, headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "www-authenticate": 'Bearer resource_metadata="' + metadata + '"',
    },
  });
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const identity = (options: McpAdapterOptions) => ({
  name: options.serverName ?? "skipo-application",
  version: options.serverVersion ?? "1.0.0",
});
const headers = (version: string) => ({
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "mcp-protocol-version": version,
});
const rpcResponse = (id: RpcId, value: unknown, version: string, options: McpAdapterOptions) => {
  const modern = version === MODERN;
  const result = modern
    ? { ...(record(value) ? value : { value }), resultType: "complete",
        _meta: { "io.modelcontextprotocol/serverInfo": identity(options) } }
    : value;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: headers(version) });
};
const rpcError = (
  id: RpcId, code: number, message: string, version: string, status = 200,
  data?: Record<string, unknown>,
) => new Response(JSON.stringify({
  jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) },
}), { status, headers: headers(version) });

/**
 * Shared Fetch-compatible MCP Streamable HTTP endpoint.
 * Handles the stateless 2026-07-28 protocol and explicit legacy handshake
 * revisions. Tool execution and discovery use only static, live facade bindings.
 */
export function createMcpHandler(options: McpAdapterOptions) {
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (METADATA_PATHS.includes(url.pathname) && options.authorizationServer) {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      const issuer = new URL(options.authorizationServer);
      if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.search || issuer.hash) {
        return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
      }
      // One resource identifier per app origin; both /mcp and /api/mcp are aliases.
      return Response.json({
        resource: url.origin,
        authorization_servers: [issuer.href],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
      }, { headers: {
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
        "x-content-type-options": "nosniff",
      } });
    }
    if (!["/mcp", "/api/mcp"].includes(url.pathname)) return null;
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });
    }
    const declared = request.headers.get("mcp-protocol-version");
    const version = declared ?? "2025-03-26";
    const modern = version === MODERN;
    const origin = request.headers.get("origin");
    // Real MCP clients normally omit Origin; browser origins must match this endpoint.
    if (origin && origin !== new URL(request.url).origin) return rpcError(null, -32600, "Invalid Origin", version, 403);
    if (declared && !SUPPORTED.includes(declared)) {
      return rpcError(null, -32022, "Unsupported protocol version", version, 400,
        { requested: declared, supported: SUPPORTED });
    }
    if (modern) {
      const accepted = request.headers.get("accept") ?? "";
      if (!accepted.includes("application/json") || !accepted.includes("text/event-stream")) {
        return rpcError(null, -32600, "MCP requires both JSON and SSE Accept types", version, 406);
      }
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
        return rpcError(null, -32600, "MCP requires JSON requests", version, 415);
      }
    }
    let rpc: RpcRequest;
    try {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) {
        return rpcError(null, -32600, "Request exceeds maximum size", version, 413);
      }
      rpc = JSON.parse(raw) as RpcRequest;
    } catch {
      return rpcError(null, -32700, "Parse error", version);
    }
    if (!record(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" ||
      ("id" in rpc && (rpc.id === null || (typeof rpc.id !== "string" && (typeof rpc.id !== "number" || !Number.isFinite(rpc.id)))))) {
      return rpcError(null, -32600, "Invalid Request", version);
    }
    const id: RpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const params = record(rpc.params) ? rpc.params : {};
    if (modern) {
      const meta = record(params._meta) ? params._meta : {};
      if (meta["io.modelcontextprotocol/protocolVersion"] !== MODERN ||
        !record(meta["io.modelcontextprotocol/clientCapabilities"]) ||
        request.headers.get("mcp-method") !== rpc.method ||
        (rpc.method === "tools/call" &&
          (typeof params.name !== "string" || request.headers.get("mcp-name") !== params.name))) {
        return rpcError(id, -32020, "HeaderMismatch", version, 400);
      }
      if (rpc.method === "initialize" || rpc.method === "ping" ||
        rpc.method === "notifications/initialized") {
        return rpcError(id, -32601, "Method not found", version, 404);
      }
    }
    if (!("id" in rpc)) {
      if (!modern && rpc.method === "notifications/initialized") {
        return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
      }
      return rpcError(null, -32600, "Invalid Request", version, modern ? 400 : 200);
    }
    if (rpc.method === "initialize" && !modern) {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-11-25";
      const selected = (LEGACY as readonly string[]).includes(requested) ? requested : "2025-11-25";
      return rpcResponse(id, {
        protocolVersion: selected,
        capabilities: { tools: { listChanged: false } },
        serverInfo: identity(options),
      }, selected, options);
    }
    if (rpc.method === "server/discover" && modern) {
      return rpcResponse(id, {
        supportedVersions: [MODERN],
        capabilities: { tools: { listChanged: false } },
        cacheScope: "private",
        ttlMs: 0,
      }, version, options);
    }
    if (rpc.method === "ping" && !modern) return rpcResponse(id, {}, version, options);
    if (rpc.method !== "tools/list" && rpc.method !== "tools/call") {
      return rpcError(id, -32601, "Method not found", version, modern ? 404 : 200);
    }
    let principal: ExternalPrincipal | null;
    try {
      principal = await options.authenticate(request);
    } catch {
      return rpcError(id, -32603, "Authentication unavailable", version, 503);
    }
    if (!principal?.userId && options.authorizationServer) return challenge(request);
    const context: ExternalCapabilityContext = {
      principal, transport: "mcp",
      requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
    };
    if (rpc.method === "tools/list") {
      const tools = options.registry.listRemote(principal)
        .map(cap => ({
          name: cap.id, title: cap.name ?? cap.id,
          description: cap.description, inputSchema: cap.inputSchema,
          outputSchema: cap.outputSchema,
          _meta: { "skipo/invocation": cap.invocation },
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return rpcResponse(id, modern ? { tools, cacheScope: "private", ttlMs: 0 } : { tools }, version, options);
    }
    if (typeof params.name !== "string" || !record(params.arguments ?? {})) {
      return rpcError(id, -32602, "Tool name and object arguments are required", version);
    }
    try {
      const output = await options.registry.invokeRemote(params.name, params.arguments ?? {}, context);
      return rpcResponse(id, {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output, isError: false,
      }, version, options);
    } catch (error) {
      const code = error instanceof ExternalInterfaceError ? error.code : "INTERNAL_ERROR";
      const message = error instanceof ExternalInterfaceError && error.expose
        ? error.message : "Internal server error";
      return rpcResponse(id, {
        content: [{ type: "text", text: message }],
        structuredContent: { error: { code, message } }, isError: true,
      }, version, options);
    }
  };
}
