#!/usr/bin/env python3
"""Reusable package-manager and bun.lock consistency validator."""
from pathlib import Path
import json
import re
import time
from typing import Any, Dict, List

try:
    from .common import Violation, ChecklistResult, print_checklist_report, parse_standard_args, read_text_safe
except ImportError:
    from common import Violation, ChecklistResult, print_checklist_report, parse_standard_args, read_text_safe

ASPECT_ID = "aspect_21_lockfile_contract"
ASPECT_TITLE = "Package Manager & Lockfile Contract"
CANONICAL_PACKAGE_MANAGER = "bun@1.2.15"
LOCKFILES = ("bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock")


def _manifest_specs(package_json: Dict[str, Any]) -> Dict[str, str]:
    result: Dict[str, str] = {}
    for section in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
        values = package_json.get(section, {})
        if isinstance(values, dict):
            result.update({str(k): str(v) for k, v in values.items()})
    return result


def _strip_jsonc(text: str) -> str:
    """Strip JSONC comments and trailing commas without altering string literals."""
    out: List[str] = []
    i = 0
    n = len(text)
    in_string = False
    escape = False
    while i < n:
        ch = text[i]
        if in_string:
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] not in ("\r", "\n"):
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(ch)
        i += 1
    no_comments = "".join(out)
    return re.sub(r",(\s*[}\]])", r"\1", no_comments)


def _parse_bun_lock(lock_text: str) -> Dict[str, Any]:
    return json.loads(_strip_jsonc(lock_text))


def _lock_specs(lock_text: str) -> Dict[str, str]:
    data = _parse_bun_lock(lock_text)
    workspaces = data.get("workspaces")
    if not isinstance(workspaces, dict):
        return {}
    root_ws = workspaces.get("")
    if not isinstance(root_ws, dict):
        return {}
    return _manifest_specs(root_ws)


def validate_lockfile_contract(root_dir: Path) -> ChecklistResult:
    started = time.time()
    violations: List[Violation] = []
    package_file = root_dir / "package.json"
    files_scanned = 0
    if not package_file.exists():
        violations.append(Violation("missing-package-json", "error", "package.json is required.", "package.json"))
        return ChecklistResult(ASPECT_ID, ASPECT_TITLE, False, violations, 1, (time.time() - started) * 1000, 0.0)

    files_scanned += 1
    try:
        package = json.loads(read_text_safe(package_file))
    except Exception as exc:
        violations.append(Violation("invalid-package-json", "error", f"package.json is invalid: {exc}", "package.json"))
        return ChecklistResult(ASPECT_ID, ASPECT_TITLE, False, violations, files_scanned, (time.time() - started) * 1000, 0.0)

    if package.get("packageManager") != CANONICAL_PACKAGE_MANAGER:
        violations.append(Violation(
            "noncanonical-package-manager", "error",
            f"package.json must declare {CANONICAL_PACKAGE_MANAGER}; found {package.get('packageManager')!r}.",
            "package.json", "Set packageManager to the ecosystem canonical Bun version."
        ))

    present = [name for name in LOCKFILES if (root_dir / name).exists()]
    if present != ["bun.lock"]:
        violations.append(Violation(
            "invalid-lockfile-set", "error",
            "Exactly one lockfile is allowed and it must be bun.lock; found " + ", ".join(present or ["none"]) + ".",
            present[0] if present else "bun.lock",
            "Remove competing lockfiles and regenerate bun.lock with bun install."
        ))

    lock_file = root_dir / "bun.lock"
    if not lock_file.exists():
        violations.append(Violation("missing-bun-lockfile", "error", "bun.lock is required.", "bun.lock"))
    else:
        files_scanned += 1
        lock_text = read_text_safe(lock_file)
        try:
            lock_data = _parse_bun_lock(lock_text)
        except Exception as exc:
            violations.append(Violation("invalid-bun-lockfile", "error", f"bun.lock is invalid JSONC: {exc}", "bun.lock"))
            lock_data = None
        if isinstance(lock_data, dict):
            workspaces = lock_data.get("workspaces")
            root_ws = workspaces.get("") if isinstance(workspaces, dict) else None
            if not isinstance(root_ws, dict):
                violations.append(Violation("missing-root-workspace", "error", "bun.lock has no root workspace ('').", "bun.lock"))
            else:
                manifest = _manifest_specs(package)
                locked = _manifest_specs(root_ws)
                for name, expected in sorted(manifest.items()):
                    actual = locked.get(name)
                    if actual != expected:
                        violations.append(Violation(
                            "lockfile-specifier-mismatch", "error",
                            f"{name} is {expected!r} in package.json but {actual!r} in bun.lock.",
                            "package.json", "Run bun install and commit the regenerated bun.lock."
                        ))
                for name in sorted(set(locked) - set(manifest)):
                    violations.append(Violation(
                        "lockfile-orphan-specifier", "error",
                        f"{name} exists in the root workspace of bun.lock but is not declared by package.json.",
                        "bun.lock", "Regenerate bun.lock from package.json."
                    ))

    errors = [v for v in violations if v.severity == "error"]
    return ChecklistResult(
        ASPECT_ID, ASPECT_TITLE, not errors, violations, files_scanned,
        (time.time() - started) * 1000, max(0.0, 100.0 - len(errors) * 15.0)
    )


def main():
    args = parse_standard_args("Aspect 21: Package Manager & Lockfile Contract")
    result = validate_lockfile_contract(Path(args.path).resolve())
    if args.json:
        import json as json_module
        print(json_module.dumps(result.to_dict(), indent=2))
    else:
        print_checklist_report(result, verbose=args.verbose)
    raise SystemExit(0 if result.passed else 1)


if __name__ == "__main__":
    main()
