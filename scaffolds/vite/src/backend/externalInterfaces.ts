import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
import { verifyLuthMcpAccessToken } from '@ultrst-armada/kloks/backend/auth';
import type { AikoCapability } from '@ultrst-armada/kloks/aiko';
import type { FodEndpointDescriptor } from '@ultrst-armada/kloks/fod';
import { backendFacade, type BackendFacade } from './BackendFacade.js';
import { ExternalInterfaceError, type ApplicationCapability } from './external/contract.js';
import { CapabilityRegistry, validateCapabilityValue } from './external/registry.js';
import { createBackendCapabilityExecutor } from './external/backendExecutor.js';
import { createExternalHttpHandler } from './external/httpAdapter.js';
import { createMcpHandler } from './external/mcpAdapter.js';
import { getLuthSession } from './auth/luthSession.js';

export function createAppExternalInterfaces(
  backend: BackendFacade = backendFacade,
  remoteStaticFacadeIds: readonly string[] = [],
  env: Record<string, unknown> = {},
) {
  // The application chooses these IDs during server composition. Saved workflows
  // and request metadata must never populate this allowlist.
  const remoteIds = new Set(remoteStaticFacadeIds);
  const descriptors = backend.listCapabilities().map(capability => ({
    sourceId: capability.id,
    remote: remoteIds.has(capability.id),
    hasInputSchema: capability.inputSchema !== undefined,
    hasOutputSchema: capability.outputSchema !== undefined,
    registration: {
      // Escape the facade ID into a stable tool name shared across transports.
      id: capability.id.replace(/[^a-zA-Z0-9.-]/gu, character => '_' + character.codePointAt(0)!.toString(16) + '_'),
      name: capability.name,
      serviceName: capability.serviceName,
      description: capability.description,
      inputSchema: capability.inputSchema as unknown as ApplicationCapability['inputSchema'],
      outputSchema: capability.outputSchema as unknown as ApplicationCapability['outputSchema'],
      invocation: { serviceId: capability.serviceId, operationId: capability.invocation.operation },
      access: 'authenticated',
      discoverable: true,
    } satisfies ApplicationCapability,
  }));
  for (const entry of descriptors) {
    if (entry.remote && (!entry.hasInputSchema || !entry.hasOutputSchema || !entry.registration.description.trim())) {
      throw new ExternalInterfaceError('INVALID_REQUEST', 'Remote backend capability ' + entry.registration.id + ' requires an explicit description, inputSchema and outputSchema.', 400);
    }
  }
  // Unspecified or incomplete contracts are never converted into permissive tools.
  const completeDescriptors = descriptors.filter(entry => entry.hasInputSchema && entry.hasOutputSchema && entry.registration.description.trim());
  const staticFacade = completeDescriptors.filter(entry => entry.remote);
  const staticDescriptorsById = new Map(staticFacade.map(entry => [entry.registration.id, entry]));
  const staticServices = new Map(staticFacade.map(({ registration }) => [
    registration.id, backend.getService(registration.invocation.serviceId),
  ]));
  const registry = new CapabilityRegistry(
    createBackendCapabilityExecutor(backend),
    staticFacade.map(entry => entry.registration),
    capability => {
      const { serviceId, operationId } = capability.invocation;
      try {
        if (backend.getService(serviceId) !== staticServices.get(capability.id)) return false;
      } catch { return false; }
      const original = staticDescriptorsById.get(capability.id);
      const matches = backend.listCapabilities().filter(item => item.serviceId === serviceId && item.invocation.operation === operationId);
      return !!original && matches.length === 1 && matches[0].id === original.sourceId && matches[0].description === capability.description &&
        JSON.stringify(matches[0].inputSchema) === JSON.stringify(capability.inputSchema) &&
        JSON.stringify(matches[0].outputSchema) === JSON.stringify(capability.outputSchema);
    },
  );
  for (const entry of completeDescriptors) {
    if (!entry.remote) registry.register(entry.registration);
  }
  const typedInputs = new Set(completeDescriptors.map(entry => entry.registration.id));
  const authenticate = async (request: Request) => {
    // A bearer is an external MCP grant, never an interchangeable app cookie.
    // Kloks performs issuer validation and resource-audience binding through Luth.
    const bearer = request.headers.get('authorization');
    if (bearer) {
      const verified = await verifyLuthMcpAccessToken(bearer, new URL(request.url).origin);
      return verified ? { userId: verified.id, roles: [] } : null;
    }
    const session = await getLuthSession(request, env);
    if (!session?.user?.id || !session.session?.id) return null;
    return {
      userId: String(session.user.id),
      sessionId: String(session.session?.id ?? ''),
      // Luth authenticates identity, not an editor/admin capability grant.
      roles: [],
    };
  };
  async function executionBindings(request: Request) {
    const principal = await authenticate(request);
    if (!principal) throw new ExternalInterfaceError('UNAUTHENTICATED', 'Authentication is required.', 401);

    const requestId = crypto.randomUUID();
    const invoke = async (id: string, input: unknown, transport: 'workflow' | 'agent') => {
      const current = await authenticate(request);
      if (!current || current.userId !== principal.userId || current.sessionId !== principal.sessionId) {
        throw new ExternalInterfaceError('UNAUTHENTICATED', 'The execution session is no longer valid.', 401);
      }
      try {
        return await registry.invoke(id, input, { principal: current, transport, requestId });
      } catch (error) {
        if (error instanceof ExternalInterfaceError && error.expose) throw error;
        throw new ExternalInterfaceError('INTERNAL_ERROR', 'Capability execution failed.', 500);
      }
    };

    const catalog = registry.list(principal);
    const endpoints: FodEndpointDescriptor[] = catalog.map(capability => ({
      id: capability.id,
      serviceId: capability.invocation.serviceId,
      serviceName: capability.serviceName ?? capability.invocation.serviceId,
      operationId: capability.invocation.operationId,
      operationName: capability.name ?? capability.id,
      description: capability.description,
      inputSchema: capability.inputSchema,
      outputSchema: capability.outputSchema,
      invoke: input => invoke(capability.id, input, 'workflow'),
    }));
    const aikoCapabilities: AikoCapability[] = catalog.map(capability => ({
      id: capability.id,
      name: capability.name ?? capability.id,
      description: capability.description,
      sourceKind: 'endpoint',
      sourceId: capability.id,
      inputSchema: capability.inputSchema,
      validateInput: typedInputs.has(capability.id)
        ? (input: unknown) => validateCapabilityValue(capability.inputSchema, input) : undefined,
      execute: input => invoke(capability.id, input, 'agent'),
    }));
    return { endpoints, aikoCapabilities };
  }

  return {
    registry,
    executionBindings,
    http: createExternalHttpHandler({ registry, authenticate }),
    mcp: createMcpHandler({
      registry, authenticate,
      authorizationServer: new URL('/api/auth', DEFAULT_LUTH_URL).href,
    }),
  };
}

export const externalInterfaces = createAppExternalInterfaces();
