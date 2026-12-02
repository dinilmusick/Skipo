"""Marker-block synchronization and legacy auth/storage retirement helpers."""
from __future__ import annotations

import json
import posixpath
import re
from pathlib import Path
from typing import Any

from skipo_parity_assets import atomic_write

LEGACY_AUTH_STORAGE_FILES: tuple[str, ...] = (
    ".skipo/accounts.json",
    "src/backend/adapters/applicationOAuthBff.ts",
    "src/backend/adapters/authFetchHandler.ts",
    "src/backend/adapters/luthFetchAuth.ts",
    "src/backend/adapters/storageFetchHandler.ts",
    "src/backend/adapters/canonicalDriveFetch_Impure.ts",
    "src/backend/adapters/canonicalWorkspaceStorageFetch_Impure.ts",
    "src/backend/adapters/canonicalB2Fetch_Impure.ts",
    "src/backend/adapters/canonicalStorageInvoke.ts",
    "src/backend/storage/googleDriveStorageRoutes.ts",
    "src/backend/storage/googleDriveWorkspaceStorage.ts",
    "src/backend/storageRoutes.ts",
    "src/backend/routes/auth.ts",
    "src/backend/routes/googleDrive.ts",
    "src/server/routes/auth.ts",
    "src/server/routes/googleDrive.ts",
    "src/server/routes/backblaze.ts",
    "src/frontend/components/AuthPage.tsx",
    "src/frontend/components/LoginPage.tsx",
    "src/frontend/auth/AuthPage.tsx",
    "src/frontend/auth/luthAuthClient.ts",
)

FORBIDDEN_UNREFERENCED_DEPS: tuple[str, ...] = (
    "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
)

UNIVERSAL_ENTRY_BLOCKS: dict[str, str] = {
    "auth-imports": (
        "import { handleSkipoApplicationOAuth } from '../auth/applicationOAuthBff.js';\n"
        "import { authenticateLuthRequest } from '../auth/luthSession.js';"
    ),
    "auth-routes": (
        "  const oauthResponse = await handleSkipoApplicationOAuth(request, env);\n"
        "  if (oauthResponse) return oauthResponse;"
    ),
    "workspace-imports": (
        "import { createSkipoGoogleDriveAuthorizationRequest } from '../auth/applicationOAuthBff.js';\n"
        "import { listWorkspaces, createWorkspace, deleteWorkspace, invokeStorage } from '../storage/canonicalCapabilityRoutes.js';\n"
        "import { decodeStorageRequest, encodeStorageResponse } from '../storage/storageHttpCodec.js';"
    ),
    "workspace-routes": (
        "  if (url.pathname === '/api/auth/storage/invoke' && request.method === 'POST') {\n"
        "    const auth = await authenticateLuthRequest(request, env);\n"
        "    if (auth.status) return Response.json({ success: false, error: auth.error }, { status: auth.status });\n"
        "    const userId = auth.request?.headers.get('x-user-id') || '';\n"
        "    const body = await request.json() as { operation?: string; input?: Record<string, unknown> };\n"
        "    if (body.operation === 'createGoogleDriveAuthorizationRequest') {\n"
        "      const returnTo = body.input?.returnTo;\n"
        "      if (typeof returnTo !== 'string') return Response.json({ success: false, error: 'Authenticated client redirect required.' }, { status: 400 });\n"
        "      const handoff = await createSkipoGoogleDriveAuthorizationRequest(request, env, returnTo);\n"
        "      return Response.json({ success: true, authorizationUrl: handoff.authorizationUrl, expiresAt: handoff.expiresAt });\n"
        "    }\n"
        "    const operation = body.operation || '';\n"
        "    return Response.json(encodeStorageResponse(operation, await invokeStorage(userId, operation, decodeStorageRequest(operation, body.input), env)));\n"
        "  }"
    ),
}


def extract_marker_blocks(source: str) -> dict[str, str]:
    blocks: dict[str, str] = {}
    for match in re.finditer(r'(?ms)^([ \t]*)// skipo:begin ([a-z][a-z0-9-]*)\n(.*?)^\1// skipo:end \2\n?', source):
        blocks[match.group(2)] = match.group(3).rstrip("\n")
    return blocks


def splice_marker_blocks(source: str, canonical_blocks: dict[str, str]) -> str:
    updated = source
    for name, body in canonical_blocks.items():
        if name not in {"auth-imports", "auth-routes", "workspace-imports", "workspace-routes", "auth-handler", "workspace-handler"}:
            continue
        pattern = re.compile(rf'(?ms)^([ \t]*)// skipo:begin {re.escape(name)}\n(.*?)^\1// skipo:end {re.escape(name)}\n?')
        updated = pattern.sub(lambda m: f"{m.group(1)}// skipo:begin {name}\n{body.rstrip()}\n{m.group(1)}// skipo:end {name}\n", updated)
    return updated


def reconcile_adapter_markers(root: Path, scaffold: Path, apply: bool) -> dict[str, str]:
    """Update // skipo:begin auth-* and workspace-* blocks in httpsAdapter.ts & universalEntry.ts."""
    writes: dict[str, str] = {}
    https_template = (scaffold / "src/backend/adapters/httpsAdapter.ts").read_text(encoding="utf-8").replace("\r\n", "\n")
    https_blocks = extract_marker_blocks(https_template)

    for rel, blocks in (
        ("src/backend/adapters/httpsAdapter.ts", https_blocks),
        ("src/backend/adapters/universalEntry.ts", UNIVERSAL_ENTRY_BLOCKS),
    ):
        target = root / rel
        if not target.is_file():
            continue
        current = target.read_text(encoding="utf-8").replace("\r\n", "\n")
        if "// skipo:begin " not in current:
            continue
        after = splice_marker_blocks(current, blocks)
        if after != current:
            writes[rel] = after
    if apply:
        for rel, content in writes.items():
            atomic_write(root / rel, content)
    return writes


_SPEC_REGEX = re.compile(r"""(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]""")


def _resolves_to_candidate(importer_rel: str, spec: str, candidate_rel: str) -> bool:
    spec_no_ext = re.sub(r"\.[cm]?[jt]sx?$", "", spec)
    cand_no_ext = re.sub(r"\.[cm]?[jt]sx?$", "", candidate_rel)
    if spec.startswith("@/"):
        return spec_no_ext[2:] == cand_no_ext or f"src/{spec_no_ext[2:]}" == cand_no_ext
    if not spec.startswith("."):
        return False
    base = Path(importer_rel).parent.as_posix()
    joined = spec_no_ext if base in {"", "."} else f"{base}/{spec_no_ext}"
    resolved = posixpath.normpath(joined)
    return resolved == cand_no_ext or f"{resolved}/index" == cand_no_ext


def _surviving_importers(root: Path, candidates: set[str], virtual_files: dict[str, str]) -> dict[str, list[str]]:
    importers: dict[str, list[str]] = {rel: [] for rel in candidates}
    roots = [root / base for base in ("src", "server", "api") if (root / base).is_dir()]
    files: list[Path] = []
    for base in roots:
        files.extend(p for p in base.rglob("*") if p.is_file() and p.suffix in {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
    if (root / "server.ts").is_file():
        files.append(root / "server.ts")
    for path in files:
        rel = path.relative_to(root).as_posix()
        if rel in candidates or ".test." in path.name or ".spec." in path.name:
            continue
        text = virtual_files.get(rel) if rel in virtual_files else path.read_text(encoding="utf-8", errors="replace")
        specs = _SPEC_REGEX.findall(text)
        for target_rel in candidates:
            if any(_resolves_to_candidate(rel, spec, target_rel) for spec in specs):
                importers[target_rel].append(rel)
    return importers


def retire_legacy_artifacts(root: Path, apply: bool, virtual_files: dict[str, str] | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Remove unreferenced legacy auth/Drive/B2 stray files & unused forbidden deps."""
    virtual_files = virtual_files or {}
    present = {rel for rel in LEGACY_AUTH_STORAGE_FILES if (root / rel).is_file()}
    importers = _surviving_importers(root, present - {".skipo/accounts.json"}, virtual_files)
    actions: list[dict[str, Any]] = []
    blocking: list[dict[str, Any]] = []

    for rel in sorted(present):
        refs = importers.get(rel, [])
        if refs:
            blocking.append({
                "code": "LEGACY_AUTH_STORAGE_STILL_REFERENCED",
                "severity": "blocking",
                "path": rel,
                "message": f"Legacy auth/storage file {rel} is still imported by {', '.join(sorted(refs))}.",
                "repair": "Replace imports with canonical Kloks/Skipo auth/storage modules so the legacy file can retire.",
            })
            continue
        actions.append({"action": "retire", "path": rel})
        if apply:
            (root / rel).unlink()

    dep_removals: list[dict[str, Any]] = []
    pkg_path = root / "package.json"
    if pkg_path.is_file():
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
        aws_imported = _has_live_import(root, present, virtual_files, "@aws-sdk/")
        changed = False
        for section in ("dependencies", "devDependencies"):
            deps = pkg.get(section)
            if not isinstance(deps, dict):
                continue
            for dep in FORBIDDEN_UNREFERENCED_DEPS:
                if dep in deps:
                    if aws_imported:
                        blocking.append({
                            "code": "FORBIDDEN_LEGACY_AWS_SDK",
                            "severity": "blocking",
                            "path": "package.json",
                            "message": f"{dep} is still imported by surviving source code.",
                            "repair": "Remove direct @aws-sdk/* imports and re-run repair to drop the dependency.",
                        })
                    else:
                        dep_removals.append({"package": dep, "from": deps.pop(dep), "to": None})
                        changed = True
        if changed and apply:
            atomic_write(pkg_path, json.dumps(pkg, indent=2) + "\n")
    return actions, blocking, dep_removals


def _has_live_import(root: Path, retired: set[str], virtual_files: dict[str, str], prefix: str) -> bool:
    pattern = re.compile(rf"""(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]{re.escape(prefix)}""")
    for base_name in ("src", "server", "api"):
        base = root / base_name
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if not path.is_file() or path.suffix not in {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}:
                continue
            rel = path.relative_to(root).as_posix()
            if rel in retired or ".test." in path.name or ".spec." in path.name:
                continue
            text = virtual_files.get(rel) if rel in virtual_files else path.read_text(encoding="utf-8", errors="replace")
            if pattern.search(text):
                return True
    return False
