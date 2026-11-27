from __future__ import annotations
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts' / 'scaffold_app_structure.py'
VITE = ROOT / 'scaffolds' / 'vite' / 'src' / 'frontend' / 'App.tsx'

def test_vite_scaffold_canonical_gate_before_protected_services():
    source = VITE.read_text(encoding='utf-8')
    assert 'LuthOidcGate' in source
    assert 'authenticatedContent' in source
    assert 'createUniversalInitializationClient' not in source
    assert 'getAuthHeaders()' not in source
    assert 'SYSTEM_DATABASE_URL' not in source

def test_vite_scaffold_same_origin_universal_initialization_bff_and_client():
    bff = (ROOT/'scaffolds/vite/src/backend/auth/applicationOAuthBff.ts').read_text(encoding='utf-8')
    assert "pathname !== '/api/initialization/config'" in bff
    assert 'createCanonicalApplicationOAuthBff' in bff
    init = (ROOT/'scaffolds/vite/src/libraries/client/universalInitialization.ts').read_text(encoding='utf-8')
    assert 'createApplicationUniversalInitializationClient' in init
    assert 'getSkipoApplicationId' in init
    lowered = init.lower()
    for banned in ('authorization', 'bearer', 'getauthheaders', 'x-session-token', 'luth.blueprint'):
        assert banned not in lowered

def test_generic_generator_first_party_verified_gate_and_real_workspaces(tmp_path):
    target = tmp_path / 'UniversalDemo'
    finished = subprocess.run(
        [sys.executable, str(SCRIPT), str(target), '--name', 'UniversalDemo'],
        cwd=ROOT, capture_output=True, text=True,
    )
    assert finished.returncode == 0, finished.stdout + finished.stderr
    app = (target/'src/frontend/App.tsx').read_text()
    bff = (target/'src/backend/auth/applicationOAuthBff.ts').read_text()
    guard = (target/'src/backend/auth/luthSession.ts').read_text()
    assert 'LuthOidcGate' in app
    assert 'getAuthHeaders' not in app
    assert 'Date.now()' not in app
    assert '/api/auth/workspaces' in app
    assert 'principalId === selection?.principalId' in app
    assert 'createCanonicalApplicationOAuthBff' in bff
    assert "const appId = 'universaldemo'" in bff
    assert 'getSkipoApplicationPrincipal' in guard
    assert "pathname !== '/api/initialization/config'" in bff
    init = (target/'src/libraries/universalInitialization.ts').read_text(encoding='utf-8')
    assert 'createApplicationUniversalInitializationClient' in init
    assert "appId: 'universaldemo'" in init
    lowered = init.lower()
    for banned in ('authorization', 'bearer', 'getauthheaders', 'x-session-token'):
        assert banned not in lowered

def test_registry_published_versions_aligned():
    registry = json.loads((ROOT/'architecture/capabilities/registry.json').read_text())
    scaffold = json.loads((ROOT/'scaffolds/vite/package.json').read_text())
    root = json.loads((ROOT/'package.json').read_text())
    assert registry['applicationState']['framework']['version'] == root['version']
    assert registry['capabilities']['auth']['providers'][0]['symbol'] == 'LuthOidcGate'
    for name in ('@dinilmusick/gutts', '@ultrst-armada/kloks', '@ultrst-armada/floks'):
        assert registry['applicationState']['dependencies'][name] == scaffold['dependencies'][name]
