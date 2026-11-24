import { describe, it, expect, vi } from "vitest";
import { CapabilityRegistry } from "../src/backend/external/registry.js";
import { createExternalHttpHandler } from "../src/backend/external/httpAdapter.js";
import { createMcpHandler } from "../src/backend/external/mcpAdapter.js";
import type { ExternalPrincipal } from "../src/backend/external/contract.js";
const inputSchema = { type: "object" as const, properties: { value: { type: "number" as const } }, required: ["value"], additionalProperties: false };
const outputSchema = { type: "object" as const, properties: { doubled: { type: "number" as const } }, required: ["doubled"], additionalProperties: false };
function setup(principal: ExternalPrincipal | null = { userId: "u1", roles: ["reader"] }) {
  const execute = vi.fn(async (_service: string, _operation: string, input: any) => ({ doubled: input.value * 2 }));
  const registry = new CapabilityRegistry({ execute }, [{ id: "math.double", description: "Double a number.", inputSchema, outputSchema, invocation: { serviceId: "math", operationId: "double" }, access: "authenticated" }]);
  const authenticate = vi.fn(async () => principal);
  return { execute, registry, authenticate, http: createExternalHttpHandler({ registry, authenticate }), mcp: createMcpHandler({ registry, authenticate }) };
}
describe("Skipo external interfaces", () => {
  it("discovers the canonical schema over HTTP and MCP", async () => {
    const s = setup();
    const http = await s.http(new Request("https://app.test/api/capabilities"));
    const mcp = await s.mcp(new Request("https://app.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    expect((await http!.json()).capabilities[0].inputSchema).toEqual(inputSchema);
    expect((await mcp!.json()).result.tools[0].outputSchema).toEqual(outputSchema);
  });
  it("invokes the same canonical mapping through HTTP and MCP", async () => {
    const s = setup();
    const http = await s.http(new Request("https://app.test/api/capabilities/math.double/invoke", { method: "POST", body: JSON.stringify({ value: 3 }) }));
    expect((await http!.json()).output).toEqual({ doubled: 6 });
    const mcp = await s.mcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "math.double", arguments: { value: 4 } } }) }));
    expect((await mcp!.json()).result.structuredContent).toEqual({ doubled: 8 });
    expect(s.execute).toHaveBeenNthCalledWith(1, "math", "double", { value: 3 }, expect.objectContaining({ transport: "http" }));
    expect(s.execute).toHaveBeenNthCalledWith(2, "math", "double", { value: 4 }, expect.objectContaining({ transport: "mcp" }));
  });
  it("enforces authentication and role boundaries before execution", async () => {
    const s = setup(null);
    const denied = await s.http(new Request("https://app.test/api/capabilities/math.double/invoke", { method: "POST", body: JSON.stringify({ value: 1 }) }));
    expect(denied!.status).toBe(401);
    expect(s.execute).not.toHaveBeenCalled();
    s.registry.register({ id: "admin.only", description: "Admin only.", inputSchema, outputSchema, invocation: { serviceId: "admin", operationId: "run" }, access: "roles", requiredRoles: ["admin"] });
    expect(s.registry.list({ userId: "reader", roles: ["reader"] }).map(cap => cap.id)).toEqual(["math.double"]);
  });
  it("rejects invalid input and output schemas", async () => {
    const s = setup();
    const bad = await s.http(new Request("https://app.test/api/capabilities/math.double/invoke", { method: "POST", body: JSON.stringify({ value: "bad" }) }));
    expect(bad!.status).toBe(400);
    const broken = new CapabilityRegistry({ execute: async () => ({ secret: "hidden" }) }).register({ id: "bad.output", description: "Invalid output.", inputSchema, outputSchema, invocation: { serviceId: "x", operationId: "y" }, access: "public" });
    await expect(broken.invoke("bad.output", { value: 1 }, { principal: null, transport: "http", requestId: "test" })).rejects.toMatchObject({ code: "INVALID_OUTPUT", expose: false });
  });
  it("normalizes errors and hides internal exception messages", async () => {
    const registry = new CapabilityRegistry({ execute: async () => { throw new Error("secret database detail"); } }, [{ id: "throws", description: "Throws.", inputSchema, outputSchema, invocation: { serviceId: "x", operationId: "y" }, access: "authenticated" }]);
    const http = createExternalHttpHandler({ registry, authenticate: async () => ({ userId: "u1" }) });
    const result = await http(new Request("https://app.test/api/capabilities/throws/invoke", { method: "POST", body: JSON.stringify({ value: 1 }) }));
    expect(await result!.json()).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
    const mcp = createMcpHandler({ registry, authenticate: async () => null });
    const malformed = await mcp(new Request("https://app.test/mcp", { method: "POST", body: "{" }));
    expect((await malformed!.json()).error.code).toBe(-32700);
  });
  it("does not handle unrelated routes", async () => {
    const s = setup();
    expect(await s.http(new Request("https://app.test/health"))).toBeNull();
    expect(await s.mcp(new Request("https://app.test/other", { method: "POST", body: "{}" }))).toBeNull();
  });
});

import { createBackendCapabilityExecutor } from "../src/backend/external/backendExecutor.js";
it("bridges external calls through the canonical BackendFacade executor", async () => {
  const executeCapability = vi.fn(async () => ({ doubled: 10 }));
  const executor = createBackendCapabilityExecutor({ executeCapability });
  await executor.execute("math", "double", { value: 5 }, { principal: { userId: "u1" }, transport: "mcp", requestId: "req-1" });
  expect(executeCapability).toHaveBeenCalledWith("double", "double", { value: 5 }, {
    serviceId: "math",
    correlationId: "req-1",
    metadata: { externalInterface: true, transport: "mcp", principal: { kind: "authenticated", userId: "u1", roles: [], sessionId: undefined } },
  });
});

it("supports MCP initialized notifications and structured tool errors", async () => {
  const s = setup();
  const notification = await s.mcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }));
  expect(notification!.status).toBe(202);
  const failedRegistry = new CapabilityRegistry({ execute: async () => { throw new Error("private detail"); } }, [{ id: "fails", description: "Fails.", inputSchema, outputSchema, invocation: { serviceId: "x", operationId: "y" }, access: "authenticated" }]);
  const failedMcp = createMcpHandler({ registry: failedRegistry, authenticate: async () => ({ userId: "u1" }) });
  const result = await failedMcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fails", arguments: { value: 1 } } }) }));
  expect((await result!.json()).result.structuredContent).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
});

it("serves authorized capability details and OpenAPI discovery", async () => {
  const s = setup();
  const detail = await s.http(new Request("https://app.test/api/capabilities/math.double"));
  expect((await detail!.json()).invocation).toEqual({ serviceId: "math", operationId: "double" });
  const openapi = await s.http(new Request("https://app.test/api/openapi.json"));
  expect((await openapi!.json()).paths["/api/capabilities/math.double/invoke"].post.requestBody.content["application/json"].schema).toEqual(inputSchema);
});
it("does not disclose or invoke explicitly hidden capabilities", async () => {
  const s = setup();
  s.registry.register({ id: "internal.only", description: "Hidden.", inputSchema, outputSchema, invocation: { serviceId: "internal", operationId: "run" }, access: "public", discoverable: false });
  expect(s.registry.list({ userId: "u1" }).map(cap => cap.id)).toEqual(["math.double"]);
  await expect(s.registry.invoke("internal.only", { value: 1 }, { principal: { userId: "u1" }, transport: "mcp", requestId: "hidden" })).rejects.toMatchObject({ code: "NOT_FOUND" });
});
it("rejects callers without the required capability role", async () => {
  const registry = new CapabilityRegistry({ execute: vi.fn(async () => ({ doubled: 2 })) }).register({ id: "admin.run", description: "Admin operation.", inputSchema, outputSchema, invocation: { serviceId: "admin", operationId: "run" }, access: "roles", requiredRoles: ["admin"] });
  await expect(registry.invoke("admin.run", { value: 1 }, { principal: { userId: "reader", roles: ["reader"] }, transport: "http", requestId: "forbidden" })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
});
it("initializes the MCP protocol with advertised tool support", async () => {
  const s = setup();
  const initialized = await s.mcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: "2025-03-26" } }) }));
  expect((await initialized!.json()).result.capabilities.tools).toEqual({ listChanged: false });
});

it("applies the same authenticated capability boundary to HTTP and MCP", async () => {
  const s = setup(null);
  const httpList = await s.http(new Request("https://app.test/api/capabilities"));
  const mcpList = await s.mcp(new Request("https://app.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
  expect((await httpList!.json()).capabilities).toEqual([]);
  expect((await mcpList!.json()).result.tools).toEqual([]);

  const httpCall = await s.http(new Request("https://app.test/api/capabilities/math.double/invoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: 2 }),
  }));
  const mcpCall = await s.mcp(new Request("https://app.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "math.double", arguments: { value: 2 } } }),
  }));
  expect(httpCall!.status).toBe(401);
  expect((await mcpCall!.json()).result.isError).toBe(true);
  expect(s.execute).not.toHaveBeenCalled();
});

it("rejects remote discovery and invocation of local or forged workflow registrations", async () => {
  const execute = vi.fn(async () => ({ doubled: 2 }));
  const operation = {
    id: "math.double", description: "Double a number.", inputSchema, outputSchema,
    invocation: { serviceId: "math", operationId: "double" },
    access: "roles" as const, requiredRoles: ["member"],
  };
  const registry = new CapabilityRegistry({ execute }, [operation]);
  const forged = { ...operation, id: "saved.workflow", origin: "static-backend-facade" };
  registry.register(forged);
  const principal = { userId: "u1", roles: ["member"] };
  expect(registry.list(principal).map(item => item.id)).toEqual(["math.double", "saved.workflow"]);
  expect(registry.listRemote(principal).map(item => item.id)).toEqual(["math.double"]);
  expect(registry.listRemote(null)).toEqual([]);
  for (const transport of ["http", "mcp", "workflow", "agent"] as const) {
    await expect(registry.invokeRemote(forged.id, { value: 1 }, { transport, principal, requestId: "remote" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  const context = { transport: "http" as const, principal, requestId: "request" };
  await expect(registry.invokeRemote(operation.id, { value: 1 }, { ...context, principal: { userId: "u1" } }))
    .rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(execute).not.toHaveBeenCalled();
  await expect(registry.invokeRemote(operation.id, { value: 1 }, context)).resolves.toEqual({ doubled: 2 });
  await expect(registry.invoke(forged.id, { value: 1 }, context)).resolves.toEqual({ doubled: 2 });
});

it("retains the registered role and schema for static remote operations", async () => {
  const roles = ["admin"];
  const schema = structuredClone(inputSchema);
  const execute = vi.fn(async () => ({ doubled: 4 }));
  const registry = new CapabilityRegistry({ execute }, [{
    id: "math.admin", description: "Double a number.", inputSchema: schema, outputSchema,
    invocation: { serviceId: "math", operationId: "double" }, access: "roles", requiredRoles: roles,
  }]);
  const reader = { userId: "r", roles: ["reader"] };
  const admin = { userId: "a", roles: ["admin"] };
  roles.push("reader");
  schema.required.length = 0;
  expect(registry.listRemote(reader)).toEqual([]);
  const [descriptor] = registry.listRemote(admin);
  expect(Object.isFrozen(descriptor.requiredRoles)).toBe(true);
  expect(Object.isFrozen(descriptor.inputSchema.required)).toBe(true);
  await expect(registry.invokeRemote(descriptor.id, { value: 2 }, {
    principal: reader, requestId: "denied", transport: "workflow",
  })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(registry.invokeRemote(descriptor.id, {}, {
    principal: admin, requestId: "invalid", transport: "workflow",
  })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(execute).not.toHaveBeenCalled();
});

it("rejects missing or permissively fabricated remote schemas at registration", () => {
  const registry = new CapabilityRegistry({ execute: vi.fn() });
  const capability = { id: "incomplete", description: "Incomplete.", invocation: { serviceId: "x", operationId: "y" }, inputSchema: undefined, outputSchema } as any;
  expect(() => registry.register(capability)).toThrow(/inputSchema/);
  expect(() => registry.register({ ...capability, inputSchema: { type: "object" }, outputSchema })).not.toThrow();
  expect(() => registry.register({ ...capability, id: "undefined.type", inputSchema: { properties: {} } })).toThrow(/type/);
  expect(() => registry.register({ ...capability, id: "unknown.keyword", inputSchema: { type: "object", anyOf: [] } })).toThrow(/unsupported/);
  expect(() => registry.register({ ...capability, id: "invalid.roles", inputSchema, access: "roles", requiredRoles: [] })).toThrow(/roles/);
});

it("does not expose ordinary registrations through either remote protocol", async () => {
  const s = setup();
  s.registry.register({ id: "local.workflow", description: "Local-only operation.", inputSchema, outputSchema, invocation: { serviceId: "local", operationId: "run" }, access: "public" });
  const http = await s.http(new Request("https://app.test/api/capabilities"));
  const mcp = await s.mcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/list" }) }));
  expect((await http!.json()).capabilities.map((cap: { id: string }) => cap.id)).toEqual(["math.double"]);
  expect((await mcp!.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["math.double"]);
  const deniedHttp = await s.http(new Request("https://app.test/api/capabilities/local.workflow/invoke", { method: "POST", body: JSON.stringify({ value: 1 }) }));
  expect(deniedHttp!.status).toBe(404);
  const deniedMcp = await s.mcp(new Request("https://app.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "local.workflow", arguments: { value: 1 } } }) }));
  expect((await deniedMcp!.json()).result.isError).toBe(true);
  expect(s.execute).not.toHaveBeenCalled();
});

function modernRequest(method: string, id: number, params: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
  const body = {
    jsonrpc: "2.0", id, method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0" },
      },
    },
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...extra,
  };
  if (method === "tools/call" && typeof params.name === "string" && !("Mcp-Name" in extra)) {
    headers["Mcp-Name"] = params.name;
  }
  return new Request("https://app.test/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

it("advertises stateless 2026 MCP discovery with per-request server identity", async () => {
  const s = setup();
  const discover = await s.mcp(modernRequest("server/discover", 30));
  expect(discover!.status).toBe(200);
  const payload = (await discover!.json()).result;
  expect(payload).toMatchObject({
    resultType: "complete", supportedVersions: ["2026-07-28"], cacheScope: "private", ttlMs: 0,
    capabilities: { tools: { listChanged: false } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "skipo-application" } },
  });
  const listed = await s.mcp(modernRequest("tools/list", 31));
  expect((await listed!.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["math.double"]);
  const called = await s.mcp(modernRequest("tools/call", 32, { name: "math.double", arguments: { value: 5 } }));
  expect((await called!.json()).result).toMatchObject({ resultType: "complete", structuredContent: { doubled: 10 } });
});

it("rejects modern MCP header confusion before executing a tool", async () => {
  const s = setup();
  const badMethod = await s.mcp(modernRequest("tools/list", 33, {}, { "Mcp-Method": "tools/call" }));
  expect(badMethod!.status).toBe(400);
  expect((await badMethod!.json()).error.code).toBe(-32020);
  const badName = await s.mcp(modernRequest("tools/call", 34, { name: "math.double", arguments: { value: 5 } }, { "Mcp-Name": "other.tool" }));
  expect(badName!.status).toBe(400);
  expect((await badName!.json()).error.code).toBe(-32020);
  const modernPing = await s.mcp(modernRequest("ping", 35));
  expect(modernPing!.status).toBe(404);
  const crossOrigin = await s.mcp(modernRequest("tools/list", 36, {}, { Origin: "https://attacker.test" }));
  expect(crossOrigin!.status).toBe(403);
  expect(s.execute).not.toHaveBeenCalled();
});

it("negotiates explicit legacy versions and rejects unknown versions without fallback", async () => {
  const s = setup();
  const initialize = await s.mcp(new Request("https://app.test/mcp", {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 40, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
  }));
  expect((await initialize!.json()).result.protocolVersion).toBe("2025-11-25");
  const unsupported = await s.mcp(new Request("https://app.test/mcp", {
    method: "POST", headers: { "MCP-Protocol-Version": "2029-01-01" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/list" }),
  }));
  expect(unsupported!.status).toBe(400);
  expect((await unsupported!.json()).error).toMatchObject({
    code: -32022, data: { requested: "2029-01-01" },
  });
});

it('advertises Luth OAuth protected resource metadata for external MCP clients', async () => {
  const s = setup(null);
  const mcp = createMcpHandler({
    registry: s.registry,
    authenticate: s.authenticate,
    authorizationServer: 'https://luth.example.test/api/auth',
  });
  const metadata = await mcp(new Request('https://app.example.test/.well-known/oauth-protected-resource', {method:'GET'}));
  expect(metadata?.status).toBe(200);
  expect(await metadata!.json()).toMatchObject({
    resource:'https://app.example.test',
    authorization_servers:['https://luth.example.test/api/auth'],
  });
  const denied = await mcp(new Request('https://app.example.test/mcp',{method:'POST',body:JSON.stringify({
    jsonrpc:'2.0',id:2,method:'tools/list',
  })}));
  expect(denied?.status).toBe(401);
  expect(denied?.headers.get('www-authenticate')).toContain('resource_metadata="https://app.example.test/.well-known/oauth-protected-resource"');
  expect(s.execute).not.toHaveBeenCalled();
  const call = await mcp(new Request('https://app.example.test/api/mcp',{method:'POST',body:JSON.stringify({
    jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'math.double',arguments:{value:2}},
  })}));
  expect(call?.status).toBe(401);
  expect(s.execute).not.toHaveBeenCalled();
});
