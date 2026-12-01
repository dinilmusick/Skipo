from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts" / "skipo_cli.py"

DIVERGENT_FRONTEND_PAGE = """import { createKloksWorkspaceStorageService } from '@ultrst-armada/floks';

export function WorkspacesPage() {
  const storageService = createKloksWorkspaceStorageService({
    invoke: async (serviceId, operation, input) => {
      if (serviceId !== 'kloks.backend.storage') throw new Error('Unsupported service.');
      const routes = {
        createGoogleDriveAuthorizationRequest: { path: '/api/v1/storage/connections/google/connect', method: 'POST' },
      };
      const route = routes[operation];
      return fetch(route.path, { method: route.method });
    },
  });
  return null;
}
"""


def _run_cli(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def _make_integrated_app(tmp_path: Path) -> Path:
    app_dir = tmp_path / "integrated-app"
    (app_dir / "src" / "frontend" / "pages" / "main" / "tabs").mkdir(parents=True)
    (app_dir / "src" / "backend" / "adapters").mkdir(parents=True)
    (app_dir / ".skipo").mkdir()
    (app_dir / "package.json").write_text(
        json.dumps({
            "name": "@ultrst-armada/integrated-app",
            "dependencies": {
                "@ultrst-armada/floks": "2.0.17",
                "@ultrst-armada/kloks": "3.0.16",
            },
        }, indent=2) + "\n",
        encoding="utf-8",
    )
    (app_dir / ".skipo" / "pages.json").write_text(
        json.dumps({"schemaVersion": 1, "layout": "integrated"}) + "\n",
        encoding="utf-8",
    )
    # Divergent frontend binding and app-owned tab code that must survive.
    (app_dir / "src" / "frontend" / "pages" / "menus").mkdir(parents=True, exist_ok=True)
    (app_dir / "src" / "frontend" / "pages" / "menus" / "workspaces").mkdir(exist_ok=True)
    (app_dir / "src" / "frontend" / "pages" / "menus" / "workspaces" / "page.tsx").write_text(
        DIVERGENT_FRONTEND_PAGE, encoding="utf-8")
    (app_dir / "src" / "frontend" / "pages" / "main" / "tabs" / "legacy.tsx").write_text(
        "export const legacyTab = 1;\n", encoding="utf-8")
    (app_dir / "src" / "backend" / "adapters" / "driveRoutes.ts").write_text(
        "export const legacyRoute = '/api/storage/connections/google/authorize';\n",
        encoding="utf-8")
    return app_dir


def test_repair_login_plan_reports_drift_without_writing(tmp_path: Path) -> None:
    app_dir = _make_integrated_app(tmp_path)

    planned = _run_cli(["repair", "login", str(app_dir), "--plan"])
    assert planned.returncode == 1, planned.stdout + planned.stderr
    data = json.loads(planned.stdout)
    assert data["ok"] is False
    assert data["applied"] is False
    assert data["app_id"] == "integrated-app"
    assert data["canonical_layout"] is False
    imported_paths = [item["path"] for item in data["imported"]]
    assert "src/backend/auth/applicationOAuthBff.ts" in imported_paths
    assert not (app_dir / "src/backend/auth/applicationOAuthBff.ts").exists()

    codes = {item["code"] for item in data["findings"]}
    assert "CANONICAL_AUTH_BFF_MISSING" in codes
    assert "DIVERGENT_DRIVE_AUTH_ENDPOINT" in codes
    assert "STANDARD_INVOKE_ROUTE_MISSING" in codes
    assert "FRONTEND_BINDING_NOT_CANONICAL" in codes
    assert "DEPENDENCY_PARITY_DRIFT" in codes


def test_repair_login_imports_canonical_assets_and_preserves_app_code(tmp_path: Path) -> None:
    app_dir = _make_integrated_app(tmp_path)

    applied = _run_cli(["repair", "login", str(app_dir)])
    assert applied.returncode == 1, applied.stdout + applied.stderr
    data = json.loads(applied.stdout)
    assert data["ok"] is False
    assert data["applied"] is True

    for rel in (
        "src/backend/auth/applicationOAuthBff.ts",
        "src/backend/auth/luthSession.ts",
        "src/libraries/client/luthAuthClient.ts",
        "src/libraries/skipo/auth.ts",
        "src/frontend/pages/auth/page.tsx",
    ):
        assert (app_dir / rel).is_file(), f"Missing canonical asset: {rel}"

    bff = (app_dir / "src/backend/auth/applicationOAuthBff.ts").read_text(encoding="utf-8")
    assert "createCanonicalApplicationOAuthBff" in bff
    assert "@ultrst-armada/kloks/backend/auth" in bff

    pkg = json.loads((app_dir / "package.json").read_text(encoding="utf-8"))
    assert pkg["dependencies"]["@ultrst-armada/floks"] == "2.0.25"
    assert pkg["dependencies"]["@ultrst-armada/kloks"] == "3.0.34"

    # App-owned tab code and customized integrated pages survive untouched.
    assert (app_dir / "src/frontend/pages/main/tabs/legacy.tsx").read_text(
        encoding="utf-8") == "export const legacyTab = 1;\n"
    assert "/api/v1/storage/connections/google/connect" in (
        app_dir / "src/frontend/pages/menus/workspaces/page.tsx").read_text(encoding="utf-8")

    codes = {item["code"]: item for item in data["findings"]}
    assert "CANONICAL_AUTH_BFF_MISSING" not in codes
    assert "DEPENDENCY_PARITY_DRIFT" not in codes
    divergent = [item for item in data["findings"]
                 if item["code"] == "DIVERGENT_DRIVE_AUTH_ENDPOINT"]
    frontend_divergent = [item for item in divergent if item["severity"] == "blocking"]
    backend_divergent = [item for item in divergent if item["severity"] == "advisory"]
    assert any("workspaces/page.tsx" in item["path"] for item in frontend_divergent)
    assert any("driveRoutes.ts" in item["path"] for item in backend_divergent)
    assert data["next_steps"]


def test_repair_login_is_idempotent_after_canonicalization(tmp_path: Path) -> None:
    app_dir = _make_integrated_app(tmp_path)
    _run_cli(["repair", "login", str(app_dir)])

    # Standardize the remaining surfaces exactly as the repair prescribes.
    (app_dir / "src/frontend/pages/menus/workspaces/page.tsx").write_text(
        "export const binding = '/api/auth/storage/invoke';\n", encoding="utf-8")
    (app_dir / "src/backend/adapters/driveRoutes.ts").write_text(
        "export const binding = '/api/auth/storage/invoke';\n", encoding="utf-8")

    rerun = _run_cli(["repair", "login", str(app_dir)])
    assert rerun.returncode == 0, rerun.stdout + rerun.stderr
    data = json.loads(rerun.stdout)
    assert data["ok"] is True
    assert data["blocking"] == 0
    assert all(item["action"] == "unchanged" for item in data["imported"])
