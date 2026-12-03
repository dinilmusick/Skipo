#!/usr/bin/env python3
"""Deterministic Skipo module installer for canonical auth and workspace modules."""
from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from skipo_parity_assets import (
    ensure_config_and_tsconfig,
    ensure_project_manifest,
    reconcile_runtime_configs,
    sha256_text as _sha256,
)
from skipo_parity_legacy import reconcile_adapter_markers, retire_legacy_artifacts

ROOT = Path(__file__).resolve().parents[1]
SCAFFOLD = ROOT / "scaffolds" / "vite"
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]

VALID_MODULES = ("auth", "workspace")


def _canonical_pins() -> dict[str, str]:
    deps = json.loads((SCAFFOLD / "package.json").read_text(encoding="utf-8")).get("dependencies", {})
    return {
        "@dinilmusick/gutts": str(deps.get("@dinilmusick/gutts", "2.2.6")),
        "@ultrst-armada/floks": str(deps.get("@ultrst-armada/floks", "2.0.28")),
        "@ultrst-armada/kloks": str(deps.get("@ultrst-armada/kloks", "3.0.36")),
    }


_PINS = _canonical_pins()
MODULE_DEPENDENCIES: dict[str, dict[str, str]] = {
    "auth": {
        "@dinilmusick/gutts": _PINS["@dinilmusick/gutts"],
        "@ultrst-armada/floks": _PINS["@ultrst-armada/floks"],
        "@ultrst-armada/kloks": _PINS["@ultrst-armada/kloks"],
    },
    "workspace": {
        "@ultrst-armada/floks": _PINS["@ultrst-armada/floks"],
        "@ultrst-armada/kloks": _PINS["@ultrst-armada/kloks"],
    },
}

CORE_MODULE_FILES: dict[str, tuple[str, ...]] = {
    "auth": (
        "src/backend/auth/applicationOAuthBff.ts",
        "src/backend/auth/luthSession.ts",
        "src/libraries/client/luthAuthClient.ts",
    ),
    "workspace": (
        "src/backend/storage/canonicalCapabilityRoutes.ts",
        "src/backend/storage/storageHttpCodec.ts",
    ),
}

# Leaf Floks gate/page bridges stay canonical even in integrated v1 layouts.
FRONTEND_MODULE_FILES: dict[str, tuple[str, ...]] = {
    "auth": (
        "src/frontend/components/gates/LoginGate.tsx",
        "src/frontend/components/skipo/pages/auth.tsx",
    ),
    "workspace": (
        "src/frontend/components/gates/WorkspaceGate.tsx",
        "src/frontend/components/skipo/pages/workspace.tsx",
    ),
}

CANONICAL_SHELL_MODULE_FILES: dict[str, tuple[str, ...]] = {
    "auth": ("src/backend/adapters/httpsAdapter.ts",),
    "workspace": ("src/backend/adapters/httpsAdapter.ts", "src/frontend/pages/menus/workspaces/page.tsx"),
}

REGISTRY_CAPABILITIES: dict[str, tuple[str, ...]] = {
    "auth": ("auth",),
    "workspace": ("workspace", "storage"),
}


def _atomic_write(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=".skipo-install-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_name, 0o644)
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def _derive_app_id(pkg_name: str, explicit_app_id: str | None = None) -> str:
    if explicit_app_id and explicit_app_id.strip():
        return explicit_app_id.strip()
    cleaned = pkg_name.strip()
    if cleaned.startswith("@") and "/" in cleaned:
        cleaned = cleaned.split("/", 1)[1]
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "-", cleaned).strip("-").lower()
    return cleaned or "my-app"


def _normalize_modules(modules: list[str]) -> list[str]:
    if not modules:
        raise ValueError("Specify at least one module to install: auth, workspace, or all.")
    expanded: list[str] = []
    for item in modules:
        key = item.strip().lower()
        if key == "all":
            expanded.extend(VALID_MODULES)
        elif key in VALID_MODULES:
            expanded.append(key)
        else:
            raise ValueError(f"Unknown module '{item}'. Supported modules: {', '.join(VALID_MODULES)}, all.")
    return list(dict.fromkeys(expanded))


def canonical_layout(root: Path) -> bool:
    descriptor = root / ".skipo" / "pages.json"
    if not descriptor.is_file():
        return False
    try:
        data = json.loads(descriptor.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("layout") == "canonical"


def integrated_layout(root: Path) -> bool:
    descriptor = root / ".skipo" / "pages.json"
    if not descriptor.is_file():
        return False
    try:
        data = json.loads(descriptor.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("layout") == "integrated"


def install_modules(
    root: Path,
    modules: list[str],
    apply: bool = True,
    app_id: str | None = None,
    include_shell: bool | None = None,
    reconcile_project: bool = False,
) -> dict[str, Any]:
    """Install canonical Skipo auth and/or workspace modules into a target app."""
    root = Path(root).resolve()
    pkg_path = root / "package.json"
    if not pkg_path.is_file():
        raise ValueError(f"Target directory has no package.json: {root}")

    selected = _normalize_modules(modules)
    if include_shell is None:
        include_shell = not integrated_layout(root)
    pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    pkg_name = str(pkg.get("name") or root.name)
    resolved_app_id = _derive_app_id(pkg_name, app_id)
    is_canonical_vite = (root / "vite.config.ts").is_file() and (root / ".skipo" / "pages.json").is_file()
    has_frontend = (root / "src" / "frontend").is_dir()

    from skipo_capabilities import (
        capability_state, generated_entries, resolve_capabilities,
        write_capability_state, write_generated_entries,
    )

    desired: dict[str, str] = {}
    identity_rel = "src/backend/ecosystem/appIdentity_Pure.ts"
    if not (root / identity_rel).exists():
        desired[identity_rel] = (
            (SCAFFOLD / identity_rel).read_text(encoding="utf-8").replace("\r\n", "\n")
            .replace("'my-app'", f"'{resolved_app_id}'")
        )

    for mod in selected:
        for rel in CORE_MODULE_FILES[mod]:
            src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
            desired[rel] = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
        if has_frontend:
            for rel in FRONTEND_MODULE_FILES[mod]:
                src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
                desired[rel] = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
        if is_canonical_vite and include_shell:
            for rel in CANONICAL_SHELL_MODULE_FILES[mod]:
                src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
                desired[rel] = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
        for _, spec in resolve_capabilities(list(REGISTRY_CAPABILITIES[mod])):
            for asset in spec.get("generated", []):
                desired[asset["path"]] = (asset["content"].replace("\r\n", "\n")
                                           .replace("MyApp", pkg_name).replace("my-app", resolved_app_id))

    desired.update(ensure_config_and_tsconfig(root, apply=False))
    if not include_shell:
        desired.update(reconcile_adapter_markers(root, SCAFFOLD, apply=False))
    desired.update(reconcile_runtime_configs(root, SCAFFOLD, apply=False))
    if reconcile_project:
        desired.update(ensure_project_manifest(root, VERSION, apply=False))

    retire_actions, blocking_conflicts, dep_removals = retire_legacy_artifacts(root, apply=False, virtual_files=desired)

    deps = dict(pkg.get("dependencies", {}))
    dep_updates: list[dict[str, Any]] = []
    for mod in selected:
        for package, version in MODULE_DEPENDENCIES[mod].items():
            if deps.get(package) != version:
                dep_updates.append({"package": package, "from": deps.get(package), "to": version})
                deps[package] = version
    for removal in dep_removals:
        deps.pop(removal["package"], None)
    if dep_updates or dep_removals:
        pkg["dependencies"] = deps
        for section in ("devDependencies",):
            if isinstance(pkg.get(section), dict):
                for removal in dep_removals:
                    pkg[section].pop(removal["package"], None)
        desired["package.json"] = json.dumps(pkg, indent=2) + "\n"

    actions: list[dict[str, Any]] = []
    preserved: list[dict[str, Any]] = []
    preserved_integrated = {"src/frontend/pages/menus/workspaces/page.tsx"}
    for rel in sorted(desired):
        target_path = root / rel
        current = target_path.read_text(encoding="utf-8").replace("\r\n", "\n") if target_path.is_file() else None
        after = desired[rel]
        if current == after:
            actions.append({"action": "unchanged", "path": rel})
            continue
        if not include_shell and current is not None and rel in preserved_integrated:
            preserved.append({"path": rel, "reason": "app-customized frontend shell in an integrated layout"})
            actions.append({"action": "preserved", "path": rel, "before_sha256": _sha256(current), "after_sha256": _sha256(after)})
            continue
        actions.append({"action": "create" if current is None else "update", "path": rel,
                        "before_sha256": _sha256(current), "after_sha256": _sha256(after)})

    if apply:
        if reconcile_project:
            ensure_project_manifest(root, VERSION, apply=True)
        for item in actions:
            if item["action"] in {"create", "update"}:
                _atomic_write(root / item["path"], desired[item["path"]])
        retire_legacy_artifacts(root, apply=True, virtual_files=desired)
        if (root / ".skipo").is_dir():
            state = capability_state(root)
            gen = generated_entries(state)
            installed = dict(state.get("installed", {}))
            for mod in selected:
                for cap_name, spec in resolve_capabilities(list(REGISTRY_CAPABILITIES[mod])):
                    installed[cap_name] = {"kind": spec["kind"], "description": spec["description"], "providers": spec["providers"]}
                    for rel, content in desired.items():
                        if rel.startswith(("src/libraries/skipo/", "src/frontend/pages/auth/")):
                            gen[rel] = {"path": rel, "owner": "skipo", "capability": cap_name, "checksum": _sha256(content)}
            state["installed"] = installed
            write_generated_entries(state, gen)
            write_capability_state(root, state)
            dep_state_path = root / ".skipo" / "dependencies.json"
            dep_state = json.loads(dep_state_path.read_text(encoding="utf-8")) if dep_state_path.is_file() else {}
            if isinstance(dep_state, dict):
                for item in dep_updates:
                    dep_state[item["package"]] = item["to"]
                for removal in dep_removals:
                    dep_state.pop(removal["package"], None)
                _atomic_write(dep_state_path, json.dumps(dep_state, indent=2) + "\n")

    return {
        "ok": not blocking_conflicts, "operation": "install", "modules": selected, "app_id": resolved_app_id,
        "canonical_vite": is_canonical_vite, "include_shell": include_shell,
        "dependencies": dep_updates + dep_removals, "actions": actions + retire_actions,
        "preserved": preserved, "conflicts": blocking_conflicts, "applied": apply,
    }
