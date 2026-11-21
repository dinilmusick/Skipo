/** App-server-only Luth transport; generated apps need APP_URL but no registry/DB secret. */
import {
  validatedDeploymentOrigin, normalizeStaticCapabilityDescriptors,
  type EcosystemEnv,
} from './deploymentStore_Impure.js';
import type {
  CapabilitySelector, ResolvedRegistryCapability,
  RegistryEnvironment,
} from './verifiedCapabilityDiscovery_Impure.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const appPattern = /^[a-z][a-z0-9-]{0,62}$/;
const environments = new Set(['development', 'preview', 'staging', 'production']);
const intervalMillis = 5 * 60_000;

export interface CloudRegistryClientOptions {
  /** Trusted control-plane origin, provisioned in the server composition, never from request data. */
  registryOrigin: string;
  appId: string;
  deploymentId: string;
  environment: RegistryEnvironment;
  /** Returns a fresh Luth audience-bound access credential from a trusted server adapter. */
  getLuthBearer: () => Promise<string | null>;
  send?: typeof fetch;
}

export function createAuthenticatedCloudRegistryClient(options: CloudRegistryClientOptions) {
  if (!options || !appPattern.test(options.appId) ||
      !uuidPattern.test(options.deploymentId) || !environments.has(options.environment) ||
      typeof options.getLuthBearer !== 'function') {
    throw new Error('Stable application/deployment identity and Luth token supplier required.');
  }
  const registryOrigin = validatedDeploymentOrigin(options.registryOrigin);
  const send = options.send ?? globalThis.fetch;
  let heartbeatPending: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function post(path: string, body: object): Promise<Response> {
    const bearer = await options.getLuthBearer();
    if (typeof bearer !== 'string' || !bearer || /[\r\n]/.test(bearer) ||
        bearer.length > 16_384) {
      throw new Error('Live Luth registry credential required.');
    }
    const response = await send(registryOrigin + path, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: {
        authorization: 'Bearer ' + bearer,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.redirected || response.url && !response.url.startsWith(registryOrigin + '/')) {
      throw new Error('Registry transport redirected away from the trusted authority.');
    }
    if (response.status === 401 || response.status === 403) {
      const denial = new Error('Registry authorization denied.') as Error & { status: number };
      denial.status = response.status;
      throw denial;
    }
    if (!response.ok) throw new Error('Registry authority unavailable: HTTP ' + response.status);
    return response;
  }

  /** Registration requires an independently Luth-approved proof challenge at the authority. */
  async function heartbeat(env: EcosystemEnv): Promise<void> {
    if (heartbeatPending) return heartbeatPending;
    heartbeatPending = (async () => {
      const origin = validatedDeploymentOrigin(env.APP_URL);
      await post('/api/ecosystem/registry/heartbeat', {
        appId: options.appId, deploymentId: options.deploymentId,
        environment: options.environment, origin,
      });
    })().finally(() => { heartbeatPending = undefined; });
    return heartbeatPending;
  }
  async function candidates(selector: CapabilitySelector): Promise<ResolvedRegistryCapability[]> {
    if (!selector || !appPattern.test(selector.appId) ||
      !environments.has(selector.environment)) {
      throw new Error('Invalid cloud registry target.');
    }
    const response = await post('/api/ecosystem/registry/resolve', selector);
    const result: unknown = await response.json();
    if (!Array.isArray(result) || result.length > 64) {
      throw new Error('Invalid cloud registry response.');
    }
    return result.map(value => {
      if (!value || typeof value !== 'object') throw new Error('Malformed registry candidate.');
      const item = value as ResolvedRegistryCapability;
      const [descriptor] = normalizeStaticCapabilityDescriptors([item.descriptor]);
      if (!uuidPattern.test(item.deploymentId) ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 ||
          descriptor.id !== selector.capabilityId ||
          validatedDeploymentOrigin(item.url) !== item.url) {
        throw new Error('Invalid verified cloud registry target.');
      }
      return { deploymentId: item.deploymentId, revision: item.revision,
        url: item.url, descriptor };
    });
  }

  /** Startup wakes the app; ongoing renewal never reuses stale authority without Luth. */
  function start(env: EcosystemEnv): Promise<void> {
    if (!timer) {
      timer = setInterval(() => {
        void heartbeat(env).catch(() => console.error('[Skipo] Luth registry heartbeat failed.'));
      }, intervalMillis);
      (timer as unknown as { unref?: () => void }).unref?.();
    }
    return heartbeat(env);
  }
  function stop(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  }
  return { heartbeat, candidates, start, stop };
}
