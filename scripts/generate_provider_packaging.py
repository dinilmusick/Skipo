#!/usr/bin/env python3
"""Generate provider packaging around one Web-standard Fetch application."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

BUN_VERSION = "1.2.15"
GENERATOR_VERSION = "2.0.0"

SCAFFOLD_APP_SOURCE = """import { backendFacade } from "./backend/__SKIPO_BACKEND_ENTRY__.js";
import { createAppExternalInterfaces } from "./backend/externalInterfaces.js";
import { proxyLuthAuthRequest } from "./backend/auth/luthSession.js";

/**
 * Canonical Web-standard application entrypoint.
 * All provider adapters delegate to this handler; add application routes here.
 */
export interface SkipoEnv {
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  [key: string]: unknown;
}

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

async function fetchStaticAsset(
  request: Request,
  assets: SkipoEnv["ASSETS"],
): Promise<Response | null> {
  if (!assets || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith("/api/") || pathname === "/mcp") return null;

  const candidates: string[] = [];
  if (pathname === "/") {
    candidates.push("/index.html");
  } else if (!pathname.includes(".")) {
    const cleanPath = pathname.replace(/\\/$/, "");
    candidates.push(`${cleanPath}.html`, `${cleanPath}/index.html`, pathname, "/index.html");
  } else {
    candidates.push(pathname);
  }

  for (const candidate of candidates) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = candidate;
    const response = await assets.fetch(new Request(assetUrl, request));
    if (response.status !== 404) return response;
  }
  return null;
}

export async function fetch(
  request: Request,
  env: SkipoEnv = {},
  _ctx?: unknown,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const authProxy = await proxyLuthAuthRequest(request);
  if (authProxy) return authProxy;
  const interfaces = createAppExternalInterfaces(backendFacade, [], env);
  const mcp = await interfaces.mcp(request);
  if (mcp) return mcp;
  const http = await interfaces.http(request);
  if (http) return http;
  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return Response.json({ status: "ok", runtime: "fetch" }, { headers: cors });
  }
  const assetResponse = await fetchStaticAsset(request, env.ASSETS);
  if (assetResponse) return assetResponse;
  return Response.json({ error: "Not Found" }, { status: 404, headers: cors });
}

export default { fetch };
"""

APP_SOURCE = SCAFFOLD_APP_SOURCE

CLOUDFLARE_SOURCE = """import { fetch } from "../app.js";

/** Cloudflare Worker adapter (workerd); application behavior remains in ../app.ts. */
export default {
  fetch(request: Request, env: any, ctx: ExecutionContext) {
    return fetch(request, env, ctx);
  },
};
"""

NODE_REQUEST_ADAPTER_SOURCE = """import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

export type FetchHandler = (request: Request, env?: Record<string, unknown>) => Promise<Response>;

export async function writeWebResponse(outgoing: ServerResponse, response: Response): Promise<void> {
  outgoing.statusCode = response.status;
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const fallbackCookies: string[] = [];
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() === 'set-cookie') fallbackCookies.push(value);
    else outgoing.setHeader(name, value);
  });
  const setCookies = cookies.length > 0 ? cookies : fallbackCookies;
  if (setCookies.length > 0) outgoing.setHeader('set-cookie', setCookies);
  outgoing.end(Buffer.from(new Uint8Array(await response.arrayBuffer())));
}

export async function dispatchNodeRequest(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handler: FetchHandler,
  env: Record<string, unknown> = process.env,
): Promise<void> {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }

    const protocol = headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https';
    const host = headers.get('host') || 'localhost';
    const url = new URL(incoming.url || '/', `${protocol}://${host}`);
    const method = (incoming.method || 'GET').toUpperCase();
    const init: RequestInit & { duplex?: 'half' } = { method, headers };

    if (method !== 'GET' && method !== 'HEAD') {
      init.body = Readable.toWeb(incoming) as unknown as BodyInit;
      init.duplex = 'half';
    }

    const request = new Request(url, init);
    const response = await handler(request, env);
    await writeWebResponse(outgoing, response);
  } catch (error) {
    outgoing.statusCode = 500;
    outgoing.setHeader('content-type', 'application/json; charset=utf-8');
    outgoing.end(JSON.stringify({
      error: 'Internal Server Error',
      message: error instanceof Error ? error.message : 'Unknown error',
    }));
  }
}

export default dispatchNodeRequest;
"""

VERCEL_SOURCE = """import type { IncomingMessage, ServerResponse } from "node:http";
import { dispatchNodeRequest } from "./nodeRequestAdapter.js";
import { fetch } from "../app.js";

export const config = { api: { bodyParser: false } };
export default function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  return dispatchNodeRequest(request, response, fetch, process.env);
}
"""

VERCEL_ADAPTER_SOURCE = """import type { IncomingMessage, ServerResponse } from "node:http";
import { dispatchNodeRequest } from "./nodeRequestAdapter.js";
import { fetchHandler } from "../backend/adapters/httpsAdapter.js";

export const config = { api: { bodyParser: false } };
export default function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  return dispatchNodeRequest(request, response, fetchHandler, process.env);
}
"""

RAILWAY_SOURCE = """import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fetch } from "../app.js";

const root = process.cwd();
const clientDir = resolve(root, "dist/client");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const assets = {
  async fetch(request: Request): Promise<Response> {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    const requested = resolve(clientDir, `.${pathname}`);
    if (requested !== clientDir && !requested.startsWith(clientDir + sep)) {
      return new Response("Not Found", { status: 404 });
    }
    try {
      const body = await readFile(requested);
      return new Response(body, {
        headers: { "content-type": MIME_TYPES[extname(requested)] || "application/octet-stream" },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  },
};

const port = Number(process.env.PORT || 3000);
const hostname = "0.0.0.0";

const serveFn = (globalThis as any).Bun?.serve;
if (typeof serveFn !== "function") {
  throw new Error("Railway adapter requires the Bun runtime (Bun.serve unavailable).");
}

const server = serveFn({
  port,
  hostname,
  async fetch(request: Request) {
    try {
      return await fetch(request, { ...process.env, ASSETS: assets });
    } catch (error) {
      console.error("[skipo:railway] Unhandled request error:", error);
      return Response.json(
        {
          error: "Internal Server Error",
          message: error instanceof Error ? error.message : "Unknown error",
        },
        { status: 500 },
      );
    }
  },
});

console.log(`[skipo:railway] Listening on http://${hostname}:${server.port}`);

const shutdown = (signal: string) => {
  console.log(`[skipo:railway] Received ${signal}, shutting down gracefully...`);
  try {
    server.stop(true);
  } finally {
    process.exit(0);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
"""

NODE_SOURCE = """import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { fetch } from "../app.js";
import { writeWebResponse } from "./nodeRequestAdapter.js";

const root = process.cwd();
const assets = {
  async fetch(request: Request): Promise<Response> {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    const requested = resolve(root, "dist/client", `.${pathname}`);
    const base = resolve(root, "dist/client");
    if (requested !== base && !requested.startsWith(base + sep)) {
      return new Response("Not Found", { status: 404 });
    }
    try {
      const body = await readFile(requested);
      const types: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".png": "image/png",
      };
      return new Response(body, {
        headers: { "content-type": types[extname(requested)] || "application/octet-stream" },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  },
};

const port = Number(process.env.PORT || 3000);
const server = createServer(async (incoming, outgoing) => {
  try {
    const protocol = incoming.headers["x-forwarded-proto"] || "http";
    const host = incoming.headers.host || "localhost";
    const chunks: Uint8Array[] = [];
    for await (const chunk of incoming) chunks.push(
      typeof chunk === "string" ? Buffer.from(chunk) : chunk,
    );
    const body = incoming.method === "GET" || incoming.method === "HEAD"
      ? undefined
      : Buffer.concat(chunks);
    const request = new Request(`${protocol}://${host}${incoming.url || "/"}`, {
      method: incoming.method,
      headers: incoming.headers as HeadersInit,
      body,
    });
    const response = await fetch(request, { ...process.env, ASSETS: assets });
    await writeWebResponse(outgoing, response);
  } catch (error) {
    outgoing.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    outgoing.end(error instanceof Error ? error.message : "Internal Server Error");
  }
});
server.listen(port, "0.0.0.0", () => console.log(`Skipo Fetch app listening on ${port}`));
"""

BUILD_SCRIPT = r'''#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const args = process.argv.slice(2);
const targetIdx = args.indexOf("--target");
const requestedTarget = targetIdx !== -1 ? args[targetIdx + 1] : "all";

function run(bin, cmdArgs) {
  const result = spawnSync(bin, cmdArgs, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
function has(name) { return existsSync(resolve(root, name)); }

let manifest = null;
const manifestPath = resolve(root, ".skipo/deployment.json");
if (existsSync(manifestPath)) {
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    console.error("[skipo] Invalid .skipo/deployment.json:", err);
    process.exit(1);
  }
}

const targets = manifest?.targets ?? {
  cloudflare: { enabled: true },
  vercel: { enabled: true },
  railway: { enabled: true },
};

const shouldBuild = (name) =>
  (requestedTarget === "all" || requestedTarget === name) && targets?.[name]?.enabled !== false;

console.log(`[skipo] Building Fetch application (target=${requestedTarget})`);

const floksCheckPath = resolve(root, "node_modules/@ultrst-armada/floks/bin/floks-check.mjs");
if (existsSync(floksCheckPath)) {
  const floksResult = spawnSync("node", [floksCheckPath, "."], { cwd: root, stdio: "inherit" });
  if (floksResult.error) throw floksResult.error;
  if (floksResult.status !== 0) process.exit(floksResult.status || 1);
}

if (has("vite.config.ts") || has("vite.config.js") || has("index.html")) {
  run("bunx", ["vite", "build", "--outDir", "dist/client"]);
}

for (const dir of [
  "dist/client",
  "dist/providers/cloudflare",
  "dist/providers/vercel",
  "dist/providers/railway",
  "api",
]) {
  mkdirSync(resolve(root, dir), { recursive: true });
}

if (shouldBuild("cloudflare")) {
  run("bunx", [
    "esbuild", "src/providers/cloudflare.ts", "--bundle", "--format=esm",
    "--platform=browser", "--target=es2022",
    "--outfile=dist/providers/cloudflare/worker.js",
  ]);
}

if (shouldBuild("vercel")) {
  run("bunx", [
    "esbuild", "src/providers/vercel.ts", "--bundle", "--format=esm",
    "--platform=node", "--target=node22", "--packages=external",
    "--outfile=api/[...path].js",
  ]);
  run("bunx", [
    "esbuild", "src/providers/vercel.ts", "--bundle", "--format=esm",
    "--platform=node", "--target=node22", "--packages=external",
    "--outfile=api/mcp.js",
  ]);
}

if (shouldBuild("railway")) {
  run("bun", [
    "build", "src/providers/railway.ts", "--target=bun",
    "--outfile=dist/providers/railway/server.js",
  ]);
}

console.log("[skipo] Provider packaging complete.");
'''


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _slug(name: str) -> str:
    cleaned = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower()).strip("-")
    return cleaned or "skipo-app"


def build_deployment_manifest(app_name: str, *, migrated_from: str | None = None) -> dict[str, Any]:
    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "application": {
            "name": app_name,
            "root": ".",
            "entrypoint": "src/app.ts",
            "protocol": "fetch",
        },
        "build": {
            "command": "bun run build",
            "clientOutDir": "dist/client",
        },
        "runtime": {
            "toolchain": "bun",
            "bunVersion": BUN_VERSION,
            "nodeCompat": ">=22",
        },
        "targets": {
            "cloudflare": {
                "enabled": True,
                "adapter": "cloudflare",
                "entry": "src/providers/cloudflare.ts",
                "output": "dist/providers/cloudflare/worker.js",
                "runtime": "workerd",
                "configPath": "wrangler.toml",
                "compatibilityDate": "2026-01-01",
                "compatibilityFlags": [],
                "assetsBinding": "ASSETS",
                "environments": {
                    "preview": {"name": f"{_slug(app_name)}-worker-preview"},
                    "production": {"name": f"{_slug(app_name)}-worker"},
                },
            },
            "vercel": {
                "enabled": True,
                "adapter": "vercel",
                "entry": "src/providers/vercel.ts",
                "output": "api/[...path].js",
                "additionalOutputs": ["api/mcp.js"],
                "runtime": "nodejs22.x",
                "configPath": "vercel.json",
                "environments": {
                    "preview": {},
                    "production": {},
                },
            },
            "railway": {
                "enabled": True,
                "adapter": "railway",
                "entry": "src/providers/railway.ts",
                "output": "dist/providers/railway/server.js",
                "runtime": "bun-container",
                "configPath": "railway.toml",
                "dockerfilePath": "Dockerfile",
                "port": 3000,
                "healthcheckPath": "/health",
                "environments": {
                    "preview": {},
                    "production": {},
                },
            },
        },
        "environments": {
            "preview": {"appUrl": "http://localhost:3000"},
            "production": {"appUrl": "http://localhost:3000"},
        },
        "env": {
            "bindings": [
                {"name": "APP_URL", "scope": "shared", "required": False, "defaultValue": "http://localhost:3000", "secret": False},
                {"name": "PORT", "scope": "railway", "required": False, "defaultValue": "3000", "secret": False},
            ],
            "secrets": [],
        },
        "verification": {
            "requiredChecks": ["typecheck", "lint", "test", "build"],
            "smokeRoutes": ["/health", "/api/health"],
        },
        "provenance": {
            "generatorVersion": GENERATOR_VERSION,
        },
    }
    if migrated_from:
        manifest["provenance"]["migratedFrom"] = migrated_from
    return manifest


def render_wrangler_toml(manifest: dict[str, Any]) -> str:
    app_slug = _slug(manifest["application"]["name"])
    cf = manifest["targets"]["cloudflare"]
    out = cf["output"]
    client_dir = manifest["build"]["clientOutDir"]
    compat_date = cf.get("compatibilityDate", "2026-01-01")
    assets_binding = cf.get("assetsBinding", "ASSETS")
    build_cmd = manifest["build"]["command"]
    preview_url = manifest.get("environments", {}).get("preview", {}).get("appUrl", "http://localhost:3000")
    prod_url = manifest.get("environments", {}).get("production", {}).get("appUrl", "http://localhost:3000")
    return f"""name = "{app_slug}-worker"
main = "{out}"
compatibility_date = "{compat_date}"

[assets]
directory = "./{client_dir}"
binding = "{assets_binding}"
run_worker_first = true
not_found_handling = "none"

[build]
command = "{build_cmd}"

[vars]
APP_URL = "{preview_url}"

[env.preview]
name = "{app_slug}-worker-preview"
[env.preview.vars]
APP_URL = "{preview_url}"

[env.production]
name = "{app_slug}-worker"
[env.production.vars]
APP_URL = "{prod_url}"
"""


def render_vercel_json(manifest: dict[str, Any]) -> str:
    return json.dumps({
        "$schema": "https://openapi.vercel.sh/vercel.json",
        "buildCommand": manifest["build"]["command"],
        "outputDirectory": manifest["build"]["clientOutDir"],
        "cleanUrls": True,
        "rewrites": [
            {"source": "/mcp", "destination": "/api/mcp"},
            {"source": "/api/(.*)", "destination": "/api/[...path]"},
        ],
    }, indent=2) + "\n"


def render_dockerfile(manifest: dict[str, Any]) -> str:
    bun_ver = manifest["runtime"].get("bunVersion", BUN_VERSION)
    rw = manifest["targets"]["railway"]
    port = rw.get("port", 3000)
    health = rw.get("healthcheckPath", "/health")
    out = rw.get("output", "dist/providers/railway/server.js")
    build_cmd = manifest["build"]["command"]
    return f"""FROM oven/bun:{bun_ver}-alpine AS base
WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile || bun install

COPY . .
RUN {build_cmd}

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT={port}
EXPOSE {port}

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \\
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || '{port}') + '{health}').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "run", "{out}"]
"""


def render_railway_toml(manifest: dict[str, Any]) -> str:
    rw = manifest["targets"]["railway"]
    health = rw.get("healthcheckPath", "/health")
    dockerfile = rw.get("dockerfilePath", "Dockerfile")
    return f"""[build]
builder = "DOCKERFILE"
dockerfilePath = "{dockerfile}"

[deploy]
healthcheckPath = "{health}"
healthcheckTimeout = 30
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 5
"""


def generate_provider_packaging(target: Path, app_name: str = "SkipoApp") -> list[Path]:
    """Create missing Fetch app/provider files and merge the canonical build contract."""
    target = target.resolve()
    created: list[Path] = []
    provenance_path = target / ".skipo" / "deployment-provenance.json"
    provenance: dict[str, Any] = {}
    if provenance_path.is_file():
        try:
            provenance = json.loads(provenance_path.read_text(encoding="utf-8"))
        except Exception:
            provenance = {}
    tracked_files: dict[str, dict[str, str]] = provenance.setdefault("files", {})

    def write_managed(relative: str, content: str, *, always_if_owned: bool = False) -> None:
        path = target / relative
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")
            created.append(path)
            tracked_files[relative] = {"owner": "skipo", "sha256": _sha256(content)}
            return
        if always_if_owned:
            existing = path.read_text(encoding="utf-8")
            prior = tracked_files.get(relative)
            if prior is None or prior.get("owner", "skipo") == "skipo":
                if existing != content:
                    path.write_text(content, encoding="utf-8", newline="\n")
                    created.append(path)
                tracked_files[relative] = {"owner": "skipo", "sha256": _sha256(content)}

    candidates = ("UniversalBackend", "AppBackend", f"{app_name[:1].upper() + app_name[1:]}Backend")
    backend_entry = next((name for name in candidates if (target / "src/backend" / f"{name}.ts").is_file()), candidates[-1])
    app_source = APP_SOURCE.replace("__SKIPO_BACKEND_ENTRY__", backend_entry)
    vercel_source = VERCEL_ADAPTER_SOURCE if (target / "src/backend/adapters/httpsAdapter.ts").is_file() else VERCEL_SOURCE

    write_managed("src/app.ts", app_source)
    write_managed("src/providers/cloudflare.ts", CLOUDFLARE_SOURCE)
    write_managed("src/providers/vercel.ts", vercel_source)
    write_managed("src/providers/railway.ts", RAILWAY_SOURCE)
    write_managed("src/providers/nodeRequestAdapter.ts", NODE_REQUEST_ADAPTER_SOURCE)
    write_managed("src/providers/node.ts", NODE_SOURCE)
    write_managed("scripts/skipo-build.mjs", BUILD_SCRIPT, always_if_owned=True)

    # Migrate legacy skipo.providers.json -> .skipo/deployment.json if needed
    legacy_providers = target / "skipo.providers.json"
    deployment_path = target / ".skipo" / "deployment.json"
    migrated_from = None
    legacy_data: dict[str, Any] = {}
    if legacy_providers.is_file() and not deployment_path.is_file():
        migrated_from = "skipo.providers.json"
        try:
            parsed = json.loads(legacy_providers.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                legacy_data = parsed
        except Exception:
            legacy_data = {}

    if deployment_path.is_file():
        manifest = json.loads(deployment_path.read_text(encoding="utf-8"))
    else:
        effective_name = str(legacy_data.get("appName") or app_name)
        manifest = build_deployment_manifest(effective_name, migrated_from=migrated_from)
        if isinstance(legacy_data.get("clientOutDir"), str) and legacy_data["clientOutDir"].strip():
            manifest["build"]["clientOutDir"] = legacy_data["clientOutDir"].strip()
        legacy_p = legacy_data.get("providers") if isinstance(legacy_data.get("providers"), dict) else {}
        for pname in ("cloudflare", "vercel", "railway"):
            if isinstance(legacy_p.get(pname), dict):
                p_cfg = legacy_p[pname]
                if isinstance(p_cfg.get("enabled"), bool):
                    manifest["targets"][pname]["enabled"] = p_cfg["enabled"]
                if pname == "cloudflare" and isinstance(p_cfg.get("compatibilityDate"), str):
                    manifest["targets"]["cloudflare"]["compatibilityDate"] = p_cfg["compatibilityDate"]
                if pname == "railway" and isinstance(p_cfg.get("port"), int):
                    manifest["targets"]["railway"]["port"] = p_cfg["port"]
        deployment_path.parent.mkdir(parents=True, exist_ok=True)
        deployment_text = json.dumps(manifest, indent=2) + "\n"
        deployment_path.write_text(deployment_text, encoding="utf-8", newline="\n")
        created.append(deployment_path)
        tracked_files[".skipo/deployment.json"] = {"owner": "skipo", "sha256": _sha256(deployment_text)}

    package_path = target / "package.json"
    if package_path.exists():
        package: dict[str, Any] = json.loads(package_path.read_text(encoding="utf-8"))
    else:
        package = {"name": _slug(app_name), "private": True, "type": "module"}
    package["packageManager"] = f"bun@{BUN_VERSION}"
    scripts = package.setdefault("scripts", {})
    scripts["build"] = "bun scripts/skipo-build.mjs"
    scripts.pop("build:fullstack", None)
    scripts.pop("build:api", None)
    scripts.setdefault("dev", "bun run server.ts")
    scripts["start"] = "bun run dist/providers/railway/server.js"
    package.setdefault("engines", {})["node"] = ">=22"
    dev = package.setdefault("devDependencies", {})
    dev.setdefault("esbuild", "^0.28.2")
    package.pop("pnpm", None)
    if "vite" not in package.get("dependencies", {}) and "vite" not in dev:
        dev["vite"] = "^6.2.3"
    package_path.write_text(json.dumps(package, indent=2) + "\n", encoding="utf-8", newline="\n")

    write_managed("wrangler.toml", render_wrangler_toml(manifest), always_if_owned=True)
    write_managed("vercel.json", render_vercel_json(manifest), always_if_owned=True)
    write_managed("Dockerfile", render_dockerfile(manifest), always_if_owned=True)
    write_managed("railway.toml", render_railway_toml(manifest), always_if_owned=True)

    provenance["schemaVersion"] = 1
    provenance["generatorVersion"] = GENERATOR_VERSION
    provenance_path.parent.mkdir(parents=True, exist_ok=True)
    provenance_path.write_text(json.dumps(provenance, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")

    # Remove obsolete split-target manifests; provider packages are now derived from one app.
    for relative in (
        "config/build/manifests/fullstack.json",
        "config/build/manifests/api.json",
        "tsconfig.api.json",
        "src/backend/adapters/universalEntry.ts",
        "src/backend/adapters/nodeBridge.ts",
        "scripts/skipo-build.cjs",
        "skipo.providers.json",
    ):
        obsolete = target / relative
        if obsolete.is_file():
            obsolete.unlink()
    return created
