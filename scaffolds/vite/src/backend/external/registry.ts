import { ApplicationCapability, CapabilityExecutor, ExternalCapabilityContext, ExternalInterfaceError, ExternalPrincipal, JsonSchema } from "./contract.js";
// Capability contracts are data shared by discovery, authorization and execution.
const VALID_MODULE_IDS = new Set(["main", "workspaces", "auth", "settings", "system"]);
function freezeContract(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const nested of Object.values(value)) freezeContract(nested);
}

export function validateCapabilityValue(schema: JsonSchema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) return [path + " must match an allowed value"];
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [path + " must be an object"];
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!Object.hasOwn(object, key)) errors.push(path + "." + key + " is required");
    for (const [key, item] of Object.entries(object)) {
      const properties = schema.properties;
      const child = properties && Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (child) errors.push(...validateCapabilityValue(child, item, path + "." + key));
      else if (schema.additionalProperties === false) errors.push(path + "." + key + " is not allowed");
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return [path + " must be an array"];
    if (schema.items) value.forEach((item, index) => errors.push(...validateCapabilityValue(schema.items!, item, path + "[" + index + "]")));
  } else if (schema.type === "string") {
    if (typeof value !== "string") errors.push(path + " must be a string");
    else { if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(path + " is too short"); if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(path + " is too long"); }
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) errors.push(path + " must be a finite " + schema.type);
    else { if (schema.minimum !== undefined && value < schema.minimum) errors.push(path + " is below minimum"); if (schema.maximum !== undefined && value > schema.maximum) errors.push(path + " is above maximum"); }
  } else if (schema.type === "boolean" && typeof value !== "boolean") errors.push(path + " must be a boolean");
  else if (schema.type === "null" && value !== null) errors.push(path + " must be null");
  return errors;
}
/** Only the explicitly implemented JSON Schema subset may govern an executable endpoint. */
function validateRegisteredSchema(schema: unknown, path: string, depth = 0): void {
  if (depth > 16 || !schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new ExternalInterfaceError("INVALID_REQUEST", path + " must be a bounded JSON Schema object.", 400);
  }
  const value = schema as Record<string, unknown>;
  const allowed = new Set(["type", "description", "properties", "required", "additionalProperties", "items", "enum", "minimum", "maximum", "minLength", "maxLength"]);
  if (Object.keys(value).some(key => !allowed.has(key))) throw new ExternalInterfaceError("INVALID_REQUEST", path + " contains an unsupported JSON Schema keyword.", 400);
  if (!["object", "array", "string", "number", "integer", "boolean", "null"].includes(String(value.type))) {
    throw new ExternalInterfaceError("INVALID_REQUEST", path + " requires an explicit supported type.", 400);
  }
  if (value.description !== undefined && typeof value.description !== "string") throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid description.", 400);
  if (value.additionalProperties !== undefined && (value.type !== "object" || typeof value.additionalProperties !== "boolean")) {
    throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid additionalProperties.", 400);
  }
  if (value.properties !== undefined) {
    if (value.type !== "object" || !value.properties || typeof value.properties !== "object" || Array.isArray(value.properties)) throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid properties.", 400);
    for (const [name, child] of Object.entries(value.properties)) {
      if (["__proto__", "prototype", "constructor"].includes(name)) throw new ExternalInterfaceError("INVALID_REQUEST", path + " has unsafe property names.", 400);
      validateRegisteredSchema(child, path + ".properties." + name, depth + 1);
    }
  }
  if (value.required !== undefined) {
    if (value.type !== "object" || !Array.isArray(value.required) || value.required.some(name => typeof name !== "string" || !(name in (value.properties as Record<string, unknown> ?? {})))) throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid required fields.", 400);
  }
  if (value.items !== undefined) {
    if (value.type !== "array") throw new ExternalInterfaceError("INVALID_REQUEST", path + " has items on a non-array.", 400);
    validateRegisteredSchema(value.items, path + ".items", depth + 1);
  }
  if (value.type === "array" && value.items === undefined) throw new ExternalInterfaceError("INVALID_REQUEST", path + " requires items.", 400);
  if (value.enum !== undefined && (!Array.isArray(value.enum) || value.enum.length === 0)) throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid enum.", 400);
  for (const key of ["minimum", "maximum", "minLength", "maxLength"]) if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) throw new ExternalInterfaceError("INVALID_REQUEST", path + " has invalid " + key + ".", 400);
}

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, ApplicationCapability>();
  private readonly staticFacadeIds = new Set<string>();
  constructor(
    private readonly executor: CapabilityExecutor,
    staticFacadeCapabilities: readonly ApplicationCapability[] = [],
    private readonly staticBindingIsCurrent: (capability: ApplicationCapability) => boolean = () => true,
  ) {
    for (const capability of staticFacadeCapabilities) {
      this.register(capability);
      this.staticFacadeIds.add(capability.id);
    }
  }
  register(capability: ApplicationCapability): this {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/.test(capability.id)) throw new ExternalInterfaceError("INVALID_REQUEST", "Capability ID is invalid.", 400);
    if (typeof capability.description !== "string" || !capability.description.trim() || !capability.invocation || typeof capability.invocation.serviceId !== "string" || !capability.invocation.serviceId.trim() || typeof capability.invocation.operationId !== "string" || !capability.invocation.operationId.trim()) throw new ExternalInterfaceError("INVALID_REQUEST", "Capability description and invocation mapping are required.", 400);
    if (capability.access === "roles" && (!Array.isArray(capability.requiredRoles) || !capability.requiredRoles.length || capability.requiredRoles.some(role => typeof role !== "string" || !role.trim()))) throw new ExternalInterfaceError("INVALID_REQUEST", "Role-restricted capabilities require explicit roles.", 400);
    if (capability.access && !["public", "authenticated", "roles"].includes(capability.access)) throw new ExternalInterfaceError("INVALID_REQUEST", "Capability access is invalid.", 400);
    if (capability.moduleId !== undefined && !VALID_MODULE_IDS.has(capability.moduleId)) throw new ExternalInterfaceError("INVALID_REQUEST", "Capability moduleId is invalid.", 400);
    validateRegisteredSchema(capability.inputSchema, "inputSchema");
    validateRegisteredSchema(capability.outputSchema, "outputSchema");
    if (capability.inputSchema.type !== "object" || capability.outputSchema.type !== "object") throw new ExternalInterfaceError("INVALID_REQUEST", "MCP tool input and structured output schemas must be objects.", 400);
    if (this.capabilities.has(capability.id)) throw new ExternalInterfaceError("INVALID_REQUEST", "Capability ID is already registered.", 409);
    const snapshot = structuredClone(capability);
    freezeContract(snapshot);
    this.capabilities.set(snapshot.id, snapshot);
    return this;
  }
  list(principal: ExternalPrincipal | null): ApplicationCapability[] {
    return [...this.capabilities.values()].filter(cap => cap.discoverable !== false && this.isAuthorized(cap, principal));
  }
  listRemote(principal: ExternalPrincipal | null): ApplicationCapability[] {
    if (!principal?.userId) return [];
    return this.list(principal).filter(capability => this.staticFacadeIds.has(capability.id) && this.staticBindingIsCurrent(capability));
  }
  async invokeRemote(id: string, input: unknown, context: ExternalCapabilityContext): Promise<unknown> {
    if (!context.principal?.userId) throw new ExternalInterfaceError("UNAUTHENTICATED", "Authentication is required.", 401);
    const capability = this.capabilities.get(id);
    if (!capability || !this.staticFacadeIds.has(id) || !this.staticBindingIsCurrent(capability)) {
      throw new ExternalInterfaceError("NOT_FOUND", "Capability not found.", 404);
    }
    return this.invoke(id, input, context);
  }
  get(id: string): ApplicationCapability | undefined { return this.capabilities.get(id); }
  isAuthorized(capability: ApplicationCapability, principal: ExternalPrincipal | null): boolean {
    const access = capability.access ?? "authenticated";
    if (access === "public") return true;
    if (!principal?.userId) return false;
    if (access === "roles") return (capability.requiredRoles ?? []).some(role => principal.roles?.includes(role));
    return true;
  }
  async invoke(id: string, input: unknown, context: ExternalCapabilityContext): Promise<unknown> {
    const capability = this.capabilities.get(id);
    if (!capability || capability.discoverable === false) throw new ExternalInterfaceError("NOT_FOUND", "Capability not found.", 404);
    if (!this.isAuthorized(capability, context.principal)) throw new ExternalInterfaceError(context.principal ? "FORBIDDEN" : "UNAUTHENTICATED", context.principal ? "Capability access is forbidden." : "Authentication is required.", context.principal ? 403 : 401);
    const inputErrors = validateCapabilityValue(capability.inputSchema, input);
    if (inputErrors.length) throw new ExternalInterfaceError("INVALID_INPUT", inputErrors.join("; "), 400);
    const output = await this.executor.execute(capability.invocation.serviceId, capability.invocation.operationId, input, context);
    if (validateCapabilityValue(capability.outputSchema, output).length) throw new ExternalInterfaceError("INVALID_OUTPUT", "Backend returned a value that violates the declared output schema.", 500, false);
    return output;
  }
}
