"""Config, project manifest, Node Set-Cookie, wrangler, and vercel parity helpers."""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_LUTH_URL = "https://luth.blueprint-ninjastudios.workers.dev"
_IDENTITY_FIELDS = ("app_id", "oauth_clients", "deployments", "identity_schema_version")


def sha256_text(text: str | None) -> str | None:
    return hashlib.sha256(text.encode("utf-8")).hexdigest() if text is not None else None


def atomic_write(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=".skipo-parity-", dir=path.parent)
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


def ensure_config_and_tsconfig(root: Path, apply: bool) -> dict[str, str]:
    """Seed config.json preserving user luthUrls/keys, and enable resolveJsonModule."""
    writes: dict[str, str] = {}
    config_path = root / "config.json"
    if config_path.is_file():
        try:
            data = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = None
        if isinstance(data, dict):
            auth = data.get("authentication")
            auth_dict = dict(auth) if isinstance(auth, dict) else {}
            urls = auth_dict.get("luthUrls")
            has_urls = isinstance(urls, list) and any(isinstance(u, str) and u.strip() for u in urls)
            if not has_urls or not isinstance(auth, dict):
                auth_dict["luthUrls"] = [DEFAULT_LUTH_URL]
                data["authentication"] = auth_dict
                rendered = json.dumps(data, indent=2) + "\n"
                if rendered != config_path.read_text(encoding="utf-8"):
                    writes["config.json"] = rendered
    else:
        writes["config.json"] = json.dumps({"authentication": {"luthUrls": [DEFAULT_LUTH_URL]}}, indent=2) + "\n"

    tsconfig_path = root / "tsconfig.json"
    if tsconfig_path.is_file():
        raw = tsconfig_path.read_text(encoding="utf-8")
        try:
            ts_data = json.loads(raw)
        except ValueError:
            ts_data = None
        if isinstance(ts_data, dict):
            opts = dict(ts_data.get("compilerOptions") or {})
            if opts.get("resolveJsonModule") is not True:
                opts["resolveJsonModule"] = True
                ts_data["compilerOptions"] = opts
                writes["tsconfig.json"] = json.dumps(ts_data, indent=2) + "\n"
        elif '"resolveJsonModule"' not in raw:
            updated = re.sub(r'("compilerOptions"\s*:\s*\{)', r'\1\n    "resolveJsonModule": true,', raw, count=1)
            if updated != raw:
                writes["tsconfig.json"] = updated
    if apply:
        for rel, content in writes.items():
            atomic_write(root / rel, content)
    return writes


def ensure_project_manifest(root: Path, version: str, apply: bool) -> dict[str, str]:
    """Reconcile missing .skipo/project.json while preserving enrolled identity fields."""
    from skipo_capabilities import ensure_state

    manifest_path = root / ".skipo" / "project.json"
    existing: dict[str, Any] = {}
    if manifest_path.is_file():
        try:
            loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = loaded
        except (OSError, ValueError):
            existing = {}
    has_required = existing.get("framework") == "skipo" and bool(existing.get("skipo_version"))
    if has_required and (root / ".skipo" / "capabilities.json").is_file():
        return {}

    scaffold = "vite" if ((root / "vite.config.ts").is_file() and (root / "src" / "app.ts").is_file()) else existing.get("scaffold", "adopted")
    desired = {
        "framework": "skipo",
        "scaffold": scaffold,
        "skipo_version": existing.get("skipo_version") or version,
        "generated_by": existing.get("generated_by") or "skipo",
        **{k: existing[k] for k in _IDENTITY_FIELDS if k in existing},
    }
    rendered = json.dumps(desired, indent=2) + "\n"
    current = manifest_path.read_text(encoding="utf-8") if manifest_path.is_file() else None
    writes = {} if current == rendered else {".skipo/project.json": rendered}
    if apply:
        ensure_state(root)
        for rel, content in writes.items():
            atomic_write(root / rel, content)
    return writes


def _rewrite_node_cookie_header_code(rel: str, text: str, scaffold: Path) -> str:
    canonical_file = scaffold / rel
    if rel == "src/providers/nodeRequestAdapter.ts" and canonical_file.is_file():
        return canonical_file.read_text(encoding="utf-8").replace("\r\n", "\n")
    if "getSetCookie" in text:
        return text
    if rel in {"server.ts", "src/providers/node.ts"}:
        pattern = re.compile(r'(\w+)\.writeHead\((\w+)\.status,\s*Object\.fromEntries\(\2\.headers(?:\.entries\(\))?\)\);')
        if pattern.search(text):
            return pattern.sub(
                lambda m: (
                    f'const forwardedHeaders: Record<string, string | string[]> = Object.fromEntries({m.group(2)}.headers);\n'
                    f'        const setCookies = typeof {m.group(2)}.headers.getSetCookie === "function" ? {m.group(2)}.headers.getSetCookie() : [];\n'
                    f'        if (setCookies.length > 0) forwardedHeaders["set-cookie"] = setCookies;\n'
                    f'        {m.group(1)}.writeHead({m.group(2)}.status, forwardedHeaders);'
                ),
                text,
            )
    if rel == "src/backend/adapters/nodeBridge.ts":
        pattern = re.compile(
            r'(\w+)\.headers\.forEach\(\((\w+)(?:\s*:\s*string)?,\s*(\w+)(?:\s*:\s*string)?\)\s*=>\s*\{?\s*(\w+)\.setHeader\(\3,\s*\2\);?\s*\}?\);?'
        )
        match = pattern.search(text)
        if match:
            wres, val, key, nres = match.groups()
            replacement = (
                f"const setCookies = typeof {wres}.headers.getSetCookie === 'function' ? {wres}.headers.getSetCookie() : [];\n"
                f"  {wres}.headers.forEach(({val}: string, {key}: string) => {{ if ({key}.toLowerCase() !== 'set-cookie') {nres}.setHeader({key}, {val}); }});\n"
                f"  if (setCookies.length > 0) {nres}.setHeader('set-cookie', setCookies);"
            )
            return text[:match.start()] + replacement + text[match.end():]
    return text


def _repair_wrangler(text: str) -> str:
    updated = re.sub(
        r'^(\s*compatibility_date\s*=\s*")(\d{4}-\d{2}-\d{2})(")',
        lambda m: f'{m.group(1)}{"2026-01-01" if m.group(2) < "2026-01-01" else m.group(2)}{m.group(3)}',
        text,
        flags=re.MULTILINE,
    )
    updated = updated.replace('not_found_handling = "single-page-application"', 'not_found_handling = "none"')
    if re.search(r'^\s*run_worker_first\s*=\s*\[', updated, flags=re.MULTILINE):
        updated = re.sub(r'^\s*run_worker_first\s*=\s*\[[^\]]*\]', 'run_worker_first = true', updated, flags=re.MULTILINE)
    elif "[assets]" in updated and "run_worker_first" not in updated:
        updated = re.sub(r'(\[assets\]\s*\n)', r'\1run_worker_first = true\n', updated, count=1)
    return updated


def _repair_vercel(root: Path, text: str) -> str:
    if not ((root / "vite.config.ts").is_file() or (root / "vite.config.js").is_file()):
        return text
    try:
        data = json.loads(text)
    except ValueError:
        return text
    if not isinstance(data, dict):
        return text
    changed = False
    if data.get("framework") in {"nextjs", "next"}:
        data.pop("framework", None)
        changed = True
    rewrites = data.get("rewrites")
    if isinstance(rewrites, list):
        filtered = [
            item for item in rewrites
            if not (isinstance(item, dict) and item.get("destination") == "/index.html" and item.get("source") in {"/(.*)", "/:path*"})
        ]
        if len(filtered) != len(rewrites):
            data["rewrites"] = filtered
            changed = True
    fullstack = root / "config/build/manifests/fullstack.json"
    if fullstack.is_file():
        try:
            outdir = (json.loads(fullstack.read_text(encoding="utf-8")).get("client") or {}).get("outdir")
            if isinstance(outdir, str) and outdir and data.get("outputDirectory") != outdir:
                data["outputDirectory"] = outdir
                changed = True
        except ValueError:
            pass
    return (json.dumps(data, indent=2) + "\n") if changed else text


def reconcile_runtime_configs(root: Path, scaffold: Path, apply: bool) -> dict[str, str]:
    """Repair Node Set-Cookie bridges, wrangler.toml, and vercel.json drift."""
    writes: dict[str, str] = {}
    for rel in ("src/providers/nodeRequestAdapter.ts", "src/providers/node.ts", "server.ts", "src/backend/adapters/nodeBridge.ts"):
        path = root / rel
        if path.is_file():
            before = path.read_text(encoding="utf-8").replace("\r\n", "\n")
            after = _rewrite_node_cookie_header_code(rel, before, scaffold)
            if after != before:
                writes[rel] = after
    wrangler = root / "wrangler.toml"
    if wrangler.is_file():
        before = wrangler.read_text(encoding="utf-8").replace("\r\n", "\n")
        after = _repair_wrangler(before)
        if after != before:
            writes["wrangler.toml"] = after
    vercel = root / "vercel.json"
    if vercel.is_file():
        before = vercel.read_text(encoding="utf-8").replace("\r\n", "\n")
        after = _repair_vercel(root, before)
        if after != before:
            writes["vercel.json"] = after
    if apply:
        for rel, content in writes.items():
            atomic_write(root / rel, content)
    return writes
