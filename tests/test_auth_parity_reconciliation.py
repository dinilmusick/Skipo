"""Regression tests for deterministic auth/workspace parity repair and update."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts" / "skipo_cli.py"
SCAFFOLD = ROOT / "scaffolds" / "vite"


def _cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def _seed_dirty_canonical_app(target: Path) -> None:
    (target / ".skipo").mkdir(parents=True)
    # Missing .skipo/project.json initially, with stray mock accounts.json
    (target / ".skipo" / "accounts.json").write_text('{"users":[{"password_hash":"bad"}]}\n', encoding="utf-8")
    (target / ".skipo" / "pages.json").write_text(
        json.dumps({"schemaVersion": 2, "layout": "canonical"}) + "\n", encoding="utf-8"
    )
    (target / ".env.example").write_text("APP_URL=http://localhost:3000\n", encoding="utf-8")
    (target / "vite.config.ts").write_text("export default {};\n", encoding="utf-8")
    (target / "tsconfig.json").write_text('{"compilerOptions":{"target":"ES2022"},"include":["src"]}\n', encoding="utf-8")
    (target / "package.json").write_text(json.dumps({
        "name": "@ultrst-armada/dirty-kone",
        "dependencies": {
            "@ultrst-armada/floks": "2.0.8",
            "@ultrst-armada/kloks": "2.2.4",
            "@dinilmusick/gutts": "2.2.2",
            "@aws-sdk/client-s3": "^3.1130.0",
            "@aws-sdk/s3-request-presigner": "^3.1132.0",
        },
    }, indent=2) + "\n", encoding="utf-8")
    (target / "config.json").write_text(json.dumps({
        "authentication": {
            "luthUrls": [
                "https://custom-luth.example.test",
                "https://luth.blueprint-ninjastudios.workers.dev",
            ],
            "customFlag": True,
        },
        "customAppSection": {"keepMe": 42},
    }, indent=2) + "\n", encoding="utf-8")
    (target / "wrangler.toml").write_text(
        'name = "dirty-kone"\ncompatibility_date = "2024-10-01"\n\n[assets]\ndirectory = "./dist/client"\n'
        'run_worker_first = ["/api/*"]\nnot_found_handling = "single-page-application"\n',
        encoding="utf-8",
    )
    (target / "vercel.json").write_text(json.dumps({
        "framework": "nextjs",
        "outputDirectory": "dist",
        "rewrites": [{"source": "/(.*)", "destination": "/index.html"}, {"source": "/mcp", "destination": "/api/mcp"}],
        "cleanUrls": True,
    }, indent=2) + "\n", encoding="utf-8")
    (target / "config" / "build" / "manifests").mkdir(parents=True)
    (target / "config" / "build" / "manifests" / "fullstack.json").write_text(
        json.dumps({"schemaVersion": 1, "target": "fullstack", "client": {"outdir": "dist/client"}}) + "\n", encoding="utf-8"
    )
    (target / "src" / "backend" / "auth").mkdir(parents=True)
    (target / "src" / "backend" / "storage").mkdir(parents=True)
    (target / "src" / "backend" / "adapters").mkdir(parents=True)
    (target / "src" / "frontend" / "components" / "gates").mkdir(parents=True)
    (target / "src" / "frontend" / "components" / "skipo" / "pages").mkdir(parents=True)
    (target / "src" / "libraries" / "client").mkdir(parents=True)
    (target / "src" / "backend" / "auth" / "applicationOAuthBff.ts").write_text("export const broken = true;\n", encoding="utf-8")
    (target / "src" / "backend" / "auth" / "luthSession.ts").write_text("fetch(`${DEFAULT_LUTH_URL}/api/session`);\n", encoding="utf-8")
    (target / "src" / "backend" / "adapters" / "nodeBridge.ts").write_text(
        "export async function adaptNodeRequest(req: any, res: any, handler: any) {\n"
        "  const webRes = await handler(req);\n"
        "  webRes.headers.forEach((val: string, key: string) => {\n"
        "    res.setHeader(key, val);\n"
        "  });\n"
        "}\n",
        encoding="utf-8",
    )
    for stray in (
        "src/backend/adapters/authFetchHandler.ts",
        "src/backend/adapters/luthFetchAuth.ts",
        "src/backend/adapters/storageFetchHandler.ts",
        "src/backend/adapters/canonicalDriveFetch_Impure.ts",
        "src/backend/adapters/canonicalWorkspaceStorageFetch_Impure.ts",
        "src/backend/adapters/canonicalB2Fetch_Impure.ts",
        "src/backend/storage/googleDriveStorageRoutes.ts",
        "src/backend/storage/googleDriveWorkspaceStorage.ts",
    ):
        (target / stray).write_text("export const legacy = true;\n", encoding="utf-8")
    (target / "src" / "server" / "routes").mkdir(parents=True)
    (target / "src" / "server" / "routes" / "auth.ts").write_text("export const legacyAuthRoute = true;\n", encoding="utf-8")
    (target / "src" / "server" / "routes" / "googleDrive.ts").write_text("export const legacyDrive = true;\n", encoding="utf-8")
    (target / "src" / "frontend" / "components" / "gates" / "LoginGate.tsx").write_text("export const FakeLogin = () => null;\n", encoding="utf-8")
    (target / "src" / "frontend" / "components" / "gates" / "WorkspaceGate.tsx").write_text("export const FakeWorkspace = () => null;\n", encoding="utf-8")


def test_repair_login_repairs_dirty_canonical_app_and_preserves_custom_config(tmp_path: Path) -> None:
    target = tmp_path / "dirty-canonical"
    _seed_dirty_canonical_app(target)

    # Read-only parity audit blocks cleanly before repair.
    sys.path.insert(0, str(ROOT / "scripts"))
    from skipo_auth_parity import audit_auth_parity
    before = audit_auth_parity(target)
    assert before["ok"] is False

    # --plan does not mutate disk.
    planned = _cli("repair", "login", str(target), "--plan")
    assert planned.returncode == 0, planned.stdout + planned.stderr
    assert (target / ".skipo" / "accounts.json").exists()
    assert not (target / ".skipo" / "project.json").exists()

    # Apply repair login.
    repaired = _cli("repair", "login", str(target))
    assert repaired.returncode == 0, repaired.stdout + repaired.stderr
    assert (target / ".skipo" / "project.json").is_file()
    project = json.loads((target / ".skipo" / "project.json").read_text(encoding="utf-8"))
    assert project["framework"] == "skipo"
    assert not (target / ".skipo" / "accounts.json").exists()
    for stray in (
        "src/backend/adapters/authFetchHandler.ts",
        "src/backend/adapters/luthFetchAuth.ts",
        "src/backend/adapters/storageFetchHandler.ts",
        "src/backend/adapters/canonicalDriveFetch_Impure.ts",
        "src/backend/adapters/canonicalWorkspaceStorageFetch_Impure.ts",
        "src/backend/adapters/canonicalB2Fetch_Impure.ts",
        "src/backend/storage/googleDriveStorageRoutes.ts",
        "src/backend/storage/googleDriveWorkspaceStorage.ts",
        "src/server/routes/auth.ts",
        "src/server/routes/googleDrive.ts",
    ):
        assert not (target / stray).exists(), f"Legacy stray file survived: {stray}"

    # Canonical files restored idempotently.
    assert "LoginGate" in (target / "src/frontend/components/gates/LoginGate.tsx").read_text(encoding="utf-8")
    assert "WorkspaceTilesMenu" in (target / "src/frontend/components/gates/WorkspaceGate.tsx").read_text(encoding="utf-8")
    assert "createCanonicalApplicationOAuthBff" in (target / "src/backend/auth/applicationOAuthBff.ts").read_text(encoding="utf-8")
    assert "canonicalCapabilityRoutes" in (target / "src/backend/adapters/httpsAdapter.ts").read_text(encoding="utf-8")

    # config.json custom luthUrls order & extra keys preserved; tsconfig resolveJsonModule enabled.
    cfg = json.loads((target / "config.json").read_text(encoding="utf-8"))
    assert cfg["authentication"]["luthUrls"] == [
        "https://custom-luth.example.test",
        "https://luth.blueprint-ninjastudios.workers.dev",
    ]
    assert cfg["authentication"]["customFlag"] is True
    assert cfg["customAppSection"] == {"keepMe": 42}
    ts = json.loads((target / "tsconfig.json").read_text(encoding="utf-8"))
    assert ts["compilerOptions"]["resolveJsonModule"] is True

    # nodeBridge multi-Set-Cookie, wrangler.toml, and vercel.json repaired.
    assert "getSetCookie" in (target / "src/backend/adapters/nodeBridge.ts").read_text(encoding="utf-8")
    wrangler = (target / "wrangler.toml").read_text(encoding="utf-8")
    assert 'compatibility_date = "2026-01-01"' in wrangler
    assert "run_worker_first = true" in wrangler
    assert 'not_found_handling = "none"' in wrangler
    vercel = json.loads((target / "vercel.json").read_text(encoding="utf-8"))
    assert "framework" not in vercel
    assert vercel["outputDirectory"] == "dist/client"
    assert vercel["rewrites"] == [{"source": "/mcp", "destination": "/api/mcp"}]

    # Pins aligned and unused @aws-sdk/* removed.
    pkg = json.loads((target / "package.json").read_text(encoding="utf-8"))
    scaffold_deps = json.loads((SCAFFOLD / "package.json").read_text(encoding="utf-8"))["dependencies"]
    assert pkg["dependencies"]["@ultrst-armada/floks"] == scaffold_deps["@ultrst-armada/floks"]
    assert pkg["dependencies"]["@ultrst-armada/kloks"] == scaffold_deps["@ultrst-armada/kloks"]
    assert pkg["dependencies"]["@dinilmusick/gutts"] == scaffold_deps["@dinilmusick/gutts"]
    assert "@aws-sdk/client-s3" not in pkg["dependencies"]

    # Second pass is idempotent.
    second = _cli("repair", "login", str(target))
    assert second.returncode == 0, second.stdout + second.stderr
    second_data = json.loads(second.stdout)
    assert second_data["ok"] is True
    assert second_data["imported"] == []
    assert second_data["retired"] == []


def test_repair_login_and_update_preserve_integrated_shell_and_marker_domain_routes(tmp_path: Path) -> None:
    target = tmp_path / "integrated-consumer"
    (target / ".skipo").mkdir(parents=True)
    (target / ".skipo" / "pages.json").write_text(
        json.dumps({"schemaVersion": 1, "layout": "integrated", "bindings": []}) + "\n", encoding="utf-8"
    )
    (target / ".env.example").write_text("APP_URL=http://localhost:3000\n", encoding="utf-8")
    (target / "vite.config.ts").write_text("export default {};\n", encoding="utf-8")
    (target / "package.json").write_text(json.dumps({
        "name": "kone-consumer",
        "packageManager": "pnpm@10.33.0",
        "dependencies": {"@ultrst-armada/floks": "2.0.8", "@ultrst-armada/kloks": "2.2.4"},
    }, indent=2) + "\n", encoding="utf-8")
    (target / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    (target / "src" / "frontend" / "components" / "gates").mkdir(parents=True)
    (target / "src" / "frontend" / "pages" / "menus" / "workspaces").mkdir(parents=True)
    (target / "src" / "frontend" / "App.tsx").write_text("export default function CustomIntegratedShell() { return 'kone-shell'; }\n", encoding="utf-8")
    (target / "src" / "frontend" / "pages" / "menus" / "workspaces" / "page.tsx").write_text(
        "export default function CustomWorkspacesPage() { return 'kone-ws-shell'; }\n", encoding="utf-8"
    )
    (target / "src" / "frontend" / "components" / "gates" / "LoginGate.tsx").write_text("export const StaleGate = () => null;\n", encoding="utf-8")
    (target / "src" / "backend" / "adapters").mkdir(parents=True)
    (target / "src" / "backend" / "adapters" / "httpsAdapter.ts").write_text(
        "// skipo:begin auth-imports\nimport { staleAuth } from '../auth/old.js';\n// skipo:end auth-imports\n"
        "// skipo:begin workspace-imports\nimport { staleWs } from '../storage/old.js';\n// skipo:end workspace-imports\n"
        "export async function fetchHandler(request: Request, env: any = {}) {\n"
        "// skipo:begin auth-routes\n  if (false) return new Response('stale');\n// skipo:end auth-routes\n"
        "  try {\n"
        "// skipo:begin workspace-routes\n    if (false) return new Response('stale-ws');\n// skipo:end workspace-routes\n"
        "    if (new URL(request.url).pathname === '/api/kone/instruments') return Response.json({ instruments: ['bass'] });\n"
        "  } catch (e) { return Response.json({ error: String(e) }, { status: 500 }); }\n"
        "  return new Response('Not Found', { status: 404 });\n"
        "}\n",
        encoding="utf-8",
    )
    (target / "src" / "backend" / "adapters" / "universalEntry.ts").write_text(
        "// skipo:begin auth-imports\nimport { broken } from './old';\n// skipo:end auth-imports\n"
        "// skipo:begin auth-routes\n  const old = true;\n// skipo:end auth-routes\n"
        "export async function domainRoute() { return 'preserve-domain-route'; }\n",
        encoding="utf-8",
    )

    repaired = _cli("repair", "login", str(target))
    assert repaired.returncode == 0, repaired.stdout + repaired.stderr
    assert (target / ".skipo" / "project.json").is_file()
    assert (target / "config.json").is_file()
    cfg = json.loads((target / "config.json").read_text(encoding="utf-8"))
    assert cfg["authentication"]["luthUrls"] == ["https://luth.blueprint-ninjastudios.workers.dev"]

    # Integrated frontend shells preserved; auth/workspace gates overwritten cleanly.
    assert "CustomIntegratedShell" in (target / "src/frontend/App.tsx").read_text(encoding="utf-8")
    assert "CustomWorkspacesPage" in (target / "src/frontend/pages/menus/workspaces/page.tsx").read_text(encoding="utf-8")
    assert "LuthOidcGate" in (target / "src/frontend/components/gates/LoginGate.tsx").read_text(encoding="utf-8")
    assert "WorkspaceTilesMenu" in (target / "src/frontend/components/gates/WorkspaceGate.tsx").read_text(encoding="utf-8")

    # Marker blocks updated while app-owned domain routes survived intact.
    adapter = (target / "src/backend/adapters/httpsAdapter.ts").read_text(encoding="utf-8")
    assert "handleSkipoApplicationOAuth" in adapter
    assert "/api/kone/instruments" in adapter
    assert "staleAuth" not in adapter
    universal = (target / "src/backend/adapters/universalEntry.ts").read_text(encoding="utf-8")
    assert "handleSkipoApplicationOAuth" in universal
    assert "preserve-domain-route" in universal
    assert "broken" not in universal


def test_repair_fails_closed_when_surviving_code_still_imports_legacy_broker_or_aws(tmp_path: Path) -> None:
    target = tmp_path / "fail-closed"
    _seed_dirty_canonical_app(target)
    (target / "src" / "backend" / "customDomainService.ts").write_text(
        "import { legacy } from './adapters/storageFetchHandler.js';\n"
        "import { S3Client } from '@aws-sdk/client-s3';\n"
        "export const useIt = () => [legacy, S3Client];\n",
        encoding="utf-8",
    )
    repaired = _cli("repair", "login", str(target))
    assert repaired.returncode != 0
    payload = json.loads(repaired.stdout)
    assert payload["ok"] is False
    codes = {item["code"] for item in payload["findings"]}
    assert "LEGACY_AUTH_STORAGE_STILL_REFERENCED" in codes
    assert "FORBIDDEN_LEGACY_AWS_SDK" in codes
    assert (target / "src/backend/adapters/storageFetchHandler.ts").exists()
    pkg = json.loads((target / "package.json").read_text(encoding="utf-8"))
    assert "@aws-sdk/client-s3" in pkg["dependencies"]


def test_skipo_update_reconciles_missing_manifest_and_overwrites_drifted_auth_workspace(tmp_path: Path) -> None:
    target = tmp_path / "update-dirty"
    _seed_dirty_canonical_app(target)
    (target / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    pkg = json.loads((target / "package.json").read_text(encoding="utf-8"))
    pkg["packageManager"] = "pnpm@10.33.0"
    (target / "package.json").write_text(json.dumps(pkg, indent=2) + "\n", encoding="utf-8")

    # Even skipo update reconciles missing .skipo/project.json and repairs auth/workspace drift.
    updated = _cli("update", str(target))
    assert (target / ".skipo" / "project.json").is_file()
    assert "createCanonicalApplicationOAuthBff" in (target / "src/backend/auth/applicationOAuthBff.ts").read_text(encoding="utf-8")
    assert "LoginGate" in (target / "src/frontend/components/gates/LoginGate.tsx").read_text(encoding="utf-8")
    assert not (target / ".skipo" / "accounts.json").exists()
    from skipo_auth_parity import audit_auth_parity
    parity = audit_auth_parity(target)
    assert parity["ok"] is True, parity

