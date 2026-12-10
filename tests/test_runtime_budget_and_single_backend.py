from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import skipo_runtime_budget as srb  # noqa: E402
import skipo_targets as st  # noqa: E402


def _seed_fetch_app(app_dir: Path) -> None:
    (app_dir / "src" / "backend").mkdir(parents=True, exist_ok=True)
    (app_dir / "src" / "providers").mkdir(parents=True, exist_ok=True)
    (app_dir / "src" / "app.ts").write_text(
        "export async function fetch(req: Request) { return new Response('ok'); }\nexport default { fetch };\n",
        encoding="utf-8",
    )
    (app_dir / "src" / "providers" / "cloudflare.ts").write_text(
        "import app from '../app.js';\nexport default { fetch: app.fetch };\n",
        encoding="utf-8",
    )
    (app_dir / "src" / "providers" / "vercel.ts").write_text(
        "import app from '../app.js';\nexport default app.fetch;\n",
        encoding="utf-8",
    )


def test_clean_single_fetch_app_is_cloudflare_free_compatible(tmp_path: Path) -> None:
    _seed_fetch_app(tmp_path)
    report = srb.audit_runtime_budget(tmp_path)
    assert report["ok"] is True
    assert report["cloudflareFreeCompatible"] is True
    assert report["errorCount"] == 0
    assert report["overrideCount"] == 0


def test_detects_diverging_provider_routes(tmp_path: Path) -> None:
    _seed_fetch_app(tmp_path)
    (tmp_path / "src" / "providers" / "vercel.ts").write_text(
        "import app from '../app.js';\n"
        "export default async function(req: Request) {\n"
        "  const url = new URL(req.url);\n"
        "  if (url.pathname === '/api/vercel-only') return new Response('forked');\n"
        "  return app.fetch(req);\n"
        "}\n",
        encoding="utf-8",
    )
    report = srb.audit_runtime_budget(tmp_path)
    assert report["ok"] is False
    codes = {f["code"] for f in report["findings"]}
    assert "SKIPO_BACKEND_DIVERGENCE" in codes


def test_blocks_unbounded_promise_all_without_override(tmp_path: Path) -> None:
    _seed_fetch_app(tmp_path)
    (tmp_path / "src" / "backend" / "fanout.ts").write_text(
        "export async function loadAll(ids: string[]) {\n"
        "  return Promise.all(ids.map((id) => fetch('https://example.com/' + id, { signal: AbortSignal.timeout(5000) })));\n"
        "}\n",
        encoding="utf-8",
    )
    report = srb.audit_runtime_budget(tmp_path)
    assert report["ok"] is False
    assert report["cloudflareFreeCompatible"] is False
    codes = {f["code"] for f in report["findings"]}
    assert "SKIPO_BUDGET_UNBOUNDED_PROMISE_ALL" in codes


def test_explicit_override_allows_and_flags_non_cloudflare_free(tmp_path: Path) -> None:
    _seed_fetch_app(tmp_path)
    (tmp_path / "src" / "backend" / "heavyJob.ts").write_text(
        "export async function bulkSync(ids: string[]) {\n"
        "  // skipo:budget-override(reason=\"Bulk export job exceeds Cloudflare Free limits\")\n"
        "  return Promise.all(ids.map((id) => fetch('https://example.com/' + id, { signal: AbortSignal.timeout(5000) })));\n"
        "}\n",
        encoding="utf-8",
    )
    report = srb.audit_runtime_budget(tmp_path)
    assert report["ok"] is True
    assert report["cloudflareFreeCompatible"] is False
    assert report["overrideCount"] == 1
    ov = report["overrides"][0]
    assert ov["rule"] == "SKIPO_BUDGET_UNBOUNDED_PROMISE_ALL"
    assert ov["heavyOnDesktopMobile"] is True
    assert "cloudflare-free" in ov["incompatibleTargets"]
    assert "Bulk export job" in ov["reason"]


def test_manifest_allows_deferred_railway_and_desktop_mobile_targets() -> None:
    manifest = {
        "schemaVersion": 1,
        "application": {"name": "demo", "root": ".", "entrypoint": "src/app.ts", "protocol": "fetch"},
        "build": {"command": "bun run build", "clientOutDir": "dist/client"},
        "runtime": {"toolchain": "bun", "bunVersion": "1.2.15"},
        "targets": {
            "cloudflare": {
                "enabled": True,
                "adapter": "cloudflare",
                "entry": "src/providers/cloudflare.ts",
                "output": "dist/providers/cloudflare/worker.js",
                "runtime": "workerd",
                "configPath": "wrangler.toml",
            },
            "vercel": {
                "enabled": True,
                "adapter": "vercel",
                "entry": "src/providers/vercel.ts",
                "output": "api/index.js",
                "runtime": "nodejs22.x",
                "configPath": "vercel.json",
            },
            "desktop": {"enabled": True, "protocol": "fetch", "wrapper": "tauri"},
            "mobile": {"enabled": True, "protocol": "fetch", "wrapper": "capacitor"},
        },
    }
    errors = st.validate_manifest(manifest)
    assert errors == []
