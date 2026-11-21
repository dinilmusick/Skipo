# Skipo native authenticated capability routing

The `scripts/skipo_native_peer.py` generator and native desktop packager bundle
`peer/nodeBeacon.mjs` exclusively inside native targets. The canonical Fetch
handler, browser app, Vercel and Cloudflare builds import **no** UDP/TLS code.

## Contract

1. A UDP `skipo.peer.v1` packet advertises only `appId`, an ephemeral `instanceId`, `sentAt`, and optionally `capabilityPort`. Discovery is untrusted; the observed private socket IP is not an identity proof.
2. The native host explicitly starts `NativeCapabilityHost` with a TLS key, certificate, a target-controlled Luth token **verifier/authorizer**, and the real capability `dispatch` implementation. Default binding is loopback; opt in to LAN listening with `host: '0.0.0.0'`.
3. Only after the TLS host actually starts, start `NativeUdpBeacon` with its real bound `capabilityPort`. A static packaged shell remains discovery-only until a real Luth-integrated host is supplied.
4. Pairing state comes from a separate authenticated user-consented flow: `Map<instanceId, { appId, instanceId, capabilityPort, caPem, serverName }>`. Never source the certificate, endpoint name, URL, secrets or credentials from UDP. The client connects to the observed private IP with the pinned TLS certificate authority and verified server name. Never disable TLS validation.
5. `invokeNativeCapability` requires `targetAppId`, `callerAppId`, `workspaceId`, `userId`, `operation`, `input`, a Luth access `token`, unique `requestId`, and an authoritative operation effect (`read` or `write`). The target authorizer must verify signature, issuer, expiry, audience, active status, user, caller, operation, workspace grants and revocation **on every invocation**. Boolean allow alone is not accepted. The service rejects mismatches with 403 and never runs the requested operation.
6. On missing or definitively unreachable paired peers, invoke the injected authenticated `resolveRankedCloudCandidates` function. It must return `[{ appId, url, verified: true, eligible: true }, ...]` in DEPM's already persisted priority order. No weights are recomputed by the client. Only HTTPS origins are accepted. Request identity, operation, input and idempotency key are preserved across tiers.
7. 401/403, malformed targets, TLS identity failures and ambiguous writes stop terminally. Explicitly unreachable connections may fall back; timeouts/503 can only retry read-only operations. Never replay a write after uncertain execution, even with an idempotency key, unless globally shared deduplication is proven. The local host keeps bounded per-principal request deduplication in memory.

## Native-only integration

```js
import { NativeUdpBeacon, NativeCapabilityHost,
         invokeNativeCapability } from './peer/nodeBeacon.mjs';

// Supply an already-configured Luth verifier and authorized capability
// implementation. No substitute or local JWT parsing is provided.
const host = new NativeCapabilityHost({
  appId: 'aiko', tlsKey, tlsCert, authorize: luthGrantVerifier,
  dispatch: authorizedCapabilityDispatcher,
  host: '0.0.0.0',
});
const { port } = await host.start();
const discovery = new NativeUdpBeacon({ appId: 'aiko', capabilityPort: port });
await discovery.start();
// The calling native app supplies a paired certificate and a verified
// authenticated registry resolver to invokeNativeCapability(...).
```

## Verification and limitations

Regression tests send actual UDP loopback packets, invoke a real pinned TLS target, verify target grant rejection, revocation and user/workspace isolation, deduplicate repeated requests, reject conflicting retries and test LAN address restrictions, timeout/write safety and cloud ordering. Run `python -m pytest -q tests/test_native_peer_cli.py`.

A Skipo `--backend static` Electron shell does **not** automatically start a capability endpoint or acquire a Luth identity. Native OAuth/pairing, actual Brwlr-to-Aiko/SRKL deployment integration, signed mobile builds and WAN production acceptance must be independently proved in their respective lanes. Android/iOS remain NSD/Bonjour discovery with no automatic authenticated native capability listener.