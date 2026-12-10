import {
  ApplicationCapability,
  ExternalCapabilityContext,
  ExternalInterfaceError,
  ExternalPrincipal,
  JsonSchema,
  SkipoModuleId,
} from "./contract.js";
import { CapabilityRegistry } from "./registry.js";

export interface SkipoModuleDescriptor {
  readonly id: SkipoModuleId;
  readonly toolName: `skipo_module_${SkipoModuleId}`;
  readonly title: string;
  readonly description: string;
  readonly frontendStatePath: string;
  readonly fallback?: boolean;
}

export interface McpModuleToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly _meta: {
    readonly "skipo/module": {
      readonly id: SkipoModuleId;
      readonly frontendStatePath: string;
      readonly fallback: boolean;
      readonly operationCount: number;
    };
  };
}

/**
 * Constant, deterministic top-level MCP module surface shared by every Skipo app.
 * No matter how many capabilities or tabs an application adds, the advertised MCP
 * tool surface stays fixed at these five module routers.
 */
export const SKIPO_CANONICAL_MODULES: readonly SkipoModuleDescriptor[] = Object.freeze([
  Object.freeze({
    id: "main",
    toolName: "skipo_module_main",
    title: "Main",
    description: "Main application domain features, tabs, and primary workflows. Supports operations.list, state.get, and the registered operations listed by this module.",
    frontendStatePath: "/api/capabilities",
    fallback: true,
  }),
  Object.freeze({
    id: "workspaces",
    toolName: "skipo_module_workspaces",
    title: "Workspaces",
    description: "Workspaces, storage connections, files, and buckets. Supports operations.list, state.get, and the registered operations listed by this module.",
    frontendStatePath: "/api/workspaces",
  }),
  Object.freeze({
    id: "auth",
    toolName: "skipo_module_auth",
    title: "Auth",
    description: "Authentication, Luth session, principal identity, and OAuth configuration. Supports operations.list, state.get, and the registered operations listed by this module.",
    frontendStatePath: "/api/auth/session",
  }),
  Object.freeze({
    id: "settings",
    toolName: "skipo_module_settings",
    title: "Settings",
    description: "Settings, themes, provider accounts, credentials, and integrations. Supports operations.list, state.get, and the registered operations listed by this module.",
    frontendStatePath: "/api/settings",
  }),
  Object.freeze({
    id: "system",
    toolName: "skipo_module_system",
    title: "System",
    description: "Health, diagnostics, ecosystem status, and runtime metadata. Supports operations.list, state.get, and the registered operations listed by this module.",
    frontendStatePath: "/api/health",
  }),
]);

export const SKIPO_MODULE_TOOL_INPUT_SCHEMA: JsonSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    operation: Object.freeze({
      type: "string",
      minLength: 1,
      maxLength: 160,
      description: "state.get, operations.list, or an exact registered operation name.",
    }),
    input: Object.freeze({
      type: "object",
      description: "Arguments for the selected registered operation.",
    }),
  }),
  required: ["operation"],
  additionalProperties: false,
});

const MODULE_IDS = new Set<string>(SKIPO_CANONICAL_MODULES.map(module => module.id));
const MODULE_BY_TOOL = new Map<string, SkipoModuleDescriptor>(
  SKIPO_CANONICAL_MODULES.map(module => [module.toolName, module]),
);

const MODULE_TOKENS: readonly (readonly [SkipoModuleId, ReadonlySet<string>])[] = [
  ["workspaces", new Set(["workspace", "workspaces", "storage", "bucket", "buckets", "drive"])],
  ["auth", new Set(["auth", "luth", "oauth", "session", "principal", "identity"])],
  ["settings", new Set(["setting", "settings", "theme", "themes", "provider", "providers", "credential", "credentials", "integration", "integrations", "secret", "secrets", "config"])],
  ["system", new Set(["system", "health", "status", "diagnostic", "diagnostics", "ecosystem", "runtime", "metrics", "ping"])],
];

const VOLATILE_REVISION_KEYS = new Set(["fetchedAt", "latencyMs", "timestamp", "checkedAt", "generatedAt"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function isSkipoModuleId(value: unknown): value is SkipoModuleId {
  return typeof value === "string" && MODULE_IDS.has(value);
}

export function getSkipoModuleByToolName(toolName: string): SkipoModuleDescriptor | undefined {
  return MODULE_BY_TOOL.get(toolName);
}

export function resolveCapabilityModuleId(
  capability: Pick<ApplicationCapability, "id" | "moduleId" | "invocation">,
): SkipoModuleId {
  if (capability.moduleId && isSkipoModuleId(capability.moduleId)) {
    return capability.moduleId;
  }
  const tokens = `${capability.id} ${capability.invocation.serviceId}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const [moduleId, matchers] of MODULE_TOKENS) {
    if (tokens.some(token => matchers.has(token))) return moduleId;
  }
  return "main";
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_REVISION_KEYS.has(key)) continue;
      sorted[key] = canonicalizeForHash(value[key]);
    }
    return sorted;
  }
  return value;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")).slice(0, 16);
}

export async function computeModuleStateRevision(moduleId: SkipoModuleId, payload: unknown): Promise<string> {
  const serialized = JSON.stringify({ moduleId, payload: canonicalizeForHash(payload) });
  if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function") {
    const bytes = new TextEncoder().encode(serialized);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
    return `rev-${hex.slice(0, 16)}`;
  }
  return `rev-${fnv1aHex(serialized)}`;
}

function listModuleCapabilities(
  registry: CapabilityRegistry,
  principal: ExternalPrincipal | null,
  moduleId: SkipoModuleId,
): ApplicationCapability[] {
  return registry
    .listRemote(principal)
    .filter(capability => resolveCapabilityModuleId(capability) === moduleId)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function listSkipoModuleTools(
  registry: CapabilityRegistry,
  principal: ExternalPrincipal | null,
): McpModuleToolDescriptor[] {
  const authorized = registry.listRemote(principal);
  const counts = new Map<SkipoModuleId, number>();
  for (const capability of authorized) {
    const moduleId = resolveCapabilityModuleId(capability);
    counts.set(moduleId, (counts.get(moduleId) ?? 0) + 1);
  }
  return SKIPO_CANONICAL_MODULES.map(module => ({
    name: module.toolName,
    title: module.title,
    description: module.description,
    inputSchema: SKIPO_MODULE_TOOL_INPUT_SCHEMA,
    _meta: {
      "skipo/module": {
        id: module.id,
        frontendStatePath: module.frontendStatePath,
        fallback: Boolean(module.fallback),
        operationCount: counts.get(module.id) ?? 0,
      },
    },
  }));
}

export async function invokeSkipoModuleTool(
  toolName: string,
  rawArgs: unknown,
  context: ExternalCapabilityContext,
  registry: CapabilityRegistry,
): Promise<unknown> {
  const module = getSkipoModuleByToolName(toolName);
  if (!module) {
    throw new ExternalInterfaceError("NOT_FOUND", `Unknown MCP module tool "${toolName}".`, 404);
  }
  if (!isPlainObject(rawArgs)) {
    throw new ExternalInterfaceError("INVALID_INPUT", "Module tool arguments must be an object.", 400);
  }
  for (const key of Object.keys(rawArgs)) {
    if (key !== "operation" && key !== "input") {
      throw new ExternalInterfaceError("INVALID_INPUT", `Unexpected argument "${key}". Only "operation" and "input" are allowed.`, 400);
    }
  }
  const operation = rawArgs.operation;
  if (typeof operation !== "string" || !operation.trim() || operation.length > 160) {
    throw new ExternalInterfaceError("INVALID_INPUT", "Module tool requires a non-empty string operation.", 400);
  }
  if (rawArgs.input !== undefined && !isPlainObject(rawArgs.input)) {
    throw new ExternalInterfaceError("INVALID_INPUT", "Operation input must be an object.", 400);
  }

  const authorized = listModuleCapabilities(registry, context.principal, module.id);

  if (operation === "operations.list") {
    return {
      moduleId: module.id,
      toolName: module.toolName,
      title: module.title,
      frontendStatePath: module.frontendStatePath,
      operations: [
        {
          operation: "state.get",
          kind: "state",
          description: `Read-only live state snapshot for ${module.title} with a deterministic content revision.`,
          inputSchema: { type: "object", additionalProperties: false },
        },
        {
          operation: "operations.list",
          kind: "discovery",
          description: `List all authorized operations routed through ${module.toolName}.`,
          inputSchema: { type: "object", additionalProperties: false },
        },
        ...authorized.map(capability => ({
          operation: capability.id,
          kind: capability.stateRead ? "state-source" : "action",
          title: capability.name ?? capability.id,
          description: capability.description,
          inputSchema: capability.inputSchema,
          outputSchema: capability.outputSchema,
          invocation: capability.invocation,
        })),
      ],
    };
  }

  if (operation === "state.get") {
    const stateCapabilities = authorized.filter(
      capability => capability.stateRead === true && !(capability.inputSchema.required?.length),
    );
    const data: Record<string, unknown> = {};
    let availableCount = 0;
    for (const capability of stateCapabilities) {
      try {
        const result = await registry.invokeRemote(capability.id, {}, context);
        data[capability.id] = { status: "available", data: result };
        availableCount += 1;
      } catch (error) {
        const code = error instanceof ExternalInterfaceError ? error.code : "INTERNAL_ERROR";
        const message = error instanceof ExternalInterfaceError && error.expose
          ? error.message
          : "State source unavailable";
        data[capability.id] = { status: "error", error: { code, message } };
      }
    }
    const status = stateCapabilities.length === 0 || availableCount === stateCapabilities.length
      ? "ready"
      : availableCount > 0
        ? "partial"
        : "unavailable";
    const availableOperations = ["state.get", "operations.list", ...authorized.map(capability => capability.id)];
    const revision = status === "unavailable"
      ? null
      : await computeModuleStateRevision(module.id, { availableOperations, data });
    return {
      moduleId: module.id,
      toolName: module.toolName,
      title: module.title,
      status,
      revision,
      fetchedAt: new Date().toISOString(),
      frontendStatePath: module.frontendStatePath,
      data,
      availableOperations,
    };
  }

  const target = registry.get(operation);
  if (!target || resolveCapabilityModuleId(target) !== module.id) {
    throw new ExternalInterfaceError(
      "NOT_FOUND",
      `Unknown operation "${operation}" for ${module.toolName}. Call operations.list to discover registered operations.`,
      404,
    );
  }
  return registry.invokeRemote(operation, rawArgs.input ?? {}, context);
}
