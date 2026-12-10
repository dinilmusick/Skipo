#!/usr/bin/env python3
"""Unified multi-provider deployment targets, compatibility, build, and deploy engine for Skipo."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

from generate_provider_packaging import (
    APP_SOURCE,
    BUILD_SCRIPT,
    BUN_VERSION,
    CLOUDFLARE_SOURCE,
    GENERATOR_VERSION,
    NODE_REQUEST_ADAPTER_SOURCE,
    NODE_SOURCE,
    RAILWAY_SOURCE,
    VERCEL_ADAPTER_SOURCE,
    VERCEL_SOURCE,
    build_deployment_manifest,
    generate_provider_packaging,
    render_dockerfile,
    render_railway_toml,
    render_vercel_json,
    render_wrangler_toml,
)
from skipo_process import platform_command
from skipo_runtime_budget import audit_runtime_budget

PROVIDERS = ("cloudflare", "vercel", "railway")
LEGACY_SPLIT_FILES = (
    "config/build/manifests/fullstack.json",
    "config/build/manifests/api.json",
    "tsconfig.api.json",
    "src/backend/adapters/universalEntry.ts",
    "src/backend/adapters/nodeBridge.ts",
    "scripts/skipo-build.cjs",
    "skipo.providers.json",
)

NODE_ONLY_MODULES = (
    "node:fs",
    "node:fs/promises",
    "node:http",
    "node:https",
    "node:http2",
    "node:child_process",
    "node:cluster",
    "node:dgram",
    "node:dns",
    "node:net",
    "node:os",
    "node:path",
    "node:readline",
    "node:tls",
    "node:worker_threads",
    "node:vm",
)

SECRET_KEY_PATTERNS = re.compile(
    r"(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET)",
    re.IGNORECASE,
)

REQUIRED_TARGET_RUNTIMES = {
    "cloudflare": "workerd",
    "vercel": "nodejs22.x",
    "railway": "bun-container",
}


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_text(text: str) -> str:
    return _sha256_bytes(text.encode("utf-8"))


def _read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _app_name(root: Path) -> str:
    pkg = _read_json(root / "package.json") or {}
    name = pkg.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    return root.name or "SkipoApp"


def load_manifest(root: Path) -> tuple[dict[str, Any] | None, list[str]]:
    path = root / ".skipo" / "deployment.json"
    if not path.is_file():
        return None, ["Missing authoritative .skipo/deployment.json manifest"]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return None, [f"Invalid .skipo/deployment.json: {exc}"]
    if not isinstance(data, dict):
        return None, [".skipo/deployment.json must be a JSON object"]
    return data, []


def validate_manifest(manifest: dict[str, Any]) -> list[dict[str, str]]:
    """Strict validator aligned with schemas/deployment-target.schema.json."""
    errors: list[dict[str, str]] = []

    def err(code: str, message: str, path: str = ".skipo/deployment.json") -> None:
        errors.append({"code": code, "message": message, "path": path})

    if manifest.get("schemaVersion") != 1:
        err("SKIPO_MANIFEST_SCHEMA_VERSION", "schemaVersion must be 1")

    app = manifest.get("application")
    if not isinstance(app, dict):
        err("SKIPO_MANIFEST_APP", "application object is required")
    else:
        if not isinstance(app.get("name"), str) or not app["name"].strip():
            err("SKIPO_MANIFEST_APP_NAME", "application.name must be a non-empty string")
        if not isinstance(app.get("entrypoint"), str) or not app["entrypoint"].strip():
            err("SKIPO_MANIFEST_ENTRYPOINT", "application.entrypoint must be a non-empty string")
        if app.get("protocol") != "fetch":
            err("SKIPO_MANIFEST_PROTOCOL", "application.protocol must be 'fetch'")

    build = manifest.get("build")
    if not isinstance(build, dict):
        err("SKIPO_MANIFEST_BUILD", "build object is required")
    else:
        cmd = build.get("command", "")
        if not isinstance(cmd, str) or "bun" not in cmd:
            err("SKIPO_MANIFEST_BUILD_CMD", "build.command must use Bun (e.g. 'bun run build')")
        if not isinstance(build.get("clientOutDir"), str) or not build["clientOutDir"].strip():
            err("SKIPO_MANIFEST_CLIENT_OUT", "build.clientOutDir is required")

    runtime = manifest.get("runtime")
    if not isinstance(runtime, dict):
        err("SKIPO_MANIFEST_RUNTIME", "runtime object is required")
    else:
        if runtime.get("toolchain") != "bun":
            err("SKIPO_MANIFEST_TOOLCHAIN", "runtime.toolchain must be 'bun'")
        if not isinstance(runtime.get("bunVersion"), str) or not runtime["bunVersion"].strip():
            err("SKIPO_MANIFEST_BUN_VERSION", "runtime.bunVersion is required")

    targets = manifest.get("targets")
    if not isinstance(targets, dict):
        err("SKIPO_MANIFEST_TARGETS", "targets object is required")
    else:
        for provider in PROVIDERS:
            cfg = targets.get(provider)
            if cfg is None and provider == "railway":
                continue  # Railway is optional/deferred
            if not isinstance(cfg, dict):
                err("SKIPO_MANIFEST_TARGET_MISSING", f"targets.{provider} configuration is required")
                continue
            if not isinstance(cfg.get("enabled"), bool):
                err("SKIPO_MANIFEST_TARGET_ENABLED", f"targets.{provider}.enabled must be boolean")
            if cfg.get("adapter") != provider:
                err("SKIPO_MANIFEST_TARGET_ADAPTER", f"targets.{provider}.adapter must be '{provider}'")
            if cfg.get("runtime") != REQUIRED_TARGET_RUNTIMES[provider]:
                err(
                    "SKIPO_MANIFEST_TARGET_RUNTIME",
                    f"targets.{provider}.runtime must be '{REQUIRED_TARGET_RUNTIMES[provider]}'",
                )
            for field in ("entry", "output", "configPath"):
                if not isinstance(cfg.get(field), str) or not cfg[field].strip():
                    err("SKIPO_MANIFEST_TARGET_FIELD", f"targets.{provider}.{field} is required")
            if provider == "railway":
                if not isinstance(cfg.get("dockerfilePath"), str) or not cfg["dockerfilePath"].strip():
                    err("SKIPO_MANIFEST_RAILWAY_DOCKERFILE", "targets.railway.dockerfilePath is required")
                if not isinstance(cfg.get("healthcheckPath"), str) or not cfg["healthcheckPath"].startswith("/"):
                    err("SKIPO_MANIFEST_RAILWAY_HEALTH", "targets.railway.healthcheckPath must start with '/'")

    env_cfg = manifest.get("env")
    if isinstance(env_cfg, dict):
        for binding in env_cfg.get("bindings", []) or []:
            if not isinstance(binding, dict):
                continue
            name = str(binding.get("name", ""))
            is_secret = bool(binding.get("secret", False))
            default_val = binding.get("defaultValue")
            if (is_secret or SECRET_KEY_PATTERNS.search(name)) and default_val not in (None, ""):
                err(
                    "SKIPO_SECRET_IN_MANIFEST",
                    f"Secret or sensitive binding '{name}' must never store a defaultValue in .skipo/deployment.json",
                )
        for secret in env_cfg.get("secrets", []) or []:
            if isinstance(secret, dict) and any(k in secret for k in ("value", "secretValue", "token")):
                err(
                    "SKIPO_SECRET_VALUE_COMMITTED",
                    f"Secret entry '{secret.get('name', '<unknown>')}' must not contain a secret value",
                )

    return errors


def _expected_managed_files(root: Path, manifest: dict[str, Any]) -> dict[str, tuple[str, bool]]:
    """Return {relative_path: (content, always_if_owned)} for deterministic generation/repair."""
    app_name = manifest.get("application", {}).get("name") or _app_name(root)
    candidates = ("UniversalBackend", "AppBackend", f"{app_name[:1].upper() + app_name[1:]}Backend")
    backend_entry = next((name for name in candidates if (root / "src/backend" / f"{name}.ts").is_file()), candidates[-1])
    app_source = APP_SOURCE.replace("__SKIPO_BACKEND_ENTRY__", backend_entry)
    vercel_source = VERCEL_ADAPTER_SOURCE if (root / "src/backend/adapters/httpsAdapter.ts").is_file() else VERCEL_SOURCE
    return {
        "src/app.ts": (app_source, False),
        "src/providers/cloudflare.ts": (CLOUDFLARE_SOURCE, False),
        "src/providers/vercel.ts": (vercel_source, False),
        "src/providers/railway.ts": (RAILWAY_SOURCE, False),
        "src/providers/nodeRequestAdapter.ts": (NODE_REQUEST_ADAPTER_SOURCE, False),
        "src/providers/node.ts": (NODE_SOURCE, False),
        "scripts/skipo-build.mjs": (BUILD_SCRIPT, True),
        "wrangler.toml": (render_wrangler_toml(manifest), True),
        "vercel.json": (render_vercel_json(manifest), True),
        "Dockerfile": (render_dockerfile(manifest), True),
        "railway.toml": (render_railway_toml(manifest), True),
    }


def check_runtime_compatibility(root: Path, manifest: dict[str, Any] | None) -> dict[str, Any]:
    """Classify runtime API usage across shared core vs provider adapters."""
    findings: list[dict[str, Any]] = []
    cf_enabled = bool(manifest and manifest.get("targets", {}).get("cloudflare", {}).get("enabled", True))

    shared_files: list[Path] = []
    app_file = root / "src" / "app.ts"
    if app_file.is_file():
        shared_files.append(app_file)
    backend_dir = root / "src" / "backend"
    if backend_dir.is_dir():
        for p in sorted(backend_dir.rglob("*.ts")):
            if p.is_file():
                shared_files.append(p)

    for path in shared_files:
        rel = path.relative_to(root).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        for mod in NODE_ONLY_MODULES:
            if re.search(rf"""from\s+['"]{re.escape(mod)}['"]|require\(\s*['"]{re.escape(mod)}['"]\s*\)""", text):
                findings.append({
                    "code": "SKIPO_RUNTIME_SHARED_NODE_BUILTIN",
                    "severity": "error" if cf_enabled else "warning",
                    "classification": "provider-specific",
                    "path": rel,
                    "symbol": mod,
                    "message": f"Shared core file '{rel}' imports '{mod}', which is unsupported on Cloudflare workerd.",
                })
        if re.search(r"\bBun\.(serve|file|write|spawn)\b", text):
            findings.append({
                "code": "SKIPO_RUNTIME_SHARED_BUN_API",
                "severity": "error" if cf_enabled else "warning",
                "classification": "provider-specific",
                "path": rel,
                "symbol": "Bun.*",
                "message": f"Shared core file '{rel}' uses Bun-only runtime APIs; move to src/providers/railway.ts.",
            })

    cf_bundle = root / "dist" / "providers" / "cloudflare" / "worker.js"
    if cf_bundle.is_file():
        bundle_text = cf_bundle.read_text(encoding="utf-8", errors="ignore")
        for mod in NODE_ONLY_MODULES:
            if re.search(rf"""['"]{re.escape(mod)}['"]""", bundle_text):
                findings.append({
                    "code": "SKIPO_CLOUDFLARE_BUNDLE_NODE_BUILTIN",
                    "severity": "error",
                    "classification": "unsupported",
                    "path": "dist/providers/cloudflare/worker.js",
                    "symbol": mod,
                    "message": f"Cloudflare Worker bundle references '{mod}', incompatible with workerd.",
                })

    budget_audit = audit_runtime_budget(root, manifest)
    findings.extend(budget_audit["findings"])
    errors = [f for f in findings if f["severity"] == "error"]
    return {
        "ok": len(errors) == 0,
        "sharedFilesScanned": len(shared_files),
        "cloudflareFreeCompatible": budget_audit["cloudflareFreeCompatible"],
        "runtimeBudget": budget_audit,
        "findings": findings,
    }


def check_secrets_hygiene(root: Path) -> list[dict[str, str]]:
    """Ensure generated provider configs never contain literal secret values."""
    issues: list[dict[str, str]] = []
    for rel in ("wrangler.toml", "vercel.json", "railway.toml", "Dockerfile", ".skipo/deployment.json"):
        path = root / rel
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for line_no, line in enumerate(text.splitlines(), start=1):
            if rel == ".skipo/deployment.json":
                continue
            m = re.match(r"""^\s*([A-Z0-9_]+)\s*=\s*["']([^"']+)["']""", line)
            if m and SECRET_KEY_PATTERNS.search(m.group(1)):
                issues.append({
                    "code": "SKIPO_SECRET_IN_CONFIG",
                    "path": rel,
                    "message": f"{rel}:{line_no} assigns literal value to sensitive variable {m.group(1)}",
                })
    return issues


def inspect_targets(root: Path) -> dict[str, Any]:
    root = root.resolve()
    manifest, load_errors = load_manifest(root)
    provenance = _read_json(root / ".skipo" / "deployment-provenance.json") or {}
    pkg = _read_json(root / "package.json") or {}
    legacy_present = [rel for rel in LEGACY_SPLIT_FILES if (root / rel).exists()]

    schema_errors = validate_manifest(manifest) if manifest else []
    compatibility = check_runtime_compatibility(root, manifest)
    secret_issues = check_secrets_hygiene(root)

    managed_status: list[dict[str, Any]] = []
    conflicts: list[dict[str, str]] = []
    drift: list[dict[str, str]] = []

    if manifest:
        expected = _expected_managed_files(root, manifest)
        tracked = provenance.get("files", {}) if isinstance(provenance.get("files"), dict) else {}
        for rel, (content, always_if_owned) in expected.items():
            path = root / rel
            exp_hash = _sha256_text(content)
            prior = tracked.get(rel) if isinstance(tracked.get(rel), dict) else None
            if not path.is_file():
                drift.append({"path": rel, "state": "missing"})
                managed_status.append({"path": rel, "state": "missing", "owner": (prior or {}).get("owner", "skipo")})
                continue
            actual_hash = _sha256_bytes(path.read_bytes())
            if actual_hash == exp_hash:
                managed_status.append({"path": rel, "state": "clean", "owner": (prior or {}).get("owner", "skipo")})
                continue
            if not always_if_owned:
                managed_status.append({"path": rel, "state": "customized", "owner": (prior or {}).get("owner", "user")})
                continue
            if prior is None or prior.get("owner", "skipo") == "skipo":
                drift.append({"path": rel, "state": "outdated"})
                managed_status.append({"path": rel, "state": "outdated", "owner": "skipo"})
            else:
                conflicts.append({
                    "code": "SKIPO_MANAGED_FILE_CONFLICT",
                    "path": rel,
                    "message": f"Managed file '{rel}' was modified outside Skipo; refusing silent overwrite.",
                })
                managed_status.append({"path": rel, "state": "conflict", "owner": prior.get("owner", "user")})

    target_states: dict[str, Any] = {}
    for provider in PROVIDERS:
        tcfg = (manifest or {}).get("targets", {}).get(provider, {})
        entry_rel = tcfg.get("entry") or f"src/providers/{provider}.ts"
        out_rel = tcfg.get("output") or ""
        cfg_rel = tcfg.get("configPath") or ""
        target_states[provider] = {
            "enabled": bool(tcfg.get("enabled", False)) if manifest else False,
            "runtime": tcfg.get("runtime", REQUIRED_TARGET_RUNTIMES[provider]),
            "entryExists": (root / entry_rel).is_file(),
            "outputExists": bool(out_rel and (root / out_rel).is_file()),
            "configExists": bool(cfg_rel and (root / cfg_rel).is_file()),
            "entry": entry_rel,
            "output": out_rel,
            "configPath": cfg_rel,
        }

    ok = (
        manifest is not None
        and not load_errors
        and not schema_errors
        and not legacy_present
        and not conflicts
        and not drift
        and not secret_issues
        and compatibility["ok"]
        and pkg.get("packageManager") == f"bun@{BUN_VERSION}"
        and ((root / "bun.lock").is_file() or not (root / "node_modules").exists())
    )

    return {
        "ok": ok,
        "operation": "targets.inspect",
        "project": str(root),
        "manifestPath": ".skipo/deployment.json",
        "manifestPresent": manifest is not None,
        "manifest": manifest,
        "loadErrors": load_errors,
        "schemaErrors": schema_errors,
        "legacyFilesPresent": legacy_present,
        "packageManager": pkg.get("packageManager"),
        "bunLockPresent": (root / "bun.lock").is_file(),
        "provenanceVersion": provenance.get("generatorVersion"),
        "targets": target_states,
        "managedFiles": managed_status,
        "drift": drift,
        "conflicts": conflicts,
        "compatibility": compatibility,
        "secretIssues": secret_issues,
    }


def plan_targets(root: Path) -> dict[str, Any]:
    inspected = inspect_targets(root)
    actions: list[dict[str, str]] = []
    if not inspected["manifestPresent"]:
        if (root / "skipo.providers.json").is_file():
            actions.append({"action": "migrate", "path": ".skipo/deployment.json", "reason": "Migrate skipo.providers.json to .skipo/deployment.json"})
        else:
            actions.append({"action": "create", "path": ".skipo/deployment.json", "reason": "Create canonical deployment manifest"})
    for item in inspected["drift"]:
        actions.append({"action": "generate" if item["state"] == "missing" else "update", "path": item["path"], "reason": f"Managed file is {item['state']}"})
    for rel in inspected["legacyFilesPresent"]:
        actions.append({"action": "retire", "path": rel, "reason": "Obsolete split-target file"})
    if inspected["packageManager"] != f"bun@{BUN_VERSION}":
        actions.append({"action": "update", "path": "package.json", "reason": f"Align packageManager to bun@{BUN_VERSION} and Bun build script"})
    return {
        "ok": len(inspected["conflicts"]) == 0 and len(inspected["secretIssues"]) == 0,
        "operation": "targets.plan",
        "actions": actions,
        "conflicts": inspected["conflicts"],
        "schemaErrors": inspected["schemaErrors"],
        "secretIssues": inspected["secretIssues"],
        "compatibility": inspected["compatibility"],
    }


def generate_or_repair_targets(root: Path, *, operation: str, apply: bool = True) -> dict[str, Any]:
    root = root.resolve()
    planned = plan_targets(root)
    if not apply:
        return {**planned, "operation": operation, "applied": False}
    if planned["conflicts"]:
        return {
            "ok": False,
            "operation": operation,
            "applied": False,
            "error": "Managed file ownership conflicts detected; resolve before repair.",
            "conflicts": planned["conflicts"],
        }
    created = generate_provider_packaging(root, _app_name(root))
    post = inspect_targets(root)
    return {
        "ok": not post["loadErrors"] and not post["schemaErrors"] and not post["conflicts"] and not post["secretIssues"] and post["compatibility"]["ok"],
        "operation": operation,
        "applied": True,
        "changedCount": len(created),
        "writtenFiles": [p.relative_to(root).as_posix() for p in created],
        "inspection": post,
    }


def _selected_providers(target: str) -> list[str]:
    if target == "all":
        return list(PROVIDERS)
    if target not in PROVIDERS:
        raise ValueError(f"Unsupported target '{target}'. Expected one of: cloudflare, vercel, railway, all")
    return [target]


def build_targets(root: Path, target: str = "all") -> dict[str, Any]:
    root = root.resolve()
    providers = _selected_providers(target)
    manifest, load_errors = load_manifest(root)
    if load_errors or manifest is None:
        return {"ok": False, "operation": "build", "errors": load_errors}
    cmd = ["bun", "scripts/skipo-build.mjs"]
    if target != "all":
        cmd.extend(["--target", target])
    proc = subprocess.run(platform_command(cmd), cwd=str(root), capture_output=True, text=True)
    outputs: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    for p in providers:
        tcfg = manifest["targets"][p]
        if not tcfg.get("enabled", True):
            outputs[p] = {"enabled": False, "skipped": True}
            continue
        out_rel = tcfg["output"]
        exists = (root / out_rel).is_file()
        if not exists:
            missing.append(out_rel)
        outputs[p] = {"enabled": True, "output": out_rel, "exists": exists}
    ok = proc.returncode == 0 and not missing
    return {
        "ok": ok,
        "operation": "build",
        "target": target,
        "command": " ".join(cmd),
        "exitCode": proc.returncode,
        "stdout": proc.stdout[-4000:],
        "stderr": proc.stderr[-4000:],
        "outputs": outputs,
        "missingOutputs": missing,
    }


def test_targets(root: Path, target: str = "all") -> dict[str, Any]:
    root = root.resolve()
    providers = _selected_providers(target)
    inspected = inspect_targets(root)
    results: dict[str, dict[str, Any]] = {}
    all_ok = True

    for p in providers:
        checks: list[dict[str, Any]] = []
        tstate = inspected["targets"][p]
        checks.append({"check": "entry_exists", "ok": tstate["entryExists"], "path": tstate["entry"]})
        checks.append({"check": "config_exists", "ok": tstate["configExists"], "path": tstate["configPath"]})
        checks.append({"check": "output_exists", "ok": tstate["outputExists"], "path": tstate["output"]})

        if p == "cloudflare":
            bundle = root / tstate["output"]
            no_node_builtins = True
            if bundle.is_file():
                text = bundle.read_text(encoding="utf-8", errors="ignore")
                no_node_builtins = not any(mod in text for mod in NODE_ONLY_MODULES)
            checks.append({"check": "workerd_no_node_builtins", "ok": no_node_builtins})
        elif p == "vercel":
            vjson = _read_json(root / "vercel.json") or {}
            checks.append({"check": "vercel_json_rewrites", "ok": isinstance(vjson.get("rewrites"), list) and len(vjson["rewrites"]) >= 1})
            checks.append({"check": "vercel_mcp_entry", "ok": (root / "api/mcp.js").is_file()})
        elif p == "railway":
            dockerfile = root / "Dockerfile"
            has_health = dockerfile.is_file() and "HEALTHCHECK" in dockerfile.read_text(encoding="utf-8", errors="ignore")
            checks.append({"check": "dockerfile_healthcheck", "ok": has_health})
            checks.append({"check": "railway_toml", "ok": (root / "railway.toml").is_file()})

        target_ok = all(c["ok"] for c in checks)
        if not target_ok:
            all_ok = False
        results[p] = {"ok": target_ok, "checks": checks}

    return {
        "ok": all_ok and inspected["compatibility"]["ok"] and not inspected["secretIssues"],
        "operation": "targets.test",
        "target": target,
        "results": results,
        "compatibility": inspected["compatibility"],
        "secretIssues": inspected["secretIssues"],
    }


def certify_targets(root: Path) -> dict[str, Any]:
    inspected = inspect_targets(root)
    tested = test_targets(root, "all")
    ok = bool(inspected["ok"] and tested["ok"])
    return {
        "ok": ok,
        "operation": "targets.certify",
        "inspection": inspected,
        "tests": tested,
    }


def connect_targets(root: Path, target: str = "all", env_name: str = "preview") -> dict[str, Any]:
    root = root.resolve()
    providers = _selected_providers(target)
    manifest, load_errors = load_manifest(root)
    if load_errors or manifest is None:
        return {"ok": False, "operation": "targets.connect", "errors": load_errors}

    required_env_vars = {
        "cloudflare": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
        "vercel": ["VERCEL_TOKEN"],
        "railway": ["RAILWAY_TOKEN"],
    }
    connections: dict[str, Any] = {}
    for p in providers:
        tcfg = manifest["targets"][p]
        env_status = {var: bool(os.environ.get(var)) for var in required_env_vars[p]}
        connections[p] = {
            "enabled": tcfg.get("enabled", True),
            "environment": env_name,
            "runtime": tcfg.get("runtime"),
            "configPath": tcfg.get("configPath"),
            "credentialsPresent": env_status,
            "readyForRemoteDeploy": all(env_status.values()),
        }
    return {
        "ok": True,
        "operation": "targets.connect",
        "environment": env_name,
        "connections": connections,
        "note": "Credentials are read only from environment variables at deploy time and never stored in repository files.",
    }


def deploy_targets(root: Path, *, target: str = "all", env_name: str = "preview", approve: bool = False) -> dict[str, Any]:
    root = root.resolve()
    providers = _selected_providers(target)
    manifest, load_errors = load_manifest(root)
    if load_errors or manifest is None:
        return {"ok": False, "operation": "deploy", "errors": load_errors}

    if env_name == "production" and not approve:
        return {
            "ok": False,
            "operation": "deploy",
            "status": "pending_authorization",
            "requiresApproval": True,
            "environment": env_name,
            "targets": providers,
            "message": "Production deployment requires explicit authorization (--approve) in non-interactive mode.",
        }

    built = build_targets(root, target)
    if not built["ok"]:
        return {"ok": False, "operation": "deploy", "status": "build_failed", "build": built}

    tested = test_targets(root, target)
    if not tested["ok"]:
        return {"ok": False, "operation": "deploy", "status": "verification_failed", "tests": tested}

    conn = connect_targets(root, target, env_name)["connections"]
    deployments: dict[str, Any] = {}
    all_ok = True

    for p in providers:
        if not manifest["targets"][p].get("enabled", True):
            deployments[p] = {"ok": True, "skipped": True, "reason": "disabled"}
            continue
        if not conn[p]["readyForRemoteDeploy"]:
            all_ok = False
            deployments[p] = {
                "ok": False,
                "status": "missing_credentials",
                "credentialsPresent": conn[p]["credentialsPresent"],
            }
            continue
        if p == "cloudflare":
            cmd = ["bunx", "wrangler", "deploy", "--env", env_name]
        elif p == "vercel":
            cmd = ["bunx", "vercel", "deploy", "--yes"] + (["--prod"] if env_name == "production" else [])
        else:
            cmd = ["bunx", "railway", "up", "--detach"]
        proc = subprocess.run(platform_command(cmd), cwd=str(root), capture_output=True, text=True)
        ok = proc.returncode == 0
        if not ok:
            all_ok = False
        deployments[p] = {
            "ok": ok,
            "command": " ".join(cmd),
            "exitCode": proc.returncode,
            "stdout": proc.stdout[-2000:],
            "stderr": proc.stderr[-2000:],
        }

    return {
        "ok": all_ok,
        "operation": "deploy",
        "environment": env_name,
        "deployments": deployments,
    }


def _emit(payload: dict[str, Any], *, json_output: bool) -> None:
    if json_output:
        print(json.dumps(payload, indent=2))
        return
    op = payload.get("operation", "targets")
    ok = payload.get("ok", False)
    status = payload.get("status")
    print(f"[{op}] {'OK' if ok else (status or 'FAILED')}")
    if payload.get("message"):
        print(f"  {payload['message']}")
    for err in payload.get("loadErrors", []) + payload.get("schemaErrors", []) + payload.get("conflicts", []) + payload.get("secretIssues", []):
        if isinstance(err, dict):
            print(f"  - {err.get('code', 'ERR')}: {err.get('message')}")
        else:
            print(f"  - {err}")


def handle_targets_cli(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="skipo targets", description="Manage unified multi-provider deployment targets")
    sub = parser.add_subparsers(dest="action", required=True)
    for act in ("inspect", "diagnose", "plan", "generate", "repair", "test", "certify", "connect"):
        p = sub.add_parser(act)
        p.add_argument("path", nargs="?", default=".")
        p.add_argument("--project", dest="project_dir", default=None)
        p.add_argument("--json", action="store_true")
        if act == "repair":
            p.add_argument("--plan", action="store_true")
        if act in ("test", "connect"):
            p.add_argument("--target", choices=[*PROVIDERS, "all"], default="all")
        if act == "connect":
            p.add_argument("--env", choices=["preview", "production"], default="preview")

    args = parser.parse_args(argv)
    root = Path(args.project_dir or args.path).resolve()
    json_out = bool(args.json or not sys.stdout.isatty())

    if args.action in ("inspect", "diagnose"):
        payload = inspect_targets(root)
        if args.action == "diagnose":
            payload["operation"] = "targets.diagnose"
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "plan":
        payload = plan_targets(root)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "generate":
        payload = generate_or_repair_targets(root, operation="targets.generate", apply=True)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "repair":
        payload = generate_or_repair_targets(root, operation="targets.repair", apply=not args.plan)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "test":
        payload = test_targets(root, target=args.target)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "certify":
        payload = certify_targets(root)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    if args.action == "connect":
        payload = connect_targets(root, target=args.target, env_name=args.env)
        _emit(payload, json_output=json_out)
        return 0 if payload["ok"] else 1
    return 2


def handle_build_cli(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="skipo build", description="Build unified Fetch application for deployment targets")
    parser.add_argument("path", nargs="?", default=".")
    parser.add_argument("--project", dest="project_dir", default=None)
    parser.add_argument("--target", choices=[*PROVIDERS, "all"], default="all")
    parser.add_argument("--all", action="store_true", help="Build all enabled targets")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    target = "all" if args.all else args.target
    payload = build_targets(Path(args.project_dir or args.path).resolve(), target=target)
    _emit(payload, json_output=bool(args.json or not sys.stdout.isatty()))
    return 0 if payload["ok"] else 1


def handle_deploy_cli(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="skipo deploy", description="Deploy unified Fetch application to configured targets")
    parser.add_argument("path", nargs="?", default=".")
    parser.add_argument("--project", dest="project_dir", default=None)
    parser.add_argument("--target", choices=[*PROVIDERS, "all"], default="all")
    parser.add_argument("--all", action="store_true", help="Deploy all enabled targets")
    parser.add_argument("--env", choices=["preview", "production"], default="preview")
    parser.add_argument("--approve", action="store_true", help="Authorize production deployment in non-interactive mode")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    target = "all" if args.all else args.target
    payload = deploy_targets(Path(args.project_dir or args.path).resolve(), target=target, env_name=args.env, approve=args.approve)
    _emit(payload, json_output=bool(args.json or not sys.stdout.isatty()))
    if payload.get("status") == "pending_authorization":
        return 3
    return 0 if payload["ok"] else 1
