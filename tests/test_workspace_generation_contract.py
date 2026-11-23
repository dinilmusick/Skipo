"""Executable Skipo scaffold creation, update-idempotence, and provider boundaries."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts/skipo_cli.py"


def invoke(*args):
    return subprocess.run(
        [sys.executable, str(CLI), *map(str, args)],
        cwd=ROOT, capture_output=True, text=True,
    )


def managed_digest(app: Path):
    paths = [
        "src/backend/adapters/httpsAdapter.ts",
        "src/backend/storage/canonicalCapabilityRoutes.ts",
        "src/frontend/components/gates/WorkspaceGate.tsx",
        "src/frontend/App.tsx",
        ".env.example",
        "config/build/manifests/api.json",
        "config/build/manifests/fullstack.json",
    ]
    return {path: hashlib.sha256((app / path).read_bytes()).hexdigest() for path in paths}


def test_create_and_double_update_preserve_workspace_contract(tmp_path):
    app = tmp_path / "workspace-probe"
    generated = invoke("create", "workspace-probe", "--target", app)
    assert generated.returncode == 0, generated.stdout + generated.stderr
    first = managed_digest(app)
    assert "APP_URL" in (app / ".env.example").read_text()
    assert "SYSTEM_DATABASE_URL" not in (app / ".env.example").read_text()
    assert not (app / "src/backend/storage/googleDriveWorkspaceStorage.ts").exists()
    for index in range(2):
        updated = invoke("update", app)
        assert updated.returncode == 0, f"update {index + 1}: {updated.stdout} {updated.stderr}"
    assert managed_digest(app) == first
    assert (app / "src/frontend/pages/main/tabRegistry.tsx").is_file()


def test_node_worker_share_authenticated_fetch_and_no_google_sdk():
    root = ROOT / "scaffolds/vite"
    node = (root / "src/providers/node.ts").read_text()
    worker = (root / "src/providers/cloudflare.ts").read_text()
    gateway = (root / "src/backend/adapters/httpsAdapter.ts").read_text()
    assert "fetchHandler(request" in node and "fetchHandler(request" in worker
    assert "authenticateLuthRequest" in gateway
    for source in (node, worker, gateway):
        for forbidden in ("googleapis", "@google-cloud", "GoogleDriveWorkspaceService",
                          "GOOGLE_DRIVE_CLIENT_SECRET", "oauthNonceCookie"):
            assert forbidden not in source
    manifests = [
        json.loads((root / "config/build/manifests" / f"{name}.json").read_text())
        for name in ("api", "fullstack")
    ]
    assert all(any(p["name"] == "cloudflare" for p in m["providers"]) for m in manifests)
    assert any(p["name"] == "node" for p in manifests[1]["providers"])
