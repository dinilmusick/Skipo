#!/usr/bin/env bun
/** Deterministic provider build from .skipo/deployment.json (or legacy config/build/manifests). */
import { spawnSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve, relative, dirname, sep } from "node:path";

const root = process.cwd();
const options = process.argv.slice(2);
const targetAt = options.indexOf("--target");
if (options.length && (targetAt !== 0 || options.length !== 2)) {
  throw new Error("Usage: skipo-build.mjs [--target all|fullstack|api|cloudflare|vercel|railway]");
}
const target = targetAt === -1 ? "all" : options[1];
const runner = process.versions?.bun ? "bunx" : "npx";

const within = (name) => {
  if (typeof name !== "string" || !name || name.includes("\0")) throw new Error("Invalid build path");
  const abs = resolve(root, name);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error("Build path escapes project: " + name);
  return abs;
};

function run(bin, args) {
  const result = spawnSync(bin, args, {
    cwd: root, stdio: "inherit", shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

const floksCheckPath = resolve(root, "node_modules/@ultrst-armada/floks/bin/floks-check.mjs");
if (existsSync(floksCheckPath)) {
  const floksResult = spawnSync("node", [floksCheckPath, "."], { cwd: root, stdio: "inherit" });
  if (floksResult.error) throw floksResult.error;
  if (floksResult.status !== 0) process.exit(floksResult.status || 1);
}

const legacyPath = resolve(root, "config/build/manifests", `${target === "all" ? "fullstack" : target}.json`);
if (existsSync(legacyPath) && (target === "fullstack" || target === "api")) {
  const manifest = JSON.parse(readFileSync(legacyPath, "utf8"));
  if (manifest.schemaVersion !== 1 || manifest.target !== target ||
      !Array.isArray(manifest.providers) || !manifest.providers.length) {
    throw new Error("Invalid or mismatched Skipo build manifest");
  }
  console.log("[skipo] Building " + target + " provider targets from pinned manifest");
  if (manifest.client) {
    if (!existsSync(within(manifest.client.entrypoint))) throw new Error("Browser entrypoint missing");
    const outdir = within(manifest.client.outdir);
    run(runner, ["vite", "build", "--outDir", relative(root, outdir)]);
  }
  for (const provider of manifest.providers) {
    const entry = within(provider.entrypoint);
    const outfile = within(provider.outfile);
    if (!existsSync(entry)) throw new Error("Provider source missing: " + provider.entrypoint);
    mkdirSync(dirname(outfile), { recursive: true });
    const args = ["esbuild", provider.entrypoint, "--bundle", "--format=esm",
      "--platform=" + provider.platform, "--target=" + provider.target,
      "--outfile=" + provider.outfile];
    if (provider.packages === "external") args.push("--packages=external");
    if (provider.minify === true) args.push("--minify-whitespace", "--minify-syntax");
    run(runner, args);
  }
  console.log("[skipo] Completed " + target + " provider packaging");
  process.exit(0);
}

const deploymentPath = resolve(root, ".skipo/deployment.json");
if (!existsSync(deploymentPath)) {
  throw new Error("Missing .skipo/deployment.json deployment manifest");
}
const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));
const targets = deployment.targets || {};

console.log(`[skipo] Building Fetch application (target=${target})`);
if (target !== "api" && existsSync(within("src/frontend/main.tsx"))) {
  const clientOut = within("dist/client");
  run(runner, ["vite", "build", "--outDir", relative(root, clientOut)]);
}

const selectedProviders = target === "all" || target === "fullstack" || target === "api"
  ? ["cloudflare", "vercel", "railway"].filter((name) => targets[name]?.enabled !== false)
  : [target];

for (const name of selectedProviders) {
  const cfg = targets[name];
  if (!cfg || cfg.enabled === false) continue;
  if (name === "cloudflare") {
    const entry = cfg.entrypoint || "src/providers/cloudflare.ts";
    const outfile = cfg.outfile || "dist/providers/cloudflare/worker.js";
    if (!existsSync(within(entry))) throw new Error("Provider source missing: " + entry);
    mkdirSync(dirname(within(outfile)), { recursive: true });
    run(runner, [
      "esbuild", entry, "--bundle", "--format=esm",
      "--platform=browser", "--target=es2022",
      "--outfile=" + outfile, "--minify-whitespace", "--minify-syntax",
    ]);
  } else if (name === "vercel") {
    const entry = cfg.entrypoint || "src/providers/vercel.ts";
    if (!existsSync(within(entry))) throw new Error("Provider source missing: " + entry);
    for (const outfile of ["api/[...path].js", "api/mcp.js"]) {
      mkdirSync(dirname(within(outfile)), { recursive: true });
      run(runner, [
        "esbuild", entry, "--bundle", "--format=esm",
        "--platform=node", "--target=node22", "--packages=external",
        "--outfile=" + outfile, "--minify-whitespace", "--minify-syntax",
      ]);
    }
  } else if (name === "railway") {
    const entry = cfg.entrypoint || "src/providers/railway.ts";
    const outfile = cfg.outfile || "dist/providers/railway/server.js";
    if (!existsSync(within(entry))) throw new Error("Provider source missing: " + entry);
    mkdirSync(dirname(within(outfile)), { recursive: true });
    run(runner, [
      "esbuild", entry, "--bundle", "--format=esm",
      "--platform=node", "--target=node22", "--packages=external",
      "--outfile=" + outfile,
    ]);
  }
}
console.log(`[skipo] Completed ${target} provider packaging`);
