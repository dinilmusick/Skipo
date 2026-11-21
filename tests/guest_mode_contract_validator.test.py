from __future__ import annotations

from pathlib import Path
import importlib.util

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("guest_contract", ROOT / "checklists/27_guest_mode_contract.py")
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


def test_guest_contract_validator_accepts_canonical_tree():
    assert MODULE.validate_guest_contract(ROOT) == []


def test_guest_contract_rejects_guest_identity_synthesis(tmp_path):
    (tmp_path / "src").mkdir(parents=True)
    (tmp_path / "src/guest.ts").write_text(
        'const guest = true; const headers = {"x-user-id": "guest"};',
        encoding="utf-8",
    )
    assert any("x-user-id" in item for item in MODULE.validate_guest_contract(tmp_path))


def test_guest_contract_rejects_separate_guest_gate(tmp_path):
    gate = tmp_path / "src/frontend/components/gates/GuestAccessGate.tsx"
    gate.parent.mkdir(parents=True)
    gate.write_text('export function GuestAccessGate() { return null; }', encoding="utf-8")
    assert any("separate guest UI asset is forbidden" in item for item in MODULE.validate_guest_contract(tmp_path))


def test_guest_contract_rejects_banned_guest_endpoints(tmp_path):
    route = tmp_path / "src/route.ts"
    route.parent.mkdir(parents=True)
    route.write_text('const url = "/api/guest/lease";', encoding="utf-8")
    assert any("separate guest endpoint reference is forbidden" in item for item in MODULE.validate_guest_contract(tmp_path))


def test_guest_contract_ignores_installed_dependency_code(tmp_path):
    # Real generated Vite projects install third-party packages under this tree.
    # Guest policy applies only to authored app/scaffold source, never vendor code.
    vendor = tmp_path / "scaffolds/vite/node_modules/a-package/index.js"
    vendor.parent.mkdir(parents=True)
    vendor.write_text('const url = "/api/guest/lease"; const x = "AuthServiceFacade";', encoding="utf-8")
    own = tmp_path / "scaffolds/vite/src/app.js"
    own.parent.mkdir(parents=True)
    own.write_text('export const app = true;', encoding="utf-8")
    assert MODULE.validate_guest_contract(tmp_path) == []
    own.write_text('const url = "/api/guest/lease";', encoding="utf-8")
    assert any("separate guest endpoint" in problem for problem in MODULE.validate_guest_contract(tmp_path))
