#!/usr/bin/env python3
"""Deterministic Skipo auth/login/workspace parity audit and repair."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from skipo_module_installer import (
    MODULE_DEPENDENCIES,
    canonical_layout,
    install_modules,
)
from skipo_parity_legacy import FORBIDDEN_UNREFERENCED_DEPS, LEGACY_AUTH_STORAGE_FILES

CANONICAL_SERVICE_ID = "kloks.backend.storage"
CANONICAL_INVOKE_ROUTE = "/api/auth/storage/invoke"
CANONICAL_BFF_PACKAGE = "@ultrst-armada/kloks/backend/auth"
CANONICAL_BFF_FACTORY = "createCanonicalApplicationOAuthBff"
CANONICAL_DRIVE_OPERATION = "createGoogleDriveAuthorizationRequest"
CORE_AUTH_ASSET = "src/backend/auth/applicationOAuthBff.ts"
TEXT_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
EXCLUDED_DIRS = {"node_modules", "dist", "api", ".skipo", "coverage", "build"}

DIVERGENT_DRIVE_ENDPOINTS: tuple[tuple[str, str], ...] = (
    ("/api/storage/connections/google/authorize", "query-parameter drive authorization route (GET /authorize)"),
    ("/api/v1/storage/connections/google/connect", "legacy /api/v1 drive connect route map"),
    ("/api/workspaces/storage/google/intent", "app-hosted broker intent ticket route"),
    ("/api/workspaces/storage/google/start", "app-hosted broker start route"),
)

DIVERGENT_STORAGE_DISPATCHERS: tuple[tuple[str, str], ...] = (
    ("handleCanonicalDriveRequest", "legacy storage-authority Drive dispatcher instead of canonicalCapabilityRoutes.invokeStorage"),
    ("STORAGE_AUTHORITY", "legacy external STORAGE_AUTHORITY worker binding instead of Kloks StorageServiceFacade"),
)


def _source_files(root: Path):
    for top in ("src", "server"):
        base = root / top
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file() or path.suffix not in TEXT_SUFFIXES:
                continue
            if ".test." in path.name or ".spec." in path.name:
                continue
            relative = path.relative_to(root).as_posix()
            if any(part in EXCLUDED_DIRS for part in relative.split("/")) or "src/frontend/pages/main/tabs" in relative:
                continue
            try:
                yield relative, path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue


def _has_normalized_invoke_route(text: str) -> bool:
    return (
        f"'{CANONICAL_INVOKE_ROUTE}'" in text
        or f'"{CANONICAL_INVOKE_ROUTE}"' in text
        or ("'/api/storage/invoke'" in text and "/^\\/api\\/auth" in text and "invokeStorage" in text)
    )


def _add(findings: list[dict[str, Any]], code: str, severity: str, path: str, message: str, repair: str) -> None:
    findings.append({"code": code, "severity": severity, "path": path, "message": message, "repair": repair})


def _audit_auth_files(root: Path, findings: list[dict[str, Any]]) -> None:
    bff_path = root / CORE_AUTH_ASSET
    bff_text = bff_path.read_text(encoding="utf-8") if bff_path.is_file() else ""
    if not bff_text:
        _add(findings, "CANONICAL_AUTH_BFF_MISSING", "blocking", CORE_AUTH_ASSET,
             "The canonical Kloks application OAuth BFF asset is missing.", "Run 'skipo repair login' to install the canonical asset.")
    elif CANONICAL_BFF_PACKAGE not in bff_text or CANONICAL_BFF_FACTORY not in bff_text:
        _add(findings, "CANONICAL_AUTH_BFF_NOT_DELEGATING", "blocking", CORE_AUTH_ASSET,
             "The application OAuth BFF does not delegate to the canonical Kloks BFF.", f"Import {CANONICAL_BFF_FACTORY} from {CANONICAL_BFF_PACKAGE}.")
    elif "APP_URL_REQUIRED" in bff_text or "APPLICATION_ORIGIN_MISMATCH" in bff_text:
        _add(findings, "AUTH_COUPLED_TO_APP_URL", "blocking", CORE_AUTH_ASSET,
             "applicationOAuthBff.ts still rejects requests when APP_URL differs or is absent.", "Remove APP_URL validation from auth BFF.")

    session_path = root / "src/backend/auth/luthSession.ts"
    session_text = session_path.read_text(encoding="utf-8") if session_path.is_file() else ""
    if not session_text:
        _add(findings, "CANONICAL_LUTH_SESSION_MISSING", "blocking", "src/backend/auth/luthSession.ts",
             "Canonical luthSession.ts is missing.", "Run 'skipo repair login'.")
    elif "APP_URL_REQUIRED" in session_text or "APPLICATION_ORIGIN_MISMATCH" in session_text or "/api/session" in session_text:
        _add(findings, "NONCANONICAL_LUTH_SESSION", "blocking", "src/backend/auth/luthSession.ts",
             "luthSession.ts uses APP_URL checks or legacy /api/session proxy.", "Replace with canonical luthSession.ts delegating to applicationOAuthBff.")

    routes_path = root / "src/backend/storage/canonicalCapabilityRoutes.ts"
    routes_text = routes_path.read_text(encoding="utf-8") if routes_path.is_file() else ""
    if routes_text and "env?.APP_URL" in routes_text:
        _add(findings, "STORAGE_COUPLED_TO_APP_URL", "blocking", "src/backend/storage/canonicalCapabilityRoutes.ts",
             "canonicalCapabilityRoutes.ts requires env.APP_URL for Drive authorization.", "Decouple returnTo validation from env.APP_URL.")
    if not (root / "src/backend/storage/storageHttpCodec.ts").is_file():
        _add(findings, "CANONICAL_STORAGE_CODEC_MISSING", "blocking", "src/backend/storage/storageHttpCodec.ts",
             "Canonical storageHttpCodec.ts is missing.", "Run 'skipo repair login'.")

    client_path = root / "src/libraries/client/luthAuthClient.ts"
    client_text = client_path.read_text(encoding="utf-8") if client_path.is_file() else ""
    if not client_text or "createApplicationAuthClient" not in client_text or "VITE_LUTH_URL" in client_text or "getAuthHeaders()" in client_text:
        _add(findings, "NONCANONICAL_AUTH_CLIENT", "blocking", "src/libraries/client/luthAuthClient.ts",
             "luthAuthClient.ts is missing or not using canonical createApplicationAuthClient.", "Run 'skipo repair login'.")

    if (root / "src/frontend").is_dir():
        for rel, marker in (
            ("src/frontend/components/gates/LoginGate.tsx", "LuthOidcGate"),
            ("src/frontend/components/gates/WorkspaceGate.tsx", "WorkspaceTilesMenu"),
            ("src/frontend/components/skipo/pages/auth.tsx", "LuthOidcGate"),
            ("src/frontend/components/skipo/pages/workspace.tsx", "WorkspaceGate"),
        ):
            p = root / rel
            if not p.is_file() or marker not in p.read_text(encoding="utf-8"):
                _add(findings, "NONCANONICAL_AUTH_WORKSPACE_UI", "blocking", rel,
                     f"{rel} is missing or does not render canonical {marker}.", "Run 'skipo repair login'.")
        app_tsx = root / "src/frontend/App.tsx"
        if app_tsx.is_file():
            app_text = app_tsx.read_text(encoding="utf-8")
            if "LuthAuthPage" in app_text and "LuthOidcGate" not in app_text:
                _add(findings, "LEGACY_LUTH_AUTH_PAGE_IN_APP", "blocking", "src/frontend/App.tsx",
                     "src/frontend/App.tsx renders legacy LuthAuthPage instead of LuthOidcGate.",
                     "Migrate src/frontend/App.tsx to render LuthOidcGate.")


def _audit_runtime_and_configs(root: Path, findings: list[dict[str, Any]]) -> None:
    cfg_path = root / "config.json"
    urls: Any = None
    if cfg_path.is_file():
        try:
            urls = (json.loads(cfg_path.read_text(encoding="utf-8")).get("authentication") or {}).get("luthUrls")
        except (OSError, ValueError):
            urls = None
    if not isinstance(urls, list) or not any(isinstance(u, str) and u.strip() for u in urls):
        _add(findings, "LUTH_FAILOVER_CONFIG_MISSING", "blocking", "config.json",
             "config.json must declare a non-empty authentication.luthUrls array.", "Run 'skipo repair login' to seed config.json.")

    ts_path = root / "tsconfig.json"
    if ts_path.is_file():
        ts_raw = ts_path.read_text(encoding="utf-8")
        if '"resolveJsonModule": true' not in ts_raw and '"resolveJsonModule":true' not in ts_raw:
            try:
                opts = json.loads(ts_raw).get("compilerOptions", {})
                has_json = opts.get("resolveJsonModule") is True
            except ValueError:
                has_json = False
            if not has_json:
                _add(findings, "TSCONFIG_RESOLVE_JSON_DISABLED", "blocking", "tsconfig.json",
                     "tsconfig.json must enable resolveJsonModule for static config.json bundling.", "Run 'skipo repair login'.")

    for rel in ("server.ts", "src/providers/node.ts", "src/providers/nodeRequestAdapter.ts", "src/backend/adapters/nodeBridge.ts"):
        p = root / rel
        if not p.is_file():
            continue
        text = p.read_text(encoding="utf-8")
        if ("Object.fromEntries(response.headers)" in text or re.search(r'\.headers\.forEach\([^)]+\)\s*=>[^\n;]*setHeader', text)) and "getSetCookie" not in text:
            _add(findings, "NODE_SET_COOKIE_CLOBBERING", "blocking", rel,
                 f"{rel} clobbers multi-Set-Cookie headers.", "Use headers.getSetCookie() when forwarding Web Response headers.")

    wrangler = root / "wrangler.toml"
    if wrangler.is_file():
        w = wrangler.read_text(encoding="utf-8")
        if 'not_found_handling = "single-page-application"' in w or re.search(r'^\s*run_worker_first\s*=\s*\[', w, re.M) or (
            "[assets]" in w and "run_worker_first" not in w
        ) or any(m.group(1) < "2026-01-01" for m in re.finditer(r'compatibility_date\s*=\s*"(\d{4}-\d{2}-\d{2})"', w)):
            _add(findings, "WRANGLER_CONFIG_DRIFT", "blocking", "wrangler.toml",
                 "wrangler.toml has stale compatibility_date, non-boolean run_worker_first, or single-page-application not_found_handling.",
                 "Run 'skipo repair login' to align wrangler.toml.")

    vercel = root / "vercel.json"
    if vercel.is_file() and ((root / "vite.config.ts").is_file() or (root / "vite.config.js").is_file()):
        try:
            vd = json.loads(vercel.read_text(encoding="utf-8"))
        except ValueError:
            vd = {}
        rewrites = vd.get("rewrites", []) if isinstance(vd, dict) else []
        if isinstance(vd, dict) and (
            vd.get("framework") in {"nextjs", "next"}
            or any(isinstance(r, dict) and r.get("destination") == "/index.html" and r.get("source") in {"/(.*)", "/:path*"} for r in rewrites)
        ):
            _add(findings, "VERCEL_CONFIG_DRIFT", "blocking", "vercel.json",
                 "vercel.json contains Next.js framework or catch-all /index.html SPA rewrite.", "Run 'skipo repair login' to repair vercel.json.")

    if (root / ".skipo").is_dir() and not (root / ".skipo" / "project.json").is_file():
        _add(findings, "SKIPO_MANIFEST_MISSING", "blocking", ".skipo/project.json",
             ".skipo/project.json is missing.", "Run 'skipo repair login' to reconcile .skipo/project.json.")


def audit_auth_parity(root: Path) -> dict[str, Any]:
    """Read-only parity audit of canonical auth, workspace, runtime, and packaging contracts."""
    root = Path(root).resolve()
    findings: list[dict[str, Any]] = []
    _audit_auth_files(root, findings)
    _audit_runtime_and_configs(root, findings)

    for rel in LEGACY_AUTH_STORAGE_FILES:
        if (root / rel).is_file():
            _add(findings, "LEGACY_AUTH_OR_STORAGE_FILE", "blocking", rel,
                 f"Legacy auth or storage file remains at {rel}.", "Retire in favor of canonical Kloks/Skipo auth & storage routes.")

    backend_invoke = False
    frontend_invoke = False
    for relative, text in _source_files(root):
        if relative.startswith("src/backend") or relative.startswith("server.") or relative == "server.ts":
            if _has_normalized_invoke_route(text):
                backend_invoke = True
            for pattern, label in DIVERGENT_STORAGE_DISPATCHERS:
                if pattern in text:
                    _add(findings, "DIVERGENT_STORAGE_INVOKE_DISPATCHER", "blocking", relative,
                         f"Backend storage route uses {label}.", "Delegate to canonicalCapabilityRoutes.invokeStorage and storageHttpCodec.")
        if relative.startswith("src/frontend") or relative.startswith("src/libraries"):
            if f"'{CANONICAL_INVOKE_ROUTE}'" in text or f'"{CANONICAL_INVOKE_ROUTE}"' in text:
                frontend_invoke = True
        if "@dinilmusick/gutts/auth" in text:
            _add(findings, "INTERNAL_GUTTS_AUTH_IMPORT", "blocking", relative,
                 "Imports internal @dinilmusick/gutts/auth instead of @ultrst-armada/kloks/auth.", "Use @ultrst-armada/kloks/auth or backend/auth.")
        for pattern, label in DIVERGENT_DRIVE_ENDPOINTS:
            if pattern in text:
                _add(findings, "DIVERGENT_DRIVE_AUTH_ENDPOINT", "blocking" if relative.startswith(("src/frontend/", "src/libraries/")) else "advisory",
                     relative, f"Noncanonical Google Drive authorization surface: {label}.",
                     f"Bind {CANONICAL_SERVICE_ID} to POST {CANONICAL_INVOKE_ROUTE} with {CANONICAL_DRIVE_OPERATION}.")

    if not backend_invoke:
        _add(findings, "STANDARD_INVOKE_ROUTE_MISSING", "blocking", "src/backend",
             f"No backend handler for POST {CANONICAL_INVOKE_ROUTE} was found.", f"Delegate {CANONICAL_DRIVE_OPERATION} and storage invoke through httpsAdapter.ts.")
    if not frontend_invoke:
        _add(findings, "FRONTEND_BINDING_NOT_CANONICAL", "blocking", "src/frontend",
             f"No managed frontend binding for {CANONICAL_SERVICE_ID} uses {CANONICAL_INVOKE_ROUTE}.", "Use canonical WorkspaceGate.tsx.")

    try:
        pkg = json.loads((root / "package.json").read_text(encoding="utf-8"))
        deps = pkg.get("dependencies", {}) if isinstance(pkg, dict) else {}
        all_deps = {**deps, **(pkg.get("devDependencies", {}) if isinstance(pkg, dict) else {})}
    except (OSError, ValueError):
        deps, all_deps = {}, {}
    seen_dep: set[str] = set()
    for cap, versions in MODULE_DEPENDENCIES.items():
        for dependency, version in versions.items():
            if dependency in seen_dep:
                continue
            seen_dep.add(dependency)
            if deps.get(dependency) != version:
                _add(findings, "DEPENDENCY_PARITY_DRIFT", "blocking", "package.json",
                     f"{dependency} is {deps.get(dependency) or 'missing'}; canonical {cap} pins {version}.", "Run 'skipo repair login'.")
    for bad_dep in FORBIDDEN_UNREFERENCED_DEPS:
        if bad_dep in all_deps:
            _add(findings, "FORBIDDEN_AWS_SDK_DEPENDENCY", "blocking", "package.json",
                 f"Forbidden direct storage dependency {bad_dep} present.", "Run 'skipo repair login' after removing @aws-sdk/* imports.")

    findings.sort(key=lambda item: (item["code"], item["path"]))
    return {
        "ok": not any(item["severity"] == "blocking" for item in findings),
        "operation": "auth-parity-audit",
        "canonical_layout": canonical_layout(root),
        "findings": findings,
        "blocking": sum(1 for item in findings if item["severity"] == "blocking"),
        "advisory": sum(1 for item in findings if item["severity"] == "advisory"),
    }


def repair_auth_parity(
    root: Path, apply: bool = True, app_id: str | None = None, sync_lockfile: bool = False,
) -> dict[str, Any]:
    """Repair auth, workspace, config.json, runtime bridge, and legacy stray drift idempotently."""
    root = Path(root).resolve()
    installed = install_modules(root, ["auth", "workspace"], apply=apply, app_id=app_id, reconcile_project=True)
    result: dict[str, Any] = {
        "ok": installed.get("ok", False), "operation": "repair-login", "applied": bool(apply),
        "app_id": installed.get("app_id"), "canonical_layout": canonical_layout(root),
        "shell_imported": bool(installed.get("include_shell", False)),
        "imported": [item for item in installed.get("actions", []) if item["action"] in {"create", "update"}],
        "retired": [item for item in installed.get("actions", []) if item["action"] == "retire"],
        "preserved": installed.get("preserved", []), "dependencies": installed.get("dependencies", []),
        "conflicts": installed.get("conflicts", []),
    }
    if sync_lockfile and apply and installed.get("dependencies"):
        from skipo_maintenance import _run_lockfile_sync
        result["lockfile_sync"] = _run_lockfile_sync(root, json.loads((root / "package.json").read_text(encoding="utf-8")))

    audit = audit_auth_parity(root)
    if not apply:
        planned_writes = {item["path"] for item in installed.get("actions", []) if item["action"] in {"create", "update"}}
        planned_retires = {item["path"] for item in installed.get("actions", []) if item["action"] == "retire"}
        resolved_codes = {"DEPENDENCY_PARITY_DRIFT", "FORBIDDEN_AWS_SDK_DEPENDENCY"}
        if "src/backend/adapters/httpsAdapter.ts" in planned_writes:
            resolved_codes.add("STANDARD_INVOKE_ROUTE_MISSING")
        if "src/frontend/components/gates/WorkspaceGate.tsx" in planned_writes:
            resolved_codes.add("FRONTEND_BINDING_NOT_CANONICAL")
        audit["findings"] = [
            item for item in audit["findings"]
            if item["code"] not in resolved_codes
            and item["path"] not in planned_writes
            and item["path"] not in planned_retires
        ]
        audit["blocking"] = sum(1 for item in audit["findings"] if item["severity"] == "blocking")
        audit["advisory"] = sum(1 for item in audit["findings"] if item["severity"] == "advisory")
        audit["ok"] = audit["blocking"] == 0 and not installed.get("conflicts")

    result["findings"] = installed.get("conflicts", []) + audit["findings"]
    result["blocking"] = len(installed.get("conflicts", [])) + audit["blocking"]
    result["advisory"] = audit["advisory"]
    result["ok"] = bool(installed.get("ok", False)) and audit["ok"]
    return result
