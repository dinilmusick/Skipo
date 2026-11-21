# Skipo verified cloud registry — deployment contract

This implementation is intentionally stacked on [verified registry PR #208](https://github.com/dinilmusick/Skipo/pull/208) and on the staged database hardening already merged by [PR #209](https://github.com/dinilmusick/Skipo/pull/209). It must not replace the single Luth provider or the target-side Kloks authorization boundary.

## Deployment identities and configuration

`appId`: canonical immutable ID in `public."ultrst-apps"`.
`deploymentId`: distinct stable UUID, provisioned outside the app and retained across wakes.
`environment`: explicitly provisioned `development|preview|staging|production`.
`APP_URL`: **only ordinary cloud app environment variable**; used solely as the deployment's claimed origin after exact HTTPS validation.

`registryOrigin`, `appId`, `deploymentId`, `environment`, a Luth audience-bound token supplier and the registered capabilities belong to **trusted server-side composition**, not caller-controlled headers or frontend variables. No system database password or registrar authority is sent to an app or browser. Luth and registrar/control-plane infrastructure can separately hold their own managed credentials.

The generated backend-only `createAuthenticatedCloudRegistryClient` is deliberately **not enabled by default** without a verified token supplier and registered deployment identity. The host must inject it into `createEcosystemRuntime({cloudRegistry})`; this causes `heartbeat(env)` and `start(env)` to post to a Luth-authenticated control-plane endpoint, never to direct SQL. The generated client does not mint or self-approve OAuth grants.

```ts
// Server composition only; all values except env.APP_URL come from the
// independently trusted host/registration infrastructure, not HTTP input.
const cloudRegistry = createAuthenticatedCloudRegistryClient({
  registryOrigin: trustedControlPlaneOrigin,
  appId: registeredAppId,
  deploymentId: provisionedDeploymentId,
  environment: registeredEnvironment,
  getLuthBearer: fetchFreshAudienceBoundLuthToken,
});
const ecosystem = createEcosystemRuntime({
  appId: registeredAppId,
  deploymentId: provisionedDeploymentId,
  deploymentEnvironment: registeredEnvironment,
  capabilities: backendCapabilities,
  authenticate: verifyExistingLuthSession,
  cloudRegistry,
});
await ecosystem.start({APP_URL: appUrl});
```

## Proof-backed wake and renew

On a wake or five-minute heartbeat, the server client sends `appId`, `deploymentId`, `environment`, and the validated `APP_URL` origin with its **fresh** Luth bearer. The trusted registry HTTP authority must use `TrustedDeploymentAuthority.attest` backed by a real owner/session verifier and an independent HTTPS challenge of the **exact** provisioned deployment. It must compare every claimed identity field against the attestation, write verified state/proof/lease with a **privileged isolated SQL role**, then refresh only `last_refresh_at` for unchanged origin and proof. A revoked deployment UUID is terminal.

The public deployment-proof endpoint is not an authorization credential. A self-reported APP_URL, nonce echo, arbitrary OAuth callback, local app manifest, or static capability descriptor is insufficient for enrollment. A registrar host must separately defend against DNS rebinding and private-network egress. No preapproved caller-origin list should gate OAuth clients; owner/deployer control of a particular target origin is independently attested.

## Weighted cloud candidate discovery

The new `db/reconciliation/20261121_depm_route_weights.sql` creates a **private** `skipo_ecosystem.deployment_route_weights` table:
- `deployment_id`: FK to persistent verified deployment identity.
- `score`: stored DEPM-computed score, numeric 0–1,000,000 (no per-call calculations).
- `eligible`: persisted DEPM eligibility Boolean.
- `computed_at`: computation timestamp; scores older than 3 hours are rejected.
- `algorithm_version`, `evidence_ref`: DEPM's reproducible calculation provenance.

**The DEPM agent owns scoring and writes.** Do not expose a score POST endpoint to ordinary apps. The registry requires both the DEPM row and active canonical app, verified proof, unexpired lease, fresh deployment heartbeat, exact environment and current revision containing the requested operation. Candidates sort `score DESC, deployment_id ASC` deterministically. The authority checks the same authenticated Luth user/session/caller/source workspace/target workspace **before and after** selection, and per-deployment positive grant authorization; invoke must revalidate again at the target-side Kloks boundary.

`invokeRankedCandidates` moves to the next ranked deployment **only** for timed-out/temporarily unavailable calls. Missing/revoked authorization (401/403), bad URL, malformed identity, invalid input and any non-transient error stop the escalation. Potentially executed writes require verified **durable cross-deployment deduplication** before retry. Passing an idempotency key alone is not sufficient proof.

## SQL replay and certification

**Never apply directly to production from this PR.**

On an authorized disposable **isolated Neon branch**, replay PR #209's normalized Skipo/Luth schema and guardrails and exact-head PR #208 registry contract, apply `20261121_depm_route_weights.sql`, then run `db/tests/010_ranked_registry_weights.test.sql` with `ON_ERROR_STOP=1`. That fixture uses synthetic IDs, checks score ordering, score staleness and terminal revocation, and `ROLLBACK`s. Independently check SQL role split (`PUBLIC`/generated clients cannot write to the table or proofs), current app, expired lease, malformed descriptor, stale snapshot and revoked grant. Preserve production app identity, legacy row associations and historical revisions.

**Outstanding integration gates:** provider-supplied DEPM telemetry/score writer and grants, real Luth owner registrar, least-privilege SQL roles, Aiko/SRKL cloud invocation and Brwlr UDP end-to-end acceptance. Neither this PR nor tests with synthetic data certify those external paths. Do not merge #208/#245 or declare the complete routing ladder ready until integration tests and independently reviewed exact-head checks pass.
