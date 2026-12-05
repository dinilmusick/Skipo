from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts" / "skipo_cli.py"


def _run_cli(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def test_install_auth_and_workspace_plan_and_apply(tmp_path: Path) -> None:
    app_dir = tmp_path / "sample-app"
    (app_dir / "src" / "frontend").mkdir(parents=True)
    (app_dir / "package.json").write_text(
        json.dumps(
            {
                "name": "@ultrst-armada/sample-app",
                "dependencies": {
                    "@ultrst-armada/floks": "2.0.17",
                    "@ultrst-armada/kloks": "3.0.16",
                },
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    planned = _run_cli(["install", "auth", "workspace", str(app_dir), "--plan"])
    assert planned.returncode == 0, planned.stderr
    plan_data = json.loads(planned.stdout)
    assert plan_data["ok"] is True
    assert plan_data["applied"] is False
    assert plan_data["app_id"] == "sample-app"
    assert not (app_dir / "src/backend/auth/applicationOAuthBff.ts").exists()

    applied = _run_cli(["install", "all", str(app_dir)])
    assert applied.returncode == 0, applied.stderr
    apply_data = json.loads(applied.stdout)
    assert apply_data["ok"] is True
    assert apply_data["applied"] is True
    assert apply_data["modules"] == ["auth", "workspace"]

    root_pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    pkg = json.loads((app_dir / "package.json").read_text(encoding="utf-8"))
    assert pkg["dependencies"]["@ultrst-armada/floks"] == root_pkg["dependencies"]["@ultrst-armada/floks"]
    assert pkg["dependencies"]["@ultrst-armada/kloks"] == root_pkg["dependencies"]["@ultrst-armada/kloks"]

    for rel in (
        "src/backend/ecosystem/appIdentity_Pure.ts",
        "src/backend/auth/applicationOAuthBff.ts",
        "src/backend/auth/luthSession.ts",
        "src/libraries/client/luthAuthClient.ts",
        "src/libraries/skipo/auth.ts",
        "src/backend/storage/canonicalCapabilityRoutes.ts",
        "src/backend/storage/storageHttpCodec.ts",
        "src/libraries/skipo/workspace.ts",
        "src/libraries/skipo/services/storage.ts",
        "src/frontend/components/gates/WorkspaceGate.tsx",
    ):
        assert (app_dir / rel).is_file(), f"Missing installed module file: {rel}"

    identity = (app_dir / "src/backend/ecosystem/appIdentity_Pure.ts").read_text(encoding="utf-8")
    assert "appId = 'sample-app'" in identity

    # Idempotent second run produces only unchanged actions.
    rerun = _run_cli(["install", "all", str(app_dir)])
    assert rerun.returncode == 0, rerun.stderr
    rerun_data = json.loads(rerun.stdout)
    assert all(item["action"] == "unchanged" for item in rerun_data["actions"])
