'use client';

import { useState, type ReactNode } from 'react';
import { SkipoThemeProvider, type WorkspaceRecord } from '@ultrst-armada/floks/ui';
import { LuthOidcGate, type ApplicationOidcAuth } from '@ultrst-armada/floks/auth';
import MainPage from './pages/main/page.js';
import WorkspacesPage from './pages/menus/workspaces/page.js';
import { UiSessionControls } from './components/UiSessionControls.js';
import { luthFetch } from '../libraries/client/luthAuthClient.js';
import type { ScopedUniversalUiHost } from './pages/main/universalGraphHost.js';
import { useAuthorizedUniversalUi } from './pages/main/useAuthorizedUniversalUi.js';
import { LocalWorkingWorkspaceProvider } from './components/workspace/LocalWorkingWorkspaceProvider.js';

function AuthenticatedApplication({ auth, universalUi }: {
  auth: ApplicationOidcAuth;
  universalUi?: ScopedUniversalUiHost;
}) {
  const [selection, setSelection] = useState<{
    principalId: string; workspace: WorkspaceRecord;
  } | null>(null);
  const principalId = auth.user?.id;
  // A principal switch revokes the prior workspace synchronously in render.
  const workspace = principalId && selection?.principalId === principalId
    ? selection.workspace : null;
  const discoveredUi = useAuthorizedUniversalUi(principalId, workspace?.id, !universalUi);
  const activeUi = universalUi ?? discoveredUi;

  return <>
    <UiSessionControls request={luthFetch as typeof fetch} />
    {!workspace ? <WorkspacesPage
      currentUser={auth.user ? { id: auth.user.id, email: auth.user.email, name: auth.user.name } : null}
      onSelectWorkspace={selected => {
        if (principalId) setSelection({ principalId, workspace: selected });
      }}
      onLogout={() => {
        setSelection(null);
        void auth.signOut();
      }}
    /> : <LocalWorkingWorkspaceProvider principalId={principalId} workspace={workspace}>
      <MainPage principalId={principalId} activeWorkspace={workspace}
        agentChat={activeUi?.agentChat} graph={activeUi?.graph}
        onSwitchWorkspace={() => setSelection(null)} />
    </LocalWorkingWorkspaceProvider>}
  </>;
}

/** Floks handles initial-session loading, inline email, Google, callback and logout.
 * Kloks owns the first-party HttpOnly session; Skipo adds only workspace composition. */
export function App({ universalUi }: { universalUi?: ScopedUniversalUiHost } = {}) {
  const [guest, setGuest] = useState(false);
  return <SkipoThemeProvider defaultTheme="dark">
    {guest ? <MainPage isGuest /> :
      <LuthOidcGate appName="MyApp"
        authenticatedContent={auth =>
          <AuthenticatedApplication auth={auth} universalUi={universalUi} />}
        onContinueAsGuest={() => setGuest(true)} />}
  </SkipoThemeProvider>;
}
export default App;
