const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('workspace menu obtains persistent Kloks records through a verified app route', () => {
  const gate = read('src/frontend/components/gates/WorkspaceGate.tsx');
  const adapter = read('src/backend/storage/canonicalCapabilityRoutes.ts');
  assert.match(gate, /WorkspaceTilesMenu/);
  assert.match(gate, /requestJson\('\/api\/auth\/workspaces'\)/);
  assert.doesNotMatch(gate, /workspaces=\{\[\]\}/);
  assert.match(adapter, /WorkspaceServiceFacade\.execute\('listWorkspaces'/);
  assert.match(adapter, /WorkspaceServiceFacade\.execute\('createWorkspace'/);
});

test('storage backend delegates to canonical Kloks operations', () => {
  const adapter = read('src/backend/storage/canonicalCapabilityRoutes.ts');
  assert.match(adapter, /StorageServiceFacade\.execute/);
  assert.match(adapter, /BROWSER_STORAGE_OPERATIONS/);
  assert.match(adapter, /Verified Luth identity required/);
  assert.doesNotMatch(adapter, /from ['"](?:@aws-sdk|googleapis|@google-cloud)/);
});

test('application has real settings and workspace presentation', () => {
  for (const file of [
    'src/frontend/pages/settings/page.tsx',
    'src/frontend/pages/menus/workspaces/page.tsx',
    'src/frontend/pages/settings/tabs/accounts/page.tsx',
  ]) assert.ok(fs.statSync(path.join(root, file)).isFile(), file);
});

test('canonical auth page is generated from the capability registry', () => {
  const auth = read('src/frontend/pages/auth/page.tsx');
  assert.match(auth, /LuthOidcGate|LuthAuthPage/, 'generated auth must render canonical Floks page');
  assert.doesNotMatch(auth, /function LocalAuthPage|createLocalAuth/);
});


test('Google authorization is delegated to an authenticated system broker, not an app callback', () => {
  const adapter = read('src/backend/adapters/httpsAdapter.ts');
  const service = read('src/backend/storage/canonicalCapabilityRoutes.ts');
  const backend = read('src/backend/AppBackend.ts');
  assert.match(adapter, /createSkipoGoogleDriveAuthorizationRequest/);
  assert.match(adapter, /'\/api\/storage\/google-drive\/callback'/);
  assert.doesNotMatch(adapter, /completeGoogleDriveOAuth|skipo_google_drive_nonce|set-cookie/);
  assert.match(service, /CANONICAL_GOOGLE_DRIVE_BROKER_UNAVAILABLE/);
  assert.match(service, /verifiedUserId: userId/);
  assert.match(service, /applicationId: appId/);
  assert.doesNotMatch(backend, /GoogleDriveWorkspaceService|createGoogleDriveWorkspaceStorage/);
});

test('workspace file calls resolve provider and root from the authorized workspace', () => {
  const service = read('src/backend/storage/canonicalCapabilityRoutes.ts');
  assert.match(service, /scopedFileInput/);
  assert.match(service, /rows\.workspaces\.find/);
  assert.match(service, /owned\.storageConnectionId/);
  assert.match(service, /owned\.googleRootFolderId/);
  assert.match(service, /validRelativePath/);
  assert.doesNotMatch(service, /getConnectionsWithSecrets/);
});

test('generated Vite application has APP_URL-only application configuration', () => {
  const source = read('src/config/env.ts');
  const example = read('.env.example');
  assert.match(source, /APP_URL/);
  assert.doesNotMatch(source, /SYSTEM_DATABASE_URL|GOOGLE_DRIVE_CLIENT_/);
  assert.doesNotMatch(example, /SYSTEM_DATABASE_URL|GOOGLE_DRIVE_CLIENT_/);
});
