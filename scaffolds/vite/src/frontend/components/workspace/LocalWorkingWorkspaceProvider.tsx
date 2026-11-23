'use client';

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { OPFSWorkspaceStorage } from '@ultrst-armada/kloks/client';
import { luthFetch, getSkipoApplicationId } from '../../../libraries/client/luthAuthClient.js';
import type { WorkspaceRecord } from '@ultrst-armada/floks/ui';
import { createLocalWorkingWorkspace } from './createLocalWorkingWorkspace.js';
import { useWorkspaceAutosave } from './useWorkspaceAutosave.js';

type WorkingWorkspace = ReturnType<typeof createLocalWorkingWorkspace>;
const Context = createContext<WorkingWorkspace | null>(null);

/** The framework owns lifecycle composition, Kloks owns OPFS and provider I/O. */
export function LocalWorkingWorkspaceProvider({ principalId, workspace, children }: {
  principalId: string; workspace: WorkspaceRecord; children: ReactNode;
}) {
  const applicationId = getSkipoApplicationId();
  const provider = (workspace as WorkspaceRecord & { storageProvider?: string }).storageProvider || 'local_fs';
  if (!['local_fs', 'google_drive', 'backblaze_b2'].includes(provider)) {
    throw new Error('Canonical workspace storage provider is unsupported.');
  }
  const runtime = useMemo(() => createLocalWorkingWorkspace(
    { applicationId, userId: principalId, workspaceId: workspace.id,
      provider: provider as 'local_fs' | 'google_drive' | 'backblaze_b2' },
    new OPFSWorkspaceStorage('skipo-' + encodeURIComponent(applicationId)),
    async (operation, input) => {
      const response = await luthFetch('/api/auth/storage/invoke', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, input }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.success === false)
        throw new Error(String(payload?.error || 'Canonical storage is unavailable.'));
      return payload;
    },
  ), [applicationId, principalId, workspace.id, provider]);
  useWorkspaceAutosave({ enabled: true, save: runtime.sync });
  // Resume persisted pending writes after reauthentication; failures remain
  // in the local manifest and are retried without pretending sync succeeded.
  useEffect(() => { void runtime.sync().catch(() => undefined); }, [runtime]);
  return <Context.Provider value={runtime}>{children}</Context.Provider>;
}

export function useLocalWorkingWorkspace(): WorkingWorkspace {
  const runtime = useContext(Context);
  if (!runtime) throw new Error('A verified active workspace is required.');
  return runtime;
}
