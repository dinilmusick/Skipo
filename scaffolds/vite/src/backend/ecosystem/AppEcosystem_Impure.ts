import { getLuthSession } from '../auth/luthSession.js';
import { createEcosystemRuntime } from './generated/ecosystemRuntime_Impure.js';
import { workspaceCapabilities, workspaceServiceCapabilities } from './generated/workspaceCapabilities_Impure.js';
import { appId } from './appIdentity_Pure.js';

export const ecosystem = createEcosystemRuntime({
  appId,
  authenticate: async (request, env) => (await getLuthSession(request, env))?.user?.id ?? null,
  capabilities: workspaceCapabilities(appId),
  serviceCapabilities: workspaceServiceCapabilities,
});
