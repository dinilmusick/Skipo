---
name: multi-target-build-spec
description: One Fetch-standard Skipo application with Bun toolchain, authoritative .skipo/deployment.json, and independent Cloudflare, Vercel, and Railway adapters.
---

# SKIPO FETCH APPLICATION AND MULTI-PROVIDER BUILD CONTRACT

## 1. Invariant

A generated Skipo application has exactly one canonical application implementation:

- Canonical application entry: `src/app.ts`
- Application protocol: Web-standard `fetch(request: Request, env: SkipoEnv, ctx?: unknown) => Promise<Response>`
- Authoritative deployment manifest: `.skipo/deployment.json` (validated against `schemas/deployment-target.schema.json`)
- Ownership & checksum provenance: `.skipo/deployment-provenance.json`
- Canonical toolchain & build command: `bun run build` (`bun@1.2.15`, `bun.lock`)
- Provider-specific files are thin generated adapters, never independent application implementations.

```text
                 src/app.ts
          fetch(Request, Env, Context)
                     |
      +--------------+--------------+
      |              |              |
  Cloudflare      Vercel         Railway
   (workerd)    (nodejs22.x)  (bun-container)
      |              |              |
      +--------------+--------------+
                     |
               bun run build
                     |
       independent provider artifacts
```

Application routing, authentication, authorization, and business behavior belong behind the Fetch contract. Provider adapters translate platform bindings or transport requests and delegate to `src/app.ts`.

## 2. Generated provider package contract

| File | Owner | Responsibility |
|---|---|---|
| `.skipo/deployment.json` | `skipo` | Single authoritative deployment-target manifest |
| `.skipo/deployment-provenance.json` | `skipo` | Checksums, generator version, ownership classification |
| `src/app.ts` | `user` | Sole canonical Fetch application entry |
| `src/providers/cloudflare.ts` | `skipo` | Cloudflare Workers `ExportedHandler` wrapper (`workerd`) |
| `src/providers/vercel.ts` | `skipo` | Vercel Node 22 serverless adapter (`api/[...path].js`) |
| `src/providers/railway.ts` | `skipo` | Railway Bun HTTP server (`0.0.0.0:$PORT`, `/health`, `SIGTERM`/`SIGINT`) |
| `src/providers/nodeRequestAdapter.ts` | `skipo` | Shared `IncomingMessage`/`ServerResponse` to Web `Request`/`Response` bridge |
| `scripts/skipo-build.mjs` | `skipo` | Provider-aware build pipeline (`--target cloudflare|vercel|railway|all`) |
| `wrangler.toml` | `skipo` | Cloudflare Worker + `[assets]` configuration |
| `vercel.json` | `skipo` | Vercel routing and output configuration |
| `Dockerfile` | `skipo` | Railway Bun container (`oven/bun:1.2.15-alpine`) |
| `railway.toml` | `skipo` | Railway Dockerfile builder & `/health` check config |

Provider packaging is generated deterministically from `.skipo/deployment.json`. User-owned files (`src/app.ts`) are never silently overwritten during `skipo targets repair` unless `--force` is explicitly provided.

## 3. Canonical CLI & Build Pipeline

- `skipo targets inspect|diagnose|plan|generate|repair|test|certify|connect`
- `skipo build [--target cloudflare|vercel|railway|--all]`
- `skipo deploy [--target cloudflare|vercel|railway|--all] [--env preview|production] [--approve]`

`bun run build` (`scripts/skipo-build.mjs`):
1. Builds frontend assets (`dist/client`) when Vite is present.
2. Bundles the Cloudflare Worker adapter to `dist/providers/cloudflare/worker.js` (strict `workerd` compatibility, no `node:*` or `Bun.*`).
3. Bundles the Vercel adapter to `api/[...path].js` (`nodejs22.x`).
4. Bundles the Railway Bun server to `dist/providers/railway/server.js`.
5. Reports per-provider status independently and exits non-zero if any requested target fails.

## 4. Dependency DAG preservation

Skipo consumes public package contracts (`@dinilmusick/gutts`, `@ultrst-armada/krnl`, `@ultrst-armada/frnlts`, `@ultrst-armada/kloks`, `@ultrst-armada/floks`) and never copies package source or introduces reverse imports.

## 5. Runtime, Portability & Secrets Rules

- Shared core (`src/app.ts`, `src/backend/**`) uses Web Standard APIs only (`Request`, `Response`, `Headers`, `URL`, `fetch`, `crypto.subtle`).
- `node:*` built-ins are allowed only in `src/providers/vercel.ts`, `src/providers/node.ts`, and `src/providers/nodeRequestAdapter.ts`.
- `Bun.*` APIs are allowed only in `src/providers/railway.ts`.
- Cloudflare Workers production runtime remains `workerd` (never replaced by Bun).
- Secrets are referenced by variable name in `.skipo/deployment.json` and managed via provider platforms/secrets stores; literal secret values are never committed.
- Production deployments require explicit `--approve` authorization; non-interactive calls without `--approve` return `pending_authorization`.

## 6. Certification Gate

CI (`multi-provider-certification.yml` and `ci.yml`) must scaffold a fresh application, verify deterministic idempotent generation and self-healing repair, build all three targets with Bun `1.2.15`, and independently verify Cloudflare `workerd` bundle isolation, Vercel HTTP handling, and Railway Docker container `/health` + graceful shutdown.
