from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "checklists"))

import lockfile_contract as lc  # noqa: E402


def test_root_and_scaffold_package_json_use_bun() -> None:
    root_pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    cli_pkg = json.loads((ROOT / "packages" / "skipo" / "package.json").read_text(encoding="utf-8"))
    scaffold_pkg = json.loads((ROOT / "scaffolds" / "vite" / "package.json").read_text(encoding="utf-8"))

    assert root_pkg["packageManager"] == "bun@1.2.15"
    assert root_pkg["version"] == cli_pkg["version"]
    assert "bun" in root_pkg["engines"]

    assert scaffold_pkg["packageManager"] == "bun@1.2.15"
    assert "pnpm" not in scaffold_pkg
    assert "bun scripts/skipo-build.mjs" in scaffold_pkg["scripts"]["build"]
    assert scaffold_pkg["scripts"]["test"] == "bun test"


def test_registry_and_lockfile_contract_use_bun() -> None:
    registry = json.loads((ROOT / "architecture" / "capabilities" / "registry.json").read_text(encoding="utf-8"))
    env = registry["applicationState"]["environment"]
    assert env["packageManager"] == "bun@1.2.15"
    assert env["lockfile"] == "bun.lock"
    assert lc.CANONICAL_PACKAGE_MANAGER == "bun@1.2.15"


def test_ci_workflow_uses_setup_bun_and_preserves_workerd() -> None:
    ci_yml = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    assert "oven-sh/setup-bun@v2" in ci_yml
    assert 'bun-version: "1.2.15"' in ci_yml

    mp_yml = (ROOT / ".github" / "workflows" / "multi-provider-certification.yml").read_text(encoding="utf-8")
    assert "dist/providers/cloudflare/worker.js" in mp_yml
    assert "docker build" in mp_yml
    assert "vercel.json" in mp_yml
