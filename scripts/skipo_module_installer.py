#!/usr/bin/env python3
"""Deterministic Skipo module installer for canonical auth and workspace modules."""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SCAFFOLD = ROOT / "scaffolds" / "vite"

VALID_MODULES = ("auth", "workspace")

MODULE_DEPENDENCIES: dict[str, dict[str, str]] = {
    "auth": {
        "@ultrst-armada/floks": "2.0.25",
        "@ultrst-armada/kloks": "3.0.34",
    },
    "workspace": {
        "@ultrst-armada/floks": "2.0.25",
        "@ultrst-armada/kloks": "3.0.34",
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

FRONTEND_MODULE_FILES: dict[str, tuple[str, ...]] = {
    "auth": (
        "src/frontend/components/skipo/pages/auth.tsx",
    ),
    "workspace": (
        "src/frontend/components/gates/WorkspaceGate.tsx",
        "src/frontend/components/skipo/pages/workspace.tsx",
    ),
}

CANONICAL_SHELL_MODULE_FILES: dict[str, tuple[str, ...]] = {
    "auth": (
        "src/backend/adapters/httpsAdapter.ts",
    ),
    "workspace": (
        "src/backend/adapters/httpsAdapter.ts",
        "src/frontend/pages/menus/workspaces/page.tsx",
    ),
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
            raise ValueError(
                f"Unknown module '{item}'. Supported modules: {', '.join(VALID_MODULES)}, all."
            )
    deduped: list[str] = []
    for mod in expanded:
        if mod not in deduped:
            deduped.append(mod)
    return deduped


def _sha256(text: str | None) -> str | None:
    return hashlib.sha256(text.encode("utf-8")).hexdigest() if text is not None else None


def canonical_layout(root: Path) -> bool:
    """True when the app already declares the canonical Skipo shell layout."""
    descriptor = root / ".skipo" / "pages.json"
    if not descriptor.is_file():
        return False
    try:
        data = json.loads(descriptor.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("layout") == "canonical"


def integrated_layout(root: Path) -> bool:
    """True for adopted consumer apps that still own customized code
    outside the main-tab boundary (pages.json layout 'integrated')."""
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
) -> dict[str, Any]:
    """Install canonical Skipo auth and/or workspace modules into a target app.

    Integrated (non-canonical) consumer apps keep their customized shell
    pages and adapters: only leaf canonical code assets are imported. Shell
    module files are written only for canonical-layout apps or when the
    caller explicitly opts in with include_shell=True."""
    root = Path(root).resolve()
    pkg_path = root / "package.json"
    if not pkg_path.is_file():
        raise ValueError(f"Target directory has no package.json: {root}")

    selected = _normalize_modules(modules)
    if include_shell is None:
        # Fresh or bare apps have nothing customized to protect; canonical
        # apps already own the standard shell. Only integrated consumer
        # apps keep their customized frontend shell assets.
        include_shell = not integrated_layout(root)
    pkg_raw = pkg_path.read_text(encoding="utf-8")
    pkg = json.loads(pkg_raw)
    pkg_name = str(pkg.get("name") or root.name)
    resolved_app_id = _derive_app_id(pkg_name, app_id)

    is_canonical_vite = (root / "vite.config.ts").is_file() and (root / ".skipo" / "pages.json").is_file()
    has_frontend = (root / "src" / "frontend").is_dir()

    from skipo_capabilities import (
        capability_state,
        generated_entries,
        resolve_capabilities,
        write_capability_state,
        write_generated_entries,
    )

    desired: dict[str, str] = {}

    # 1. Identity module: preserve if already customized, otherwise seed from scaffold.
    identity_rel = "src/backend/ecosystem/appIdentity_Pure.ts"
    identity_target = root / identity_rel
    if not identity_target.exists():
        identity_src = (SCAFFOLD / identity_rel).read_text(encoding="utf-8").replace("\r\n", "\n")
        desired[identity_rel] = identity_src.replace("'my-app'", f"'{resolved_app_id}'")

    # 2. Core backend & client modules for each selected module.
    for mod in selected:
        for rel in CORE_MODULE_FILES[mod]:
            src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
            src = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
            desired[rel] = src

        if has_frontend and include_shell:
            for rel in FRONTEND_MODULE_FILES[mod]:
                src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
                src = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
                desired[rel] = src

        if is_canonical_vite and include_shell:
            for rel in CANONICAL_SHELL_MODULE_FILES[mod]:
                src = (SCAFFOLD / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
                src = src.replace("MyApp", pkg_name).replace("my-app", resolved_app_id)
                desired[rel] = src

        # 3. Registry-generated canonical assets. The canonical auth page
        # (src/frontend/pages/auth/page.tsx) and the skipo library facades
        # are registry content, not scaffold files, and must be imported
        # from the same registry the canonical shell reconciles against.
        cap_names = list(REGISTRY_CAPABILITIES[mod])
        for _, spec in resolve_capabilities(cap_names):
            for asset in spec.get("generated", []):
                rel = asset["path"]
                desired[rel] = asset["content"].replace("\r\n", "\n")

    # 4. Dependency pinning in package.json.
    deps = dict(pkg.get("dependencies", {}))
    dep_updates: list[dict[str, Any]] = []
    for mod in selected:
        for package, version in MODULE_DEPENDENCIES[mod].items():
            if deps.get(package) != version:
                dep_updates.append({"package": package, "from": deps.get(package), "to": version})
                deps[package] = version

    if dep_updates:
        pkg["dependencies"] = deps
        desired["package.json"] = json.dumps(pkg, indent=2) + "\n"

    actions: list[dict[str, Any]] = []
    preserved: list[dict[str, Any]] = []
    for rel in sorted(desired):
        target_path = root / rel
        current = target_path.read_text(encoding="utf-8").replace("\r\n", "\n") if target_path.is_file() else None
        after = desired[rel]
        if current == after:
            actions.append({"action": "unchanged", "path": rel})
            continue
        # Integrated consumer apps own their customized frontend shell. Never
        # silently overwrite app-customized frontend pages from the repair
        # path; report them so the migration step stays explicit.
        if not include_shell and current is not None and rel.startswith("src/frontend/"):
            preserved.append({"path": rel, "reason": "app-customized frontend asset in an integrated layout"})
            actions.append({"action": "preserved", "path": rel,
                            "before_sha256": _sha256(current), "after_sha256": _sha256(after)})
            continue
        actions.append({
            "action": "create" if current is None else "update",
            "path": rel,
            "before_sha256": _sha256(current),
            "after_sha256": _sha256(after),
        })

    if apply:
        for item in actions:
            if item["action"] in {"create", "update"}:
                rel = item["path"]
                _atomic_write(root / rel, desired[rel])

        if (root / ".skipo").is_dir():
            state = capability_state(root)
            gen = generated_entries(state)
            installed = dict(state.get("installed", {}))
            for mod in selected:
                for cap_name, spec in resolve_capabilities(list(REGISTRY_CAPABILITIES[mod])):
                    installed[cap_name] = {
                        "kind": spec["kind"],
                        "description": spec["description"],
                        "providers": spec["providers"],
                    }
                    for rel, content in desired.items():
                        if rel.startswith(("src/libraries/skipo/", "src/frontend/pages/auth/")):
                            gen[rel] = {
                                "path": rel,
                                "owner": "skipo",
                                "capability": cap_name,
                                "checksum": _sha256(content),
                            }
            state["installed"] = installed
            write_generated_entries(state, gen)
            write_capability_state(root, state)

    return {
        "ok": True,
        "operation": "install",
        "modules": selected,
        "app_id": resolved_app_id,
        "canonical_vite": is_canonical_vite,
        "include_shell": include_shell,
        "dependencies": dep_updates,
        "actions": actions,
        "preserved": preserved,
        "applied": apply,
    }
