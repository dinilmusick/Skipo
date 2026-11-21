/** Server-only DEPM-ranked discovery. Scores are persisted by DEPM, never calculated on a call. */
import { validStaticHandle, validatedDeploymentOrigin, type Query } from './deploymentStore_Impure.js';
import {
  createVerifiedCapabilityDiscovery, type CapabilitySelector,
  type ResolvedRegistryCapability, type VerifiedDiscoveryPolicy,
  type AuthenticatedDiscoveryIdentity,
} from './verifiedCapabilityDiscovery_Impure.js';

const appPattern = /^[a-z][a-z0-9-]{0,62}$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const environments = new Set(['development', 'preview', 'staging', 'production']);
type WeightedRow = { deployment_id: string; revision: number | string; score: number | string };
const principalKey = (identity: AuthenticatedDiscoveryIdentity | null): string | null => {
  if (!identity) return null;
  const values = [identity.userId, identity.sessionId, identity.callerAppId,
    identity.sourceWorkspaceId, identity.targetWorkspaceId];
  return values.every(value => typeof value === 'string' && value.trim())
    ? JSON.stringify(values) : null;
};
function validateSelector(selector: CapabilitySelector): void {
  if (!selector || typeof selector.appId !== 'string' || !appPattern.test(selector.appId) ||
    !validStaticHandle(selector.capabilityId) || !environments.has(selector.environment) ||
    (selector.revision !== undefined &&
      (!Number.isSafeInteger(selector.revision) || selector.revision < 1)) ||
    (selector.deploymentId !== undefined && !uuidPattern.test(selector.deploymentId))) {
    throw new Error('Invalid ranked registry application, capability or deployment selector.');
  }
}
const weightedSql = [
  'SELECT d.deployment_id::text AS deployment_id, r.revision, w.score',
  'FROM skipo_ecosystem.deployments d',
  'JOIN public."ultrst-apps" apps ON apps.app_id=d.app_id AND apps.status=\'active\'',
  'JOIN skipo_ecosystem.deployment_route_weights w ON w.deployment_id=d.deployment_id',
  'JOIN LATERAL (SELECT revision, descriptors FROM',
  'skipo_ecosystem.deployment_capability_revisions',
  'WHERE deployment_id=d.deployment_id ORDER BY revision DESC LIMIT 1) r ON true',
  'WHERE d.app_id=$1 AND d.environment=$3',
  'AND ($4::bigint IS NULL OR r.revision=$4::bigint)',
  'AND ($5::uuid IS NULL OR d.deployment_id=$5::uuid)',
  'AND d.verification_state=\'verified\'',
  'AND NULLIF(btrim(d.verification_proof_digest),\'\') IS NOT NULL',
  'AND d.lease_expires_at > statement_timestamp()',
  'AND d.last_refresh_at > statement_timestamp() - interval \'15 minutes\'',
  'AND w.eligible=true',
  'AND w.computed_at <= statement_timestamp()',
  'AND w.computed_at > statement_timestamp() - interval \'3 hours\'',
  'AND EXISTS (SELECT 1 FROM jsonb_array_elements(',
  'CASE WHEN jsonb_typeof(r.descriptors)=\'array\' THEN r.descriptors',
  'ELSE \'[]\'::jsonb END) AS item(descriptor)',
  'WHERE item.descriptor->>\'id\'=$2',
  'AND COALESCE((item.descriptor->>\'discoverable\')::boolean,true))',
  'ORDER BY w.score DESC, d.deployment_id ASC LIMIT 64',
].join(' ');

/** A valid Luth session + grant is checked separately for EACH selected deployment. */
export function createRankedVerifiedDeploymentDiscovery(query: Query, policy: VerifiedDiscoveryPolicy) {
  if (typeof query !== 'function' || !policy ||
    typeof policy.authenticate !== 'function' || typeof policy.authorize !== 'function') {
    throw new Error('Authenticated Luth registry policy and query are required.');
  }
  const verifier = createVerifiedCapabilityDiscovery(query, policy);
  async function candidates(request: Request, selector: CapabilitySelector):
    Promise<ResolvedRegistryCapability[]> {
    validateSelector(selector);
    const identity = principalKey(await policy.authenticate(request, selector.appId, selector.environment));
    if (!identity) return [];
    const rows = await query<WeightedRow>(weightedSql, [
      selector.appId, selector.capabilityId, selector.environment,
      selector.revision ?? null, selector.deploymentId ?? null,
    ]);
    if (!Array.isArray(rows) || rows.length > 64) throw new Error('Invalid DEPM candidate set.');
    const ordered = rows.map(row => {
      const score = Number(row.score);
      const revision = Number(row.revision);
      if (!uuidPattern.test(row.deployment_id) ||
        !Number.isFinite(score) || score < 0 || score > 1_000_000 ||
        !Number.isSafeInteger(revision) || revision < 1) {
        throw new Error('Malformed persisted DEPM weight or candidate.');
      }
      return { deploymentId: row.deployment_id, score, revision };
    }).sort((a, b) => b.score - a.score ||
      a.deploymentId.localeCompare(b.deploymentId));
    const verified: ResolvedRegistryCapability[] = [];
    const seen = new Set<string>();
    for (const row of ordered) {
      if (seen.has(row.deploymentId)) throw new Error('Duplicated weighted deployment.');
      seen.add(row.deploymentId);
      if (principalKey(await policy.authenticate(request, selector.appId, selector.environment)) !== identity) {
        return [];
      }
      const result = await verifier.resolve(request, {
        ...selector, deploymentId: row.deploymentId, revision: row.revision,
      });
      if (result?.deploymentId.toLowerCase() === row.deploymentId.toLowerCase()) verified.push(result);
    }
    return principalKey(await policy.authenticate(request, selector.appId, selector.environment)) === identity
      ? verified : [];
  }
  return { candidates };
}

/** Authorization failures never fall back; potentially executed writes need durable replay proof. */
export async function invokeRankedCandidates<T>(
  candidates: readonly ResolvedRegistryCapability[],
  invoke: (candidate: ResolvedRegistryCapability) => Promise<T>,
  options: {
    readOnly: boolean;
    idempotencyKey?: string;
    /** Must check actual cross-deployment durable deduplication, not merely key presence. */
    verifyReplaySafe?: (key: string, failure: unknown) => Promise<boolean>;
    /** Revalidate live Luth principal, workspace grant, deployment and revision before each hop. */
    revalidate: (candidate: ResolvedRegistryCapability) => Promise<boolean>;
  },
): Promise<{ candidate: ResolvedRegistryCapability; value: T }> {
  if (!candidates.length) throw new Error('No eligible verified deployment.');
  if (typeof invoke !== 'function' || !options || typeof options.readOnly !== 'boolean' ||
      typeof options.revalidate !== 'function') {
    throw new Error('Ranked invocation requires explicit safety semantics.');
  }
  let lastFailure: unknown;
  for (const candidate of candidates) {
    // Never downgrade or skip a malformed target, missing grant or changed principal.
    if (!uuidPattern.test(candidate.deploymentId) ||
      validatedDeploymentOrigin(candidate.url) !== candidate.url ||
      !await options.revalidate(candidate)) {
      throw new Error('Ranked target identity or authorization changed.');
    }
    try {
      return { candidate, value: await invoke(candidate) };
    } catch (failure) {
      const status = Number((failure as { status?: unknown })?.status);
      if (status === 401 || status === 403) throw failure;
      const retryable = [408, 429, 502, 503, 504].includes(status) ||
        (failure as { name?: unknown })?.name === 'TimeoutError' ||
        (failure as { code?: unknown })?.code === 'ETIMEDOUT';
      if (!retryable) throw failure;
      if (!options.readOnly && !(options.idempotencyKey &&
        options.verifyReplaySafe && await options.verifyReplaySafe(options.idempotencyKey, failure))) {
        throw failure;
      }
      lastFailure = failure;
    }
  }
  throw lastFailure ?? new Error('All verified deployment candidates unavailable.');
}
