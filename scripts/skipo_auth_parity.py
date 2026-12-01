#!/usr/bin/env python3
"""Deterministic Skipo auth/login parity audit and repair.

Every Skipo application must expose the same canonical authentication,
login and Google Drive authorization surface, imported from the canonical
Kloks backend and Floks UI code assets:

- Luth OIDC BFF routes under /api/auth/oidc/* handled by the canonical
  Kloks application OAuth BFF (createCanonicalApplicationOAuthBff).
- Google Drive authorization delegated through the standard first-party
  invoke route POST /api/auth/storage/invoke with the canonical operation
  createGoogleDriveAuthorizationRequest. The Luth-hosted broker owns the
  Google-registered callback; apps never host Google OAuth endpoints.
- Storage operations in POST /api/auth/storage/invoke delegated through
  the canonical Kloks StorageServiceFacade / canonicalCapabilityRoutes
  (never through legacy STORAGE_AUTHORITY / canonicalDriveFetch_Impure).
- Frontend storage bindings address the canonical service
  kloks.backend.storage through the same invoke route.

This module audits an app against that standard and repairs it by
importing the canonical code assets. It never edits app-owned code
(src/frontend/pages/main/tabs/**) and never rewrites customized frontend
shell assets of integrated-layout apps; those are reported as explicit
migration steps instead.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from skipo_module_installer import (
    MODULE_DEPENDENCIES,
    canonical_layout,
    install_modules,
)

CANONICAL_SERVICE_ID = "kloks.backend.storage"
CANONICAL_INVOKE_ROUTE = "/api/auth/storage/invoke"
CANONICAL_BFF_PACKAGE = "@ultrst-armada/kloks/backend/auth"
CANONICAL_BFF_FACTORY = "createCanonicalApplicationOAuthBff"
CANONICAL_DRIVE_OPERATION = "createGoogleDriveAuthorizationRequest"
CANONICAL_OIDC_PREFIX = "/api/auth/oidc/"

CORE_AUTH_ASSET = "src/backend/auth/applicationOAuthBff.ts"

TEXT_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
EXCLUDED_DIRS = {"node_modules", "dist", "api", ".skipo", "coverage", "build"}

# Known noncanonical Google Drive authorization surfaces observed in
# consumer apps. Each must be retired in favor of the canonical invoke
# route; the Luth-hosted broker owns Google callback routing.
DIVERGENT_DRIVE_ENDPOINTS: tuple[tuple[str, str], ...] = (
    ("/api/storage/connections/google/authorize",
     "query-parameter drive authorization route (GET /authorize)"),
    ("/api/v1/storage/connections/google/connect",
     "legacy /api/v1 drive connect route map"),
    ("/api/workspaces/storage/google/intent",
     "app-hosted broker intent ticket route"),
    ("/api/workspaces/storage/google/start",
     "app-hosted broker start route"),
)

DIVERGENT_STORAGE_DISPATCHERS: tuple[tuple[str, str], ...] = (
    ("handleCanonicalDriveRequest",
     "legacy storage-authority Drive dispatcher instead of canonicalCapabilityRoutes.invokeStorage"),
    ("STORAGE_AUTHORITY",
     "legacy external STORAGE_AUTHORITY worker binding instead of Kloks StorageServiceFacade"),
)


def _source_files(root: Path):
    """Yield (relative_posix, text) for app source files outside app-owned
    main tabs and build output."""
    src = root / "src"
    if not src.is_dir():
        return
    for path in sorted(src.rglob("*")):
        if not path.is_file() or path.suffix not in TEXT_SUFFIXES:
            continue
        if ".test." in path.name or ".spec." in path.name:
            continue
        relative = path.relative_to(root).as_posix()
        parts = relative.split("/")
        if any(part in EXCLUDED_DIRS for part in parts):
            continue
        if "src/frontend/pages/main/tabs" in relative:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        yield relative, text


def _is_managed_frontend(relative: str) -> bool:
    """Skipo owns all frontend code outside main tabs in canonical apps."""
    return relative.startswith("src/frontend/") or relative.startswith("src/libraries/")


def audit_auth_parity(root: Path) -> dict[str, Any]:
    """Read-only parity audit of the standard auth/login/Drive surface."""
    root = Path(root).resolve()
    findings: list[dict[str, Any]] = []

    bff_rel = CORE_AUTH_ASSET
    bff_path = root / bff_rel
    bff_text = bff_path.read_text(encoding="utf-8") if bff_path.is_file() else ""
    if not bff_text:
        findings.append({
            "code": "CANONICAL_AUTH_BFF_MISSING",
            "severity": "blocking",
            "path": bff_rel,
            "message": "The canonical Kloks application OAuth BFF asset is missing.",
            "repair": "Run the auth parity repair to import the canonical asset.",
        })
    elif CANONICAL_BFF_PACKAGE not in bff_text or CANONICAL_BFF_FACTORY not in bff_text:
        findings.append({
            "code": "CANONICAL_AUTH_BFF_NOT_DELEGATING",
            "severity": "blocking",
            "path": bff_rel,
            "message": "The application OAuth BFF does not delegate to the canonical Kloks BFF.",
            "repair": f"Import {CANONICAL_BFF_FACTORY} from {CANONICAL_BFF_PACKAGE}.",
        })

    backend_invoke = False
    frontend_invoke = False
    for relative, text in _source_files(root):
        if relative.startswith("src/backend") or relative.startswith("server.") or relative == "server.ts":
            if f"'{CANONICAL_INVOKE_ROUTE}'" in text or f'"{CANONICAL_INVOKE_ROUTE}"' in text:
                backend_invoke = True
        if relative.startswith("src/frontend") or relative.startswith("src/libraries"):
            if f"'{CANONICAL_INVOKE_ROUTE}'" in text or f'"{CANONICAL_INVOKE_ROUTE}"' in text:
                frontend_invoke = True
        for pattern, label in DIVERGENT_DRIVE_ENDPOINTS:
            if pattern not in text:
                continue
            managed = _is_managed_frontend(relative)
            findings.append({
                "code": "DIVERGENT_DRIVE_AUTH_ENDPOINT",
                "severity": "blocking" if managed else "advisory",
                "path": relative,
                "message": f"Noncanonical Google Drive authorization surface: {label}.",
                "repair": f"Bind {CANONICAL_SERVICE_ID} to POST {CANONICAL_INVOKE_ROUTE} "
                          f"with operation {CANONICAL_DRIVE_OPERATION}; the Luth-hosted "
                          "broker owns the Google callback.",
            })
        if relative.startswith("src/backend/adapters/canonicalStorageInvoke"):
            for pattern, label in DIVERGENT_STORAGE_DISPATCHERS:
                if pattern in text:
                    findings.append({
                        "code": "DIVERGENT_STORAGE_INVOKE_DISPATCHER",
                        "severity": "blocking",
                        "path": relative,
                        "message": f"Storage invoke adapter uses {label}.",
                        "repair": "Delegate browser storage invoke operations to "
                                  "canonicalCapabilityRoutes.invokeStorage and storageHttpCodec.",
                    })

    if not backend_invoke:
        findings.append({
            "code": "STANDARD_INVOKE_ROUTE_MISSING",
            "severity": "blocking",
            "path": "src/backend",
            "message": f"No backend handler for POST {CANONICAL_INVOKE_ROUTE} was found.",
            "repair": "Serve the canonical storage invoke route and delegate "
                      f"{CANONICAL_DRIVE_OPERATION} to the canonical Kloks OAuth BFF.",
        })
    if not frontend_invoke:
        findings.append({
            "code": "FRONTEND_BINDING_NOT_CANONICAL",
            "severity": "blocking",
            "path": "src/frontend",
            "message": f"No managed frontend binding for {CANONICAL_SERVICE_ID} uses {CANONICAL_INVOKE_ROUTE}.",
            "repair": f"Bind {CANONICAL_SERVICE_ID} to POST {CANONICAL_INVOKE_ROUTE} "
                      "(canonical WorkspaceGate binding).",
        })

    try:
        package = json.loads((root / "package.json").read_text(encoding="utf-8"))
        dependencies = package.get("dependencies", {}) if isinstance(package, dict) else {}
    except (OSError, ValueError):
        dependencies = {}
    for cap, versions in MODULE_DEPENDENCIES.items():
        for dependency, version in versions.items():
            current = dependencies.get(dependency)
            if current != version:
                findings.append({
                    "code": "DEPENDENCY_PARITY_DRIFT",
                    "severity": "blocking",
                    "path": "package.json",
                    "message": f"{dependency} is {current or 'missing'}; the canonical "
                               f"{cap} module pins {version}.",
                    "repair": "Run the auth parity repair to import the canonical dependency pins.",
                })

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
    root: Path,
    apply: bool = True,
    app_id: str | None = None,
) -> dict[str, Any]:
    """Repair auth/login parity by importing the canonical code assets.

    Canonical-layout apps additionally receive the shell module files and
    the canonical shell reconciliation of their page stack. Integrated
    apps keep customized frontend shell assets; those are reported for the
    documented migration step instead of being rewritten.
    """
    root = Path(root).resolve()
    installed = install_modules(root, ["auth", "workspace"], apply=apply, app_id=app_id)
    result: dict[str, Any] = {
        "ok": installed.get("ok", False),
        "operation": "repair-login",
        "applied": bool(apply),
        "app_id": installed.get("app_id"),
        "canonical_layout": canonical_layout(root),
        "shell_imported": bool(installed.get("include_shell", False)),
        "imported": [item for item in installed.get("actions", [])
                     if item["action"] in {"create", "update"}],
        "preserved": installed.get("preserved", []),
        "dependencies": installed.get("dependencies", []),
    }
    audit = audit_auth_parity(root)
    if not apply:
        audit["findings"] = [
            item for item in audit["findings"]
            if item["code"] != "DEPENDENCY_PARITY_DRIFT"
        ] + [
            {
                "code": "DEPENDENCY_PARITY_DRIFT",
                "severity": "blocking",
                "path": "package.json",
                "message": f"{item['package']} is {item['from'] or 'missing'}; "
                           f"the canonical module pins {item['to']}.",
                "repair": "Apply the repair to import the canonical dependency pins.",
            }
            for item in installed.get("dependencies", [])
        ]
    result["findings"] = audit["findings"]
    result["blocking"] = audit["blocking"]
    result["advisory"] = audit["advisory"]
    result["ok"] = bool(installed.get("ok", False)) and audit["ok"]

    next_steps: list[str] = []
    if not installed.get("include_shell", False):
        next_steps.append(
            "Integrated layout: migrate customized frontend code into "
            "src/frontend/pages/main/tabs, then run 'skipo repair auth' to "
            "reconcile the full canonical shell."
        )
    if audit["advisory"]:
        next_steps.append(
            "App-owned adapters still expose noncanonical Drive authorization "
            "endpoints; repoint them to POST /api/auth/storage/invoke."
        )
    if next_steps:
        result["next_steps"] = next_steps
    return result
