from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import skipo_targets as st  # noqa: E402


def _seed_minimal_app(app_dir: Path) -> None:
    (app_dir / "src" / "backend" / "adapters").mkdir(parents=True, exist_ok=True)
    (app_dir / "src" / "backend" / "adapters" / "httpsAdapter.ts").write_text(
        "export default { async fetch(req: Request, env: Record<string, unknown>) { return new Response('ok'); } };\n",
        encoding="utf-8",
    )
    (app_dir / "package.json").write_text(
        json.dumps(
            {
                "name": "test-mp-app",
                "version": "0.1.0",
                "type": "module",
                "scripts": {"build": "vite build"},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (app_dir / "vite.config.ts").write_text("export default {};\n", encoding="utf-8")


def test_generate_and_idempotency(tmp_path: Path) -> None:
    _seed_minimal_app(tmp_path)
    first = st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)
    assert first["ok"] is True
    assert first["changedCount"] > 0
    assert (tmp_path / ".skipo" / "deployment.json").is_file()
    assert (tmp_path / ".skipo" / "deployment-provenance.json").is_file()
    assert (tmp_path / "src" / "app.ts").is_file()
    for provider in ("cloudflare", "vercel", "railway", "nodeRequestAdapter"):
        assert (tmp_path / "src" / "providers" / f"{provider}.ts").is_file()
    assert (tmp_path / "wrangler.toml").is_file()
    assert (tmp_path / "vercel.json").is_file()
    assert (tmp_path / "Dockerfile").is_file()
    assert (tmp_path / "railway.toml").is_file()

    second = st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)
    assert second["ok"] is True
    assert second["changedCount"] == 0

    diag = st.inspect_targets(tmp_path)
    assert diag["ok"] is True


def test_legacy_skipo_providers_migration(tmp_path: Path) -> None:
    _seed_minimal_app(tmp_path)
    (tmp_path / "skipo.providers.json").write_text(
        json.dumps(
            {
                "appName": "legacy-app",
                "clientOutDir": "dist/client",
                "providers": {
                    "cloudflare": {"enabled": True, "compatibilityDate": "2025-10-01"},
                    "vercel": {"enabled": True},
                    "railway": {"enabled": True, "port": 9090},
                },
            }
        ),
        encoding="utf-8",
    )
    res = st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)
    assert res["ok"] is True
    manifest = json.loads((tmp_path / ".skipo" / "deployment.json").read_text(encoding="utf-8"))
    assert manifest["application"]["name"] == "legacy-app"
    assert manifest["targets"]["railway"]["port"] == 9090
    assert manifest["provenance"]["migratedFrom"] == "skipo.providers.json"
    assert not (tmp_path / "skipo.providers.json").exists()


def test_self_healing_repair_and_user_owned_protection(tmp_path: Path) -> None:
    _seed_minimal_app(tmp_path)
    st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)

    # Drift a Skipo-owned file
    wrangler = tmp_path / "wrangler.toml"
    wrangler.write_text(wrangler.read_text(encoding="utf-8") + "\n# drift\n", encoding="utf-8")

    # Modify a user-owned file (src/app.ts)
    app_ts = tmp_path / "src" / "app.ts"
    custom_app = app_ts.read_text(encoding="utf-8") + "\n// user customization\n"
    app_ts.write_text(custom_app, encoding="utf-8")

    diag = st.inspect_targets(tmp_path)
    assert diag["ok"] is False

    repaired = st.generate_or_repair_targets(tmp_path, operation="targets.repair", apply=True)
    assert "wrangler.toml" in repaired.get("writtenFiles", [])
    assert "# drift" not in wrangler.read_text(encoding="utf-8")
    # User-owned file must NOT be silently overwritten
    assert "// user customization" in app_ts.read_text(encoding="utf-8")


def test_runtime_compatibility_checks(tmp_path: Path) -> None:
    _seed_minimal_app(tmp_path)
    st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)

    # Inject forbidden node:fs into shared backend code
    bad_file = tmp_path / "src" / "backend" / "badModule.ts"
    bad_file.write_text("import fs from 'node:fs';\nexport const x = fs;\n", encoding="utf-8")

    manifest, _ = st.load_manifest(tmp_path)
    compat = st.check_runtime_compatibility(tmp_path, manifest)
    assert compat["ok"] is False
    assert any("badModule.ts" in issue["path"] for issue in compat["findings"])


def test_production_deploy_requires_explicit_approval(tmp_path: Path) -> None:
    _seed_minimal_app(tmp_path)
    st.generate_or_repair_targets(tmp_path, operation="targets.generate", apply=True)

    res = st.deploy_targets(tmp_path, target="cloudflare", env_name="production", approve=False)
    assert res["status"] == "pending_authorization"
    assert res["ok"] is False
