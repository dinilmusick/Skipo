import type { OPFSWorkspaceStorage } from '@ultrst-armada/kloks/client';

/** Skipo composes the Kloks cache and canonical remote service. It implements
 * neither a storage provider nor a provider-specific OAuth protocol. */
type Cache = Pick<OPFSWorkspaceStorage, 'read' | 'write' | 'delete' | 'exists'>;
type Operation = 'write' | 'delete';
export type StorageInvocation = (operation: string, input: Record<string, unknown>) => Promise<unknown>;
const manifest = '.skipo/pending.json';

function safePath(value: string): string {
  if (!value || value.length > 1024 || value.startsWith('/') ||
      value.includes('\\') || value.includes('\0') ||
      value.split('/').some(part => !part || part === '.' || part === '..') ||
      value === '.skipo' || value.startsWith('.skipo/')) {
    throw new Error('Invalid workspace-relative path.');
  }
  return value;
}

function fromBase64(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new Error('Invalid canonical storage byte envelope.');
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(chunks.join(''));
}

export interface WorkingWorkspaceScope {
  applicationId: string;
  userId: string;
  workspaceId: string;
  provider: 'local_fs' | 'google_drive' | 'backblaze_b2';
}

/** Never use an unscoped workspace ID for the persistent local cache. */
export function localWorkspaceCacheKey(scope: WorkingWorkspaceScope): string {
  for (const value of [scope.applicationId, scope.userId, scope.workspaceId]) {
    if (!value.trim()) throw new Error('Authenticated local workspace scope is required.');
  }
  return [scope.applicationId, scope.userId, scope.workspaceId]
    .map(value => encodeURIComponent(value)).join('..');
}

/** One local cache per app/user/workspace. Dirty state is persisted before
 * acknowledging edits and survives a reload or failed durable-provider sync. */
export function createLocalWorkingWorkspace(
  scope: WorkingWorkspaceScope, cache: Cache, invoke: StorageInvocation,
) {
  const key = localWorkspaceCacheKey(scope);
  let dirty = new Map<string, Operation>();
  let initialized = false;
  let serial = Promise.resolve<unknown>(undefined);
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const next = serial.then(work, work);
    serial = next.then(() => undefined, () => undefined);
    return next;
  };
  const initialize = async () => {
    if (initialized) return;
    if (await cache.exists(key, manifest)) {
      const stored = JSON.parse(new TextDecoder().decode(await cache.read(key, manifest)));
      if (!Array.isArray(stored) || !stored.every(entry =>
        Array.isArray(entry) && typeof entry[0] === 'string' &&
        (entry[1] === 'write' || entry[1] === 'delete'))) {
        throw new Error('Invalid local workspace sync manifest; pending work was not discarded.');
      }
      dirty = new Map(stored);
    }
    initialized = true;
  };
  const record = async () => cache.write(key, manifest, JSON.stringify([...dirty]));
  const read = (path: string): Promise<Uint8Array> => run(async () => {
    safePath(path); await initialize();
    if (dirty.get(path) === 'delete') throw new Error('Workspace file was locally deleted.');
    if (await cache.exists(key, path)) return cache.read(key, path);
    if (scope.provider === 'local_fs') throw new Error('Workspace file not found in local cache.');
    const reply = await invoke('readWorkspaceStorageFile', { workspaceId: scope.workspaceId, relativePath: path });
    if (!reply || typeof reply !== 'object' ||
        (reply as { found?: boolean }).found === false) throw new Error('Workspace file not found remotely.');
    const payload = reply as { found?: boolean; contentBase64?: string };
    if (payload.found !== true || typeof payload.contentBase64 !== 'string')
      throw new Error('Canonical storage returned an invalid file envelope.');
    const bytes = fromBase64(payload.contentBase64);
    await cache.write(key, path, bytes);
    return bytes;
  });
  const write = (path: string, content: Uint8Array | string): Promise<void> => run(async () => {
    safePath(path); await initialize();
    await cache.write(key, path, content);
    dirty.set(path, 'write');
    await record();
  });
  const remove = (path: string): Promise<void> => run(async () => {
    safePath(path); await initialize();
    if (await cache.exists(key, path)) await cache.delete(key, path);
    dirty.set(path, 'delete');
    await record();
  });
  const sync = (): Promise<void> => run(async () => {
    await initialize();
    for (const [path, operation] of dirty) {
      if (scope.provider !== 'local_fs') {
        const input: Record<string, unknown> = { workspaceId: scope.workspaceId, relativePath: path };
        if (operation === 'write') {
          const bytes = await cache.read(key, path);
          input.contentBase64 = toBase64(bytes);
        }
        const result = await invoke(
          operation === 'write' ? 'writeWorkspaceStorageFile' : 'deleteWorkspaceStorageFile', input,
        );
        if (!result || typeof result !== 'object' || (result as { success?: boolean }).success !== true)
          throw new Error('Canonical storage did not confirm durable reconciliation.');
      }
      dirty.delete(path);
      await record();
    }
  });
  return {
    read, write, remove, sync,
    pendingCount: () => dirty.size,
    cacheKey: key,
  };
}
