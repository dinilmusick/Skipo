"""Skipo generates only server-scoped Kloks/SRKL storage delegation."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VITE = ROOT / "scaffolds/vite"


def test_workspace_creation_is_floks_owned():
    gate = (VITE / "src/frontend/components/gates/WorkspaceGate.tsx").read_text()
    assert "WorkspaceTilesMenu" in gate
    assert "createKloksWorkspaceStorageService" in gate
    assert "@ultrst-armada/floks/ui" in gate


def test_vite_has_no_application_google_sdk_or_oauth_secrets():
    backend = (VITE / "src/backend/AppBackend.ts").read_text()
    routes = (VITE / "src/backend/storage/canonicalCapabilityRoutes.ts").read_text()
    adapter = (VITE / "src/backend/adapters/httpsAdapter.ts").read_text()
    assert not (VITE / "src/backend/storage/googleDriveWorkspaceStorage.ts").exists()
    assert "GoogleDriveWorkspaceService" not in backend
    assert "completeGoogleDriveOAuth" not in adapter
    assert "skipo_google_drive_nonce" not in adapter
    assert "startGoogleDriveAuthorization" in routes
    assert "CANONICAL_GOOGLE_DRIVE_BROKER_UNAVAILABLE" in routes
    assert "WorkspaceServiceFacade" in routes
    assert "StorageServiceFacade" in routes
    for candidate in [backend, routes, adapter, (VITE / ".env.example").read_text()]:
        for secret in ("GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET",
                       "GOOGLE_DRIVE_REDIRECT_URI", "googleRefreshToken",
                       "googleAccessToken", "@google-cloud", "googleapis"):
            assert secret not in candidate


def test_minimal_generator_does_not_recreate_legacy_google_adapter(tmp_path):
    target = tmp_path / "PortableApp"
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts/scaffold_app_structure.py"),
         str(target), "--name", "PortableApp"],
        cwd=ROOT, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert not (target / "src/backend/storage/googleDriveWorkspaceStorage.ts").exists()
    backend = (target / "src/backend/PortableAppBackend.ts").read_text()
    assert "createGoogleDriveWorkspaceStorage" not in backend
    assert "storageProviders" not in backend


def test_workspace_types_do_not_contain_provider_secrets():
    types = (VITE / "src/libraries/types/storage.ts").read_text()
    for forbidden in ("googleAccessToken", "googleRefreshToken", "googleClientId",
                      "googleRedirectUri", "b2ApplicationKey", "s3SecretAccessKey",
                      "supabaseServiceKey"):
        assert forbidden not in types.split("export type DatabaseEngine")[0]

def test_minimal_generator_has_live_floks_storage_gateway(tmp_path):
    target = tmp_path / "GatewayApp"
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts/scaffold_app_structure.py"),
         str(target), "--name", "GatewayApp"],
        cwd=ROOT, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    gate = (target / "src/frontend/components/gates/WorkspaceGate.tsx").read_text()
    app = (target / "src/frontend/App.tsx").read_text()
    assert "createKloksWorkspaceStorageService" in gate
    assert "/api/auth/storage/invoke" in gate
    assert "/api/auth/workspaces" in gate
    assert "storageOptions={[]}" not in app
    assert "workspaces={workspaces}" not in app


def test_local_first_provider_is_composed_from_kloks_and_luth():
    client = (VITE / "src/frontend/components/workspace/createLocalWorkingWorkspace.ts").read_text()
    provider = (VITE / "src/frontend/components/workspace/LocalWorkingWorkspaceProvider.tsx").read_text()
    app = (VITE / "src/frontend/App.tsx").read_text()
    assert "createLocalWorkingWorkspace" in provider
    assert "OPFSWorkspaceStorage" in provider
    assert "useWorkspaceAutosave" in provider
    assert "LocalWorkingWorkspaceProvider" in app
    assert "manifest" in client and "pending.json" in client
    assert "readWorkspaceStorageFile" in client and "writeWorkspaceStorageFile" in client
    assert "GOOGLE_DRIVE_CLIENT_SECRET" not in client + provider


def test_minimal_generator_preserves_luth_principal_scope(tmp_path):
    target = tmp_path / "PrincipalScopedApp"
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts/scaffold_app_structure.py"),
         str(target), "--name", "PrincipalScopedApp"],
        cwd=ROOT, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    app = (target / "src/frontend/App.tsx").read_text()
    assert "principalId === selection?.principalId" in app
    assert "luthFetch('/api/auth/workspaces'" in app
    assert "setWorkspaces" not in app
    assert "useEffect" not in app


def test_owner_scoped_google_folder_selection_is_exposed_to_floks():
    """Authorized users may pick a folder for an existing Google connection."""
    routes = (VITE / "src/backend/storage/canonicalCapabilityRoutes.ts").read_text()
    allowlist = routes.split("BROWSER_STORAGE_OPERATIONS = Object.freeze([", 1)[1].split("] as const)", 1)[0]
    assert "'selectGoogleDriveRootFolder'" in allowlist
    assert "'listGoogleDriveFolders'" in allowlist
    assert "'createGoogleDriveFolder'" in allowlist
    assert "'renameGoogleDriveFolder'" in allowlist
    assert "'getGoogleDriveAccountIdentity'" in allowlist
    # Client fields cannot override the server-verified Luth owner.
    assert "userId, env: workspaceEnvironment(env)" in routes
    assert "CANONICAL_GOOGLE_DRIVE_BROKER_UNAVAILABLE" in routes
    # Folder selection is not a new OAuth, Google credential or runtime env.
    assert "GOOGLE_DRIVE_CLIENT_SECRET" not in routes


def test_shared_google_drive_backend_pin_and_frozen_consumer_integrity():
    """Published Kloks workspace broker and Luth-owner profile fix are deployed as one version."""
    import json

    root = json.loads((ROOT / "package.json").read_text())
    vite = json.loads((VITE / "package.json").read_text())
    registry = json.loads((ROOT / "architecture/capabilities/registry.json").read_text())
    published = root["dependencies"]["@ultrst-armada/kloks"]
    assert published == "3.0.35"
    assert vite["dependencies"]["@ultrst-armada/kloks"] == published
    assert registry["applicationState"]["dependencies"]["@ultrst-armada/kloks"] == published
    integrity = "sha512-CHVd9JMRaWx1jOetuDRlJ0Rm5vXJcbwvseHg5rvcaSmT/6Erc/hCamqXoyRXEvKBvsAaccqiWEvKdEVkLQTQIQ=="
    for lock in (ROOT / "pnpm-lock.yaml", VITE / "pnpm-lock.yaml"):
        source = lock.read_text()
        assert "'@ultrst-armada/kloks@3.0.35':" in source
        assert integrity in source
        assert "@ultrst-armada/kloks@3.0.32" not in source
