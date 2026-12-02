"""Canonical Skipo CLI: only main-page tab code is consumer-owned."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import skipo_pages
import skipo_canonical_shell


def app(tmp_path: Path, bindings=None) -> Path:
    target = tmp_path / "consumer"
    (target / ".skipo").mkdir(parents=True)
    (target / "package.json").write_text('{"name":"reconciliation-fixture","dependencies":{}}\n', encoding="utf-8")
    (target / "vite.config.ts").write_text("export default {};\n", encoding="utf-8")
    (target / ".skipo/pages.json").write_text(
        json.dumps({"schemaVersion": 1, "layout": "integrated",
                    "bindings": bindings or []}) + "\n", encoding="utf-8"
    )
    return target


def invoke(*args: str):
    return subprocess.run(
        [sys.executable, str(ROOT / "scripts/skipo_cli.py"), *args],
        capture_output=True, text=True, cwd=ROOT
    )


def test_update_aggressively_replaces_ambiguous_integrated_shell(tmp_path):
    target = app(tmp_path, [{"page": "workspace",
                             "path": "src/frontend/app.tsx",
                             "name": "workspace-component",
                             "source": "import { WorkspacePage } from './custom.js';"}])
    rogue = target / "src/frontend/app.tsx"
    rogue.parent.mkdir(parents=True)
    rogue.write_text("const customWorkspaceAuth = true;\n")
    result = invoke("update", "--pages", str(target))
    assert result.returncode == 0, result.stdout + result.stderr
    assert rogue.name not in os.listdir(rogue.parent)
    assert "App.tsx" in os.listdir(rogue.parent)
    assert (target / "src/frontend/App.tsx").is_file()
    assert json.loads((target / ".skipo/pages.json").read_text())["layout"] == "canonical"
    assert not (target / "src/frontend/App.tsx").read_text().count("customWorkspaceAuth")


def test_update_repairs_dirty_shell_and_protects_custom_tabs(tmp_path):
    target = app(tmp_path)
    tab = target / "src/frontend/pages/main/tabs/mixer/page.tsx"
    tab.parent.mkdir(parents=True)
    tab.write_text(
        "export const title = 'Mixer';\n"
        "export default function Mixer() { return <div>Custom MIDI mixing</div>; }\n",
        encoding="utf-8"
    )
    original_tab = tab.read_bytes()
    first = invoke("update", "--pages", str(target))
    assert first.returncode == 0, first.stdout + first.stderr
    assert tab.read_bytes() == original_tab
    auth = target / "src/frontend/components/skipo/pages/auth.tsx"
    main = target / "src/frontend/pages/main/page.tsx"
    auth.write_text("const localAuth = 'invalid';\n")
    main.write_text("export default function Main() { return null; }\n")
    legacy = target / "src/backend/legacyCustomSession.ts"
    legacy.write_text("export const bypassLuth = true;\n")
    stray_script = target / "scripts/local-auth.cjs"
    stray_script.parent.mkdir(parents=True, exist_ok=True)
    stray_script.write_text("module.exports = { bypass: true };\n")
    dirty_plan = invoke("update", "--pages", str(target), "--plan")
    assert dirty_plan.returncode == 0, dirty_plan.stdout + dirty_plan.stderr
    actions = json.loads(dirty_plan.stdout)["actions"]
    assert "rewrite" in {item["action"] for item in actions}
    assert auth.read_text() == "const localAuth = 'invalid';\n"
    assert legacy.exists()

    repaired = invoke("update", "--pages", str(target))
    assert repaired.returncode == 0, repaired.stdout + repaired.stderr
    assert "LuthOidcGate" in auth.read_text()
    assert "MainTabs" in main.read_text()
    assert legacy.exists(), "Application-owned backend service must survive"
    assert stray_script.exists(), "App-specific backend scripts must survive"
    assert tab.read_bytes() == original_tab
    second = invoke("update", "--pages", str(target))
    assert second.returncode == 0, second.stdout + second.stderr
    receipt = json.loads(second.stdout)
    assert receipt["noop"] is True
    assert receipt["verification"]["idempotent"] is True

    # All future page and tab commands must understand canonical layout v2.
    new_tab = invoke("add", "main", "tab", "Diagnostics", str(target))
    assert new_tab.returncode == 0, new_tab.stdout + new_tab.stderr
    assert len(list((tab.parent.parent).glob("*/page.tsx"))) == 2
    assert tab.read_bytes() == original_tab


def test_strict_shell_rolls_back_partial_commit_and_preserves_tabs(tmp_path, monkeypatch):
    target = app(tmp_path)
    tab = target / "src/frontend/pages/main/tabs/keys/page.tsx"
    tab.parent.mkdir(parents=True)
    tab.write_text("export default function Keys() { return 'custom'; }\n")
    original = skipo_canonical_shell._atomic_write
    invocations = 0

    def fail_once(path, data, mode=None):
        nonlocal invocations
        invocations += 1
        if invocations == 4:
            raise OSError("injected shell write failure")
        return original(path, data, mode)

    monkeypatch.setattr(skipo_canonical_shell, "_atomic_write", fail_once)
    result = skipo_canonical_shell.reconcile_shell(target)
    assert result["ok"] is False
    assert result["rollback"]["status"] == "restored"
    assert not (target / "src/frontend/App.tsx").exists()
    assert json.loads((target / ".skipo/pages.json").read_text())["layout"] == "integrated"
    assert tab.read_text() == "export default function Keys() { return 'custom'; }\n"


def test_add_named_main_tab_keeps_application_owned_body_on_repeat(tmp_path):
    target = app(tmp_path)
    first = invoke("add", "main", "tab", "Mixer", str(target))
    assert first.returncode == 0, first.stdout + first.stderr
    tabs = list((target / "src/frontend/pages/main/tabs").glob("*/page.tsx"))
    assert len(tabs) == 1
    tabs[0].write_text(tabs[0].read_text() + "// app-owned instrument UI\n", encoding="utf-8")
    before = tabs[0].read_bytes()

    again = invoke("add", "main", "tab", "Mixer", str(target))
    assert again.returncode == 0, again.stdout + again.stderr
    assert tabs[0].read_bytes() == before
    assert json.loads(again.stdout)["noop"] is True
    assert len(list((target / "src/frontend/pages/main/tabs").glob("*/page.tsx"))) == 1


def test_failure_during_page_commit_restores_first_page_and_app_files(tmp_path, monkeypatch):
    target = app(tmp_path)
    original = skipo_pages.compose_page

    def fail_second_page(root, page, title=None, apply=True):
        if apply and page == "workspace":
            raise OSError("simulated workspace write failure")
        return original(root, page, title, apply=apply)

    monkeypatch.setattr(skipo_pages, "compose_page", fail_second_page)
    result = skipo_pages.reconcile_pages(target, ["auth", "workspace"], apply=True)
    assert result["ok"] is False
    assert result["rollback"]["status"] == "restored"
    assert not (target / "src/frontend/components/skipo/pages/auth.tsx").exists()
    assert not (target / "src/frontend/components/skipo/pages/workspace.tsx").exists()
    assert (target / "package.json").read_text() == '{"name":"reconciliation-fixture","dependencies":{}}\n'



def test_add_tab_repairs_non_tab_drift_in_same_transaction(tmp_path):
    target = app(tmp_path)
    rogue = target / "src/frontend/CustomShell.tsx"
    rogue.parent.mkdir(parents=True)
    rogue.write_text("export const localLogin = true;\n")
    response = invoke("add", "main", "tab", "Mixer", str(target))
    assert response.returncode == 0, response.stdout + response.stderr
    assert not rogue.exists()
    tabs = list((target / "src/frontend/pages/main/tabs").glob("*/page.tsx"))
    assert len(tabs) == 1
    assert "Mixer" in tabs[0].read_text()
    assert invoke("add", "main", "tab", "Mixer", str(target)).returncode == 0


def test_created_tab_is_rolled_back_if_write_fails_after_replace(tmp_path, monkeypatch):
    target = app(tmp_path)
    actual = skipo_canonical_shell._atomic_write
    failed = False

    def fail_after_tab_replace(path, content, mode=None):
        nonlocal failed
        actual(path, content, mode)
        if not failed and "/tabs/" in path.as_posix():
            failed = True
            raise OSError("injected failure after tab replace")

    monkeypatch.setattr(skipo_canonical_shell, "_atomic_write", fail_after_tab_replace)
    result = skipo_canonical_shell.reconcile_shell(target, title="Mixer")
    assert failed
    assert result["ok"] is False
    assert result["rollback"]["status"] == "restored"
    assert not list((target / "src/frontend/pages/main/tabs").glob("*/page.tsx"))
    assert not (target / "src/frontend/App.tsx").exists()
    assert json.loads((target / ".skipo/pages.json").read_text())["layout"] == "integrated"



def test_auth_command_repairs_full_stack_and_preserves_custom_backend(tmp_path):
    target = app(tmp_path)
    app_service = target / "src/backend/services/mySpecialService.ts"
    app_service.parent.mkdir(parents=True)
    app_service.write_text("export const specialWork = () => 42;\n")
    legacy_proxy = target / "src/backend/auth/luthSession.ts"
    legacy_proxy.parent.mkdir(parents=True)
    legacy_proxy.write_text("export function localAuthProvider() { return true; }\n")

    preview = invoke("add", "auth", str(target), "--plan")
    assert preview.returncode == 0, preview.stdout + preview.stderr
    scope = json.loads(preview.stdout)["stacks"]["auth"]
    assert "src/backend/auth/luthSession.ts" in scope["backend"]
    assert "src/frontend/App.tsx" in scope["frontend"]
    assert "@ultrst-armada/kloks/auth" in scope["services"]
    assert "/api/auth/*" in scope["routes"]
    assert legacy_proxy.read_text().startswith("export function localAuthProvider")

    actual = invoke("add", "auth", str(target))
    assert actual.returncode == 0, actual.stdout + actual.stderr
    assert "authenticateLuthRequest" in legacy_proxy.read_text()
    assert "handleSkipoApplicationOAuth" in (target / "src/app.ts").read_text()
    assert "LuthOidcGate" in (target / "src/frontend/App.tsx").read_text()
    assert app_service.read_text() == "export const specialWork = () => 42;\n"

    again = invoke("add", "auth", str(target))
    assert again.returncode == 0
    assert json.loads(again.stdout)["noop"] is True


def test_workspace_command_repairs_frontend_and_backend_together(tmp_path):
    target = app(tmp_path)
    first = invoke("add", "workspace", str(target))
    assert first.returncode == 0, first.stdout + first.stderr
    ui = target / "src/frontend/components/gates/WorkspaceGate.tsx"
    backend = target / "src/backend/storage/canonicalCapabilityRoutes.ts"
    api = target / "src/backend/adapters/httpsAdapter.ts"
    assert "WorkspaceTilesMenu" in ui.read_text()
    assert "WorkspaceServiceFacade" in backend.read_text()
    assert "listWorkspaces" in api.read_text()

    ui.write_text("export const localWorkspaceMenu = 1;\n")
    backend.write_text("export const localWorkspaceService = 1;\n")
    repaired = invoke("add", "workspace", str(target))
    assert repaired.returncode == 0, repaired.stdout + repaired.stderr
    assert "WorkspaceTilesMenu" in ui.read_text()
    assert "WorkspaceServiceFacade" in backend.read_text()
    assert json.loads(invoke("add", "workspace", str(target)).stdout)["noop"] is True



def test_direct_auth_and_workspace_menu_are_fullstack_aliases(tmp_path):
    target = app(tmp_path)
    first = invoke("auth", str(target))
    assert first.returncode == 0, first.stdout + first.stderr
    auth = json.loads(first.stdout)
    assert auth["requested_stack"] == "auth"
    assert auth["stacks"]["auth"]["complete"]
    assert (target / "src/backend/auth/luthSession.ts").is_file()
    second = invoke("workspaceMenu", str(target))
    assert second.returncode == 0, second.stdout + second.stderr
    workspace = json.loads(second.stdout)
    assert workspace["requested_stack"] == "workspace"
    assert workspace["stacks"]["workspace"]["complete"]
    assert "WorkspaceServiceFacade" in (
        target / "src/backend/storage/canonicalCapabilityRoutes.ts"
    ).read_text()
    third = invoke("workspaceMenu", str(target))
    assert third.returncode == 0
    assert json.loads(third.stdout)["noop"] is True


def test_mcp_transport_is_framework_owned_and_reconciled_without_app_hacks(tmp_path):
    target = app(tmp_path)
    application_capability = target / "src/backend/services/appOwnedLogic.ts"
    application_capability.parent.mkdir(parents=True)
    application_capability.write_text("export function own() { return 123; }\n")
    first = invoke("update", "--pages", str(target))
    assert first.returncode == 0, first.stdout + first.stderr
    mcp = target / "src/backend/external/mcpAdapter.ts"
    registry = target / "src/backend/external/registry.ts"
    contract = target / "src/backend/external/contract.ts"
    composition = target / "src/backend/externalInterfaces.ts"
    assert all(file.is_file() for file in (mcp, registry, contract, composition))
    assert "listRemote" in mcp.read_text()
    assert "invokeRemote" in mcp.read_text()
    assert "inputSchema" in contract.read_text()
    assert application_capability.read_text() == "export function own() { return 123; }\n"
    inventory = json.loads(first.stdout)["stacks"]
    assert "/mcp" in inventory["mcp"]["routes"]
    assert "src/backend/external/mcpAdapter.ts" in inventory["mcp"]["backend"]

    mcp.write_text("export const insecureMcp = true;\n")
    preview = invoke("update", "--pages", str(target), "--plan")
    assert preview.returncode == 0, preview.stdout + preview.stderr
    planned = json.loads(preview.stdout)["actions"]
    assert any(item["path"] == "src/backend/external/mcpAdapter.ts" and
               item["action"] == "rewrite" for item in planned)
    assert mcp.read_text() == "export const insecureMcp = true;\n"
    corrected = invoke("update", "--pages", str(target))
    assert corrected.returncode == 0, corrected.stdout + corrected.stderr
    assert "listRemote" in mcp.read_text()
    assert application_capability.read_text() == "export function own() { return 123; }\n"
    again = invoke("update", "--pages", str(target))
    assert again.returncode == 0, again.stdout + again.stderr
    assert json.loads(again.stdout)["noop"] is True
