# Skipo Unified Multi-Provider Deployment & Bun Guide

Skipo deploys a single canonical Web Standard Fetch application (`src/app.ts`) to **Cloudflare Workers**, **Vercel**, and **Railway** from one repository and one codebase, using **Bun (`bun@1.2.15`)** for development, dependency management, building, and testing—while preserving Cloudflare Workers' native `workerd` production runtime.

## 1. Authoritative Deployment Contract

Every application has a single source of truth in `.skipo/deployment.json` (validated against `schemas/deployment-target.schema.json`):

```json
{
  "schemaVersion": 1,
  "application": {
    "name": "my-app",
    "root": ".",
    "entrypoint": "src/app.ts",
    "protocol": "fetch"
  },
  "build": {
    "packageManager": "bun@1.2.15",
    "command": "bun run build",
    "clientOutDir": "dist/client"
  },
  "targets": {
    "cloudflare": {
      "enabled": true,
      "adapter": "cloudflare",
      "runtime": "workerd",
      "configPath": "wrangler.toml",
      "entrypoint": "src/providers/cloudflare.ts",
      "output": "dist/providers/cloudflare/worker.js"
    },
    "vercel": {
      "enabled": true,
      "adapter": "vercel",
      "runtime": "nodejs22.x",
      "configPath": "vercel.json",
      "entrypoint": "src/providers/vercel.ts",
      "output": "api/[...path].js"
    },
    "railway": {
      "enabled": true,
      "adapter": "railway",
      "runtime": "bun-container",
      "configPath": "railway.toml",
      "dockerfile": "Dockerfile",
      "entrypoint": "src/providers/railway.ts",
      "output": "dist/providers/railway/server.js",
      "port": 8080,
      "healthcheckPath": "/health"
    }
  }
}
```

Legacy `skipo.providers.json` files are automatically migrated into `.skipo/deployment.json` when running `skipo targets generate` or `skipo targets repair`.

## 2. Canonical Application & Provider Adapters

- **`src/app.ts`** (user-owned): Exports `fetch(request: Request, env: SkipoEnv, ctx?: unknown): Promise<Response>` using Web Standard APIs only.
- **`src/providers/cloudflare.ts`** (`skipo`-owned): Thin `ExportedHandler` wrapper for Cloudflare Workers (`workerd`). Zero `node:*` or `Bun.*` imports.
- **`src/providers/vercel.ts`** (`skipo`-owned): Thin Vercel Node 22 serverless adapter (`api/[...path].js`) bridging `IncomingMessage`/`ServerResponse` via `src/providers/nodeRequestAdapter.ts`.
- **`src/providers/railway.ts`** (`skipo`-owned): Thin Bun HTTP server listening on `0.0.0.0:$PORT`, serving `dist/client` static assets + `/health`, and handling `SIGTERM`/`SIGINT` graceful shutdown.

## 3. CLI Reference

```bash
# Inspect current target configuration and provenance
skipo targets inspect --json

# Diagnose schema, drift, runtime compatibility, and secrets hygiene
skipo targets diagnose --json

# Preview generation/repair plan without writing files
skipo targets plan --json

# Generate or migrate .skipo/deployment.json and provider adapters
skipo targets generate

# Self-heal drifted Skipo-owned files (preserves user-owned src/app.ts unless --force)
skipo targets repair

# Run multi-provider certification checks
skipo targets certify --json

# Build all or specific providers
skipo build --all
skipo build --target cloudflare

# Deploy (preview by default; production requires --approve)
skipo deploy --all --env preview
skipo deploy --target cloudflare --env production --approve
```

## 4. Runtime Isolation & Secrets Hygiene

- **Cloudflare `workerd` isolation**: `src/app.ts` and `src/backend/**` must not import `node:*` built-ins or `Bun.*` globals. `node:*` is restricted to `src/providers/vercel.ts`, `src/providers/node.ts`, and `src/providers/nodeRequestAdapter.ts`; `Bun.*` is restricted to `src/providers/railway.ts`.
- **Secrets**: Never commit secret values in `.skipo/deployment.json`, `wrangler.toml`, `vercel.json`, or `railway.toml`. Reference variable names in `env.requiredSecrets` and configure values in Cloudflare/Vercel/Railway dashboards or CI secrets.
- **Production Guardrail**: Non-interactive `skipo deploy --env production` without `--approve` returns `pending_authorization` without mutating live infrastructure.
