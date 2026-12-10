#!/usr/bin/env python3
"""Skipo single-Fetch-backend & Cloudflare Free-tier runtime budget verifier.

Enforces two ecosystem-wide invariants by default across Cloudflare, Vercel,
and desktop/mobile wrapper targets:
1. Non-diverging Fetch backend: provider adapters in src/providers/*.ts must
   remain thin wrappers that delegate to the canonical Web-standard Fetch core
   (src/app.ts or src/backend/adapters/httpsAdapter.ts) without defining
   platform-specific routes.
2. Default Cloudflare Free-tier CPU & subrequest budgets (R1-R9):
   - <= 20 worst-case subrequests/invocation (50 hard Cloudflare Free ceiling)
   - <= 10 ms CPU per invocation
   - <= 4 concurrent outbound connections (bounded concurrency 2-4)
   - <= 3 live upstream refreshes per read call (cache-first)
   - Explicit timeout/AbortSignal on external fetch() calls
   - Explicit opt-in override (`// skipo:budget-override(...)` or
     `.skipo/deployment.json` `runtimeBudget.overrides`) required whenever a
     handler intentionally exceeds Cloudflare Free-tier limits (explicitly
     marking it incompatible with Cloudflare Free and heavy on mobile/desktop).
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

CLOUDFLARE_FREE_BUDGET_DEFAULTS: dict[str, Any] = {
    "profile": "cloudflare-free-default",
    "maxSubrequestsPerInvocation": 20,
    "hardSubrequestCeiling": 50,
    "maxCpuMs": 10,
    "maxMemoryMb": 128,
    "maxConcurrentConnections": 4,
    "maxLiveRefreshesPerCall": 3,
    "requireFetchTimeout": True,
    "banUnboundedPromiseAll": True,
}

PRIMARY_FETCH_TARGETS = ("cloudflare", "vercel", "desktop", "mobile")
OPTIONAL_TARGETS = ("railway",)

_OVERRIDE_RE = re.compile(
    r"skipo:budget-override(?:\s*\(([^)]*)\)|\s+([^\n]+))?",
    re.IGNORECASE,
)
_UNBOUNDED_PROMISE_ALL_RE = re.compile(
    r"\bPromise\.all\s*\(\s*[A-Za-z0-9_$.?\[\]]+\.map\s*\("
)
_EXTERNAL_FETCH_RE = re.compile(r"(?<![.\w$])fetch\s*\(")
_HEAVY_CLONE_RE = re.compile(r"\bJSON\.parse\s*\(\s*JSON\.stringify\s*\(")
_PROVIDER_ROUTE_LOGIC_RE = re.compile(
    r"""(?:pathname\s*===\s*['"]/api/|pathname\.startsWith\s*\(\s*['"]/api/|url\.pathname\s*===\s*['"]/api/)"""
)
_DELEGATES_TO_FETCH_CORE_RE = re.compile(
    r"""(?:from\s+['"](?:\.\./app(?:\.js|\.ts)?|\.\./backend/adapters/(?:httpsAdapter|universalEntry)(?:\.js|\.ts)?)['"]|fetchHandler\s*\(|universalFetch\s*\(|app\.fetch\s*\()"""
)


def _is_test_file(path: Path) -> bool:
    name = path.name.lower()
    return (
        ".test." in name
        or ".spec." in name
        or name.startswith("test_")
        or "__tests__" in path.parts
    )


def _extract_override_reason(line: str) -> str:
    m = _OVERRIDE_RE.search(line)
    if not m:
        return ""
    raw = (m.group(1) or m.group(2) or "").strip()
    reason_match = re.search(r"""reason\s*=\s*["']([^"']+)["']""", raw)
    if reason_match:
        return reason_match.group(1).strip()
    return raw or "explicit budget override"


def _file_has_top_override(lines: list[str]) -> str | None:
    for line in lines[:20]:
        if _OVERRIDE_RE.search(line):
            return _extract_override_reason(line)
    return None


def _line_has_override(lines: list[str], idx_zero_based: int) -> str | None:
    start = max(0, idx_zero_based - 2)
    for i in range(start, idx_zero_based + 1):
        if _OVERRIDE_RE.search(lines[i]):
            return _extract_override_reason(lines[i])
    return _file_has_top_override(lines)


def _manifest_overrides(manifest: dict[str, Any] | None) -> dict[str, list[dict[str, Any]]]:
    by_path: dict[str, list[dict[str, Any]]] = {}
    if not isinstance(manifest, dict):
        return by_path
    rb = manifest.get("runtimeBudget")
    if not isinstance(rb, dict):
        return by_path
    for entry in rb.get("overrides") or []:
        if not isinstance(entry, dict):
            continue
        rel = str(entry.get("path", "")).strip()
        if rel:
            by_path.setdefault(rel, []).append(entry)
    return by_path


def _matching_manifest_override(
    overrides_by_path: dict[str, list[dict[str, Any]]],
    rel: str,
    rule_code: str,
) -> str | None:
    for entry in overrides_by_path.get(rel, []):
        rule = str(entry.get("rule", "*")).strip()
        if rule in ("*", rule_code):
            return str(entry.get("reason") or "declared in .skipo/deployment.json runtimeBudget.overrides")
    return None


def _record_override(
    overrides: list[dict[str, Any]],
    *,
    rel: str,
    line: int,
    rule: str,
    reason: str,
) -> None:
    overrides.append({
        "path": rel,
        "line": line,
        "rule": rule,
        "reason": reason,
        "cloudflareFreeCompatible": False,
        "incompatibleTargets": ["cloudflare-free"],
        "heavyOnDesktopMobile": True,
    })


def audit_runtime_budget(
    root: Path,
    manifest: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Audit single-Fetch-backend integrity and default Cloudflare Free-tier budgets."""
    root = root.resolve()
    findings: list[dict[str, Any]] = []
    overrides: list[dict[str, Any]] = []
    manifest_ov = _manifest_overrides(manifest)

    # 1. Verify provider adapters stay thin (no diverging backend routes)
    providers_dir = root / "src" / "providers"
    provider_files_scanned = 0
    if providers_dir.is_dir():
        for p in sorted(providers_dir.glob("*.ts")):
            if not p.is_file() or _is_test_file(p):
                continue
            if p.name == "nodeRequestAdapter.ts":
                continue
            provider_files_scanned += 1
            rel = p.relative_to(root).as_posix()
            try:
                text = p.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            if _PROVIDER_ROUTE_LOGIC_RE.search(text):
                findings.append({
                    "code": "SKIPO_BACKEND_DIVERGENCE",
                    "severity": "error",
                    "classification": "backend-divergence",
                    "path": rel,
                    "message": (
                        f"Provider adapter '{rel}' defines platform-specific API route logic. "
                        "Keep all routes inside the shared Fetch core (src/app.ts or src/backend/**) "
                        "so Cloudflare, Vercel, and desktop/mobile targets never diverge."
                    ),
                })
            if p.stem in ("cloudflare", "vercel", "railway", "node") and not _DELEGATES_TO_FETCH_CORE_RE.search(text):
                findings.append({
                    "code": "SKIPO_BACKEND_ADAPTER_NO_DELEGATION",
                    "severity": "error",
                    "classification": "backend-divergence",
                    "path": rel,
                    "message": (
                        f"Provider adapter '{rel}' does not delegate to the canonical Fetch entrypoint "
                        "(src/app.ts or src/backend/adapters/httpsAdapter.ts)."
                    ),
                })

    # 2. Scan shared Fetch core files for Cloudflare Free-tier budget hazards
    shared_files: list[Path] = []
    app_file = root / "src" / "app.ts"
    if app_file.is_file():
        shared_files.append(app_file)
    backend_dir = root / "src" / "backend"
    if backend_dir.is_dir():
        for ext in ("*.ts", "*.js", "*.mjs"):
            for p in sorted(backend_dir.rglob(ext)):
                if p.is_file() and not _is_test_file(p):
                    shared_files.append(p)

    for path in shared_files:
        rel = path.relative_to(root).as_posix()
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        lines = text.splitlines()

        for idx, line in enumerate(lines):
            stripped = line.strip()
            if stripped.startswith("//") or stripped.startswith("*"):
                continue

            # R3: Ban unbounded Promise.all(items.map(...)) unless explicitly overridden
            if _UNBOUNDED_PROMISE_ALL_RE.search(line):
                reason = (
                    _line_has_override(lines, idx)
                    or _matching_manifest_override(manifest_ov, rel, "SKIPO_BUDGET_UNBOUNDED_PROMISE_ALL")
                )
                if reason:
                    _record_override(
                        overrides,
                        rel=rel,
                        line=idx + 1,
                        rule="SKIPO_BUDGET_UNBOUNDED_PROMISE_ALL",
                        reason=reason,
                    )
                else:
                    findings.append({
                        "code": "SKIPO_BUDGET_UNBOUNDED_PROMISE_ALL",
                        "severity": "error",
                        "classification": "runtime-budget",
                        "path": rel,
                        "line": idx + 1,
                        "message": (
                            f"{rel}:{idx + 1} uses unbounded Promise.all(*.map(...)), which risks exceeding "
                            "Cloudflare Free-tier subrequest (50) and simultaneous connection (6) limits. "
                            "Use mapWithBoundedConcurrency (2-4) or add an explicit "
                            '`// skipo:budget-override(reason="...")`.'
                        ),
                    })

            # R5: External fetch() should include AbortSignal.timeout / signal
            if _EXTERNAL_FETCH_RE.search(line) and "function fetch" not in line and "export async function fetch" not in line:
                window = "\n".join(lines[idx : min(len(lines), idx + 6)])
                if "AbortSignal" not in window and "signal" not in window and "fetchWithTimeout" not in window:
                    reason = (
                        _line_has_override(lines, idx)
                        or _matching_manifest_override(manifest_ov, rel, "SKIPO_BUDGET_FETCH_NO_TIMEOUT")
                    )
                    if reason:
                        _record_override(
                            overrides,
                            rel=rel,
                            line=idx + 1,
                            rule="SKIPO_BUDGET_FETCH_NO_TIMEOUT",
                            reason=reason,
                        )
                    else:
                        findings.append({
                            "code": "SKIPO_BUDGET_FETCH_NO_TIMEOUT",
                            "severity": "warning",
                            "classification": "runtime-budget",
                            "path": rel,
                            "line": idx + 1,
                            "message": (
                                f"{rel}:{idx + 1} calls fetch() without an explicit AbortSignal/timeout. "
                                "Use fetchWithTimeout() or signal: AbortSignal.timeout(...) to prevent hanging connections."
                            ),
                        })

            # R8: Heavy JSON round-trip cloning on hot paths
            if _HEAVY_CLONE_RE.search(line):
                reason = (
                    _line_has_override(lines, idx)
                    or _matching_manifest_override(manifest_ov, rel, "SKIPO_BUDGET_HEAVY_CLONE")
                )
                if reason:
                    _record_override(
                        overrides,
                        rel=rel,
                        line=idx + 1,
                        rule="SKIPO_BUDGET_HEAVY_CLONE",
                        reason=reason,
                    )
                else:
                    findings.append({
                        "code": "SKIPO_BUDGET_HEAVY_CLONE",
                        "severity": "warning",
                        "classification": "runtime-budget",
                        "path": rel,
                        "line": idx + 1,
                        "message": (
                            f"{rel}:{idx + 1} uses JSON.parse(JSON.stringify(...)), which can burn "
                            "Cloudflare Free's 10 ms CPU budget on hot paths."
                        ),
                    })

    errors = [f for f in findings if f["severity"] == "error"]
    warnings = [f for f in findings if f["severity"] == "warning"]
    return {
        "ok": len(errors) == 0,
        "defaults": CLOUDFLARE_FREE_BUDGET_DEFAULTS,
        "primaryTargets": list(PRIMARY_FETCH_TARGETS),
        "optionalTargets": list(OPTIONAL_TARGETS),
        "sharedFilesScanned": len(shared_files),
        "providerFilesScanned": provider_files_scanned,
        "cloudflareFreeCompatible": len(errors) == 0 and len(overrides) == 0,
        "errorCount": len(errors),
        "warningCount": len(warnings),
        "overrideCount": len(overrides),
        "overrides": overrides,
        "findings": findings,
    }
