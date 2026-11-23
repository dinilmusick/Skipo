import { describe, expect, it, vi } from 'vitest';
import { createLocalWorkingWorkspace } from '../scaffolds/vite/src/frontend/components/workspace/createLocalWorkingWorkspace.js';

function setup() {
  const data = new Map<string, Uint8Array>();
  const cache = {
    read: async (key:string,path:string) => data.get(key+'/'+path) as Uint8Array,
    write: async (key:string,path:string,bytes:Uint8Array|string) => {
      data.set(key+'/'+path, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
    },
    delete: async (key:string,path:string) => { data.delete(key+'/'+path); },
    exists: async (key:string,path:string) => data.has(key+'/'+path),
  };
  const invoke = vi.fn().mockResolvedValue({ success: true });
  const scope = { applicationId: 'aiko', userId: 'alice', workspaceId: 'ws1',
    provider: 'google_drive' as const };
  return { cache, invoke, scope };
}
describe('Kloks OPFS composition: one logical workspace, durable local-first sync', () => {
  it('writes locally before durable remote reconciliation, retaining pending writes on failures', async () => {
    const {cache,invoke,scope} = setup();
    const runtime = createLocalWorkingWorkspace(scope, cache, invoke);
    await runtime.write('clips/audio.bin', new Uint8Array([0,128,255]));
    expect(invoke).not.toHaveBeenCalled();
    expect(runtime.pendingCount()).toBe(1);
    invoke.mockRejectedValueOnce(new Error('offline'));
    await expect(runtime.sync()).rejects.toThrow('offline');
    expect(runtime.pendingCount()).toBe(1);
    const recovered = createLocalWorkingWorkspace(scope, cache, invoke);
    await recovered.sync();
    expect(invoke).toHaveBeenLastCalledWith('writeWorkspaceStorageFile', {
      workspaceId: 'ws1', relativePath: 'clips/audio.bin', contentBase64: 'AID/',
    });
    expect(recovered.pendingCount()).toBe(0);
  });

  it('hydrates a remote binary lazily only on a cache miss', async () => {
    const { cache, invoke, scope } = setup();
    invoke.mockResolvedValue({ found: true, contentBase64: 'AAH/' });
    const runtime = createLocalWorkingWorkspace(scope, cache, invoke);
    expect(invoke).not.toHaveBeenCalled();
    expect(Array.from(await runtime.read('audio/test.bin'))).toEqual([0,1,255]);
    expect(Array.from(await runtime.read('audio/test.bin'))).toEqual([0,1,255]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('separates local cache by app, user and workspace and rejects traversal', async () => {
    const { cache, invoke, scope } = setup();
    const alice = createLocalWorkingWorkspace(scope, cache, invoke);
    const bob = createLocalWorkingWorkspace({ ...scope, userId:'bob' }, cache, invoke);
    const other = createLocalWorkingWorkspace({ ...scope, workspaceId:'ws2' }, cache, invoke);
    expect(new Set([alice.cacheKey,bob.cacheKey,other.cacheKey]).size).toBe(3);
    await alice.write('note.txt','private');
    await expect(bob.read('../note.txt')).rejects.toThrow('Invalid workspace-relative path');
    await expect(bob.read('.skipo/pending.json')).rejects.toThrow('Invalid workspace-relative path');
    await expect(bob.read('note.txt')).rejects.toThrow('invalid file envelope');
  });

  it('does not create remote duplicates for local workspaces', async () => {
    const { cache,invoke,scope } = setup();
    const local = createLocalWorkingWorkspace({...scope,provider:'local_fs'},cache,invoke);
    await local.write('note.txt','saved in OPFS');
    await local.sync();
    expect(local.pendingCount()).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  });
});
