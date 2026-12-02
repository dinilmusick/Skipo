import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceServiceFacade, StorageServiceFacade } from '@ultrst-armada/kloks/backend/krnl-services';
import { fetchHandler as rawFetchHandler } from '../scaffolds/vite/src/backend/adapters/httpsAdapter.js';

const fetchHandler = (request: Request, env: Record<string, unknown> = {}) =>
  rawFetchHandler(request, { APP_URL: 'http://localhost:3000', ...env });
import { DEFAULT_LUTH_URL } from '@ultrst-armada/kloks/auth';

let stubbedPrincipal: { id: string; email: string; name?: string } | null = null;
let stubbedGoogleConnect: ((request: Request, input: { returnTo: string }) => Promise<{
  authorizationUrl: string;
  expiresAt: string;
  setCookieHeader?: string;
}>) | null = null;
const sessionCookie = 'ultrst_oidc_session=s1.' + 'a'.repeat(16) + '.' + 'b'.repeat(64);

vi.mock('@ultrst-armada/kloks/backend/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ultrst-armada/kloks/backend/auth')>();
  return {
    ...actual,
    createCanonicalApplicationOAuthBff: (request: Request, env: any, appId: string) => {
      const real = actual.createCanonicalApplicationOAuthBff(request, env, appId);
      return {
        ...real,
        getSession: async (current: Request) => {
          if (stubbedPrincipal) {
            return {
              authenticated: true,
              user: stubbedPrincipal,
              session: { id: 'verified-session', expiresAt: new Date(Date.now() + 3600000).toISOString() },
            };
          }
          return real.getSession(current);
        },
        createGoogleDriveAuthorizationRequest: async (current: Request, input: { returnTo: string }) => {
          if (stubbedGoogleConnect) {
            return stubbedGoogleConnect(current, input);
          }
          return real.createGoogleDriveAuthorizationRequest(current, input);
        },
      };
    },
  };
});

afterEach(() => {
  stubbedPrincipal = null;
  stubbedGoogleConnect = null;
  vi.restoreAllMocks();
});

function stubLuthSession(userId: string) {
  stubbedPrincipal = { id: userId, email: 'user@example.invalid', name: 'Verified User' };
  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).startsWith(`${DEFAULT_LUTH_URL}/api/session`) || String(input).includes('/api/auth/oauth2/userinfo')) {
      return Response.json({
        sub: userId,
        id: userId,
        email: 'user@example.invalid',
        authenticated: true,
        user: { id: userId, email: 'user@example.invalid' },
        session: { id: 'verified-session' },
      });
    }
    return originalFetch(input, init);
  });
}

describe('actual Vite Fetch ingress to canonical Kloks', () => {
  it('rejects forged identities without a Luth credential', async () => {
    const execute = vi.spyOn(WorkspaceServiceFacade, 'execute');
    const request = new Request('http://localhost:3000/api/auth/workspaces', {
      headers: { 'x-user-id': 'attacker' },
    });
    const response = await fetchHandler(request);
    expect(response.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });

  it('lists and creates workspaces with the verified owner, not the submitted owner', async () => {
    stubLuthSession('verified-luth-user');
    const execute = vi.spyOn(WorkspaceServiceFacade, 'execute')
      .mockResolvedValueOnce({ success: true, workspaces: [{ id: 'ws-1', name: 'Real workspace' }] } as never)
      .mockResolvedValueOnce({ success: true, workspace: { id: 'ws-2', name: 'Created' } } as never);

    const get = await fetchHandler(new Request('http://localhost:3000/api/auth/workspaces', {
      headers: { cookie: sessionCookie, 'x-user-id': 'attacker' },
    }), { APP_URL: 'http://localhost:3000' });
    expect(get.status).toBe(200);
    expect((await get.json()).workspaces[0].name).toBe('Real workspace');
    expect(execute).toHaveBeenNthCalledWith(1, 'listWorkspaces', {
      userId: 'verified-luth-user', env: { APP_URL: 'http://localhost:3000', WORKSPACE_APP_ID: 'my-app' },
    });

    const post = await fetchHandler(new Request('http://localhost:3000/api/auth/workspaces', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Created', userId: 'attacker', storageProvider: 'local_fs' }),
    }));
    expect(post.status).toBe(201);
    expect((await post.json()).workspace.id).toBe('ws-2');
    expect(execute).toHaveBeenNthCalledWith(2, 'createWorkspace', {
      userId: 'verified-luth-user',
      workspace: { name: 'Created', storage: { provider: 'local_fs' }, storageProvider: 'local_fs' },
      env: { APP_URL: 'http://localhost:3000', WORKSPACE_APP_ID: 'my-app' },
    });
  });

  it('drops arbitrary client secrets, owner spoofing, and unknown metadata from workspace creation', async () => {
    stubLuthSession('verified-luth-user');
    const execute = vi.spyOn(WorkspaceServiceFacade, 'execute')
      .mockResolvedValue({ success: true, workspace: { id: 'ws-2' } } as never);
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/workspaces', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Created', storageProvider: 'local_fs', ownerUserId: 'attacker',
        googleAccessToken: 'forbidden', authSecret: 'forbidden',
        storage: { provider: 'local_fs', googleRefreshToken: 'forbidden', clientSecret: 'forbidden' },
      }),
    }));
    expect(response.status).toBe(201);
    expect(execute).toHaveBeenCalledWith('createWorkspace', {
      userId: 'verified-luth-user',
      workspace: { name: 'Created', storage: { provider: 'local_fs' }, storageProvider: 'local_fs' },
      env: { APP_URL: 'http://localhost:3000', WORKSPACE_APP_ID: 'my-app' },
    });
  });

  it('blocks privileged storage RPC while allowing public connection discovery', async () => {
    stubLuthSession('verified-luth-user');
    const execute = vi.spyOn(StorageServiceFacade, 'execute')
      .mockResolvedValue({ connections: [] } as never);
    const forbidden = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'getConnectionsWithSecrets', input: {} }),
    }));
    expect(forbidden.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();

    const connections = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'getConnections', input: { userId: 'attacker' } }),
    }));
    expect(connections.status).toBe(200);
    expect(execute).toHaveBeenCalledWith('getConnections', { userId: 'verified-luth-user', env: { APP_URL: 'http://localhost:3000', WORKSPACE_APP_ID: 'my-app' } });
  });
});


describe('Google Drive OAuth boundary over the actual Vite ingress', () => {
  const handoff = `${DEFAULT_LUTH_URL}/api/storage/connections/google/start?state=signed-state`;
  const expiresAt = '2026-12-01T00:00:00.000Z';

  it('requires a valid returnTo string for Google Drive authorization', async () => {
    stubLuthSession('verified-luth-user');
    const execute = vi.spyOn(StorageServiceFacade, 'execute');
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'createGoogleDriveAuthorizationRequest', input: {} }),
    }), { APP_URL: 'http://localhost:3000' });
    expect(response.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it('delegates Google Drive connect through the canonical Kloks BFF without exposing secrets', async () => {
    stubLuthSession('verified-luth-user');
    const connectSpy = vi.fn(async (_req: Request, input: { returnTo: string }) => {
      expect(input.returnTo).toBe('http://localhost:3000/');
      return { authorizationUrl: handoff, expiresAt };
    });
    stubbedGoogleConnect = connectSpy;
    const execute = vi.spyOn(StorageServiceFacade, 'execute');
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'createGoogleDriveAuthorizationRequest', input: {
        userId: 'attacker', returnTo: 'http://localhost:3000/',
      } }),
    }), { APP_URL: 'http://localhost:3000' });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    const payload = await response.json();
    expect(payload).toEqual({ success: true, authorizationUrl: handoff, expiresAt });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    const mismatchAppUrlResponse = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'createGoogleDriveAuthorizationRequest', input: {
        userId: 'attacker', returnTo: 'http://localhost:3000/',
      } }),
    }), { APP_URL: 'https://other-purpose.example.test' });
    expect(mismatchAppUrlResponse.status).toBe(200);
  });

  it('denies an application-local callback with provider authorization code', async () => {
    stubLuthSession('verified-luth-user');
    const execute = vi.spyOn(StorageServiceFacade, 'execute');
    const response = await fetchHandler(new Request(
      'http://localhost:3000/api/auth/storage/google-drive/callback?state=signed&code=secret',
      { headers: { cookie: sessionCookie } },
    ));
    expect(response.status).toBe(410);
    expect(execute).not.toHaveBeenCalled();
  });

  it('prevents cross-origin redirect handoffs', async () => {
    stubLuthSession('verified-luth-user');
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'createGoogleDriveAuthorizationRequest',
        input: { returnTo: 'https://attacker.example.invalid/callback' } }),
    }), { APP_URL: 'http://localhost:3000' });
    expect(response.status).toBe(400);
  });
});

describe('Workspace-root isolation and provider I/O through the actual Vite ingress', () => {
  it('uses only the persisted workspace connection and folder when writing', async () => {
    stubLuthSession('verified-luth-user');
    const workspace = { id: 'ws-a', storageProvider: 'google_drive',
      storageConnectionId: 'owned-connection', googleRootFolderId: 'root-a',
      localFolderKey: 'owner-app-workspace' };
    vi.spyOn(WorkspaceServiceFacade, 'execute')
      .mockResolvedValue({ workspaces: [workspace] } as never);
    const execute = vi.spyOn(StorageServiceFacade, 'execute')
      .mockResolvedValue({ success: true } as never);
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'writeWorkspaceStorageFile', input: {
        workspaceId: 'ws-a', connectionId: 'attacker-connection', rootFolderId: 'attacker-root',
        folderPrefix: 'attacker-prefix', relativePath: 'song.json', content: '{}',
      } }),
    }));
    expect(response.status).toBe(200);
    expect(execute).toHaveBeenCalledWith('writeWorkspaceStorageFile', {
      workspaceId: 'ws-a', relativePath: 'song.json', content: '{}',
      connectionId: 'owned-connection', rootFolderId: 'root-a',
      folderPrefix: 'owner-app-workspace', userId: 'verified-luth-user',
      env: { APP_URL: 'http://localhost:3000', WORKSPACE_APP_ID: 'my-app' },
    });
  });

  it('rejects a workspace belonging to a different Luth owner without provider I/O', async () => {
    stubLuthSession('verified-luth-user');
    vi.spyOn(WorkspaceServiceFacade, 'execute').mockResolvedValue({ workspaces: [] } as never);
    const execute = vi.spyOn(StorageServiceFacade, 'execute');
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'readWorkspaceStorageFile', input: {
        workspaceId: 'someone-elses-workspace', relativePath: 'private.json',
      } }),
    }));
    expect(response.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it('denies path traversal before invoking Kloks provider storage', async () => {
    stubLuthSession('verified-luth-user');
    vi.spyOn(WorkspaceServiceFacade, 'execute').mockResolvedValue({ workspaces: [{
      id: 'ws-a', storageProvider: 'google_drive', storageConnectionId: 'owned',
      googleRootFolderId: 'root-a', localFolderKey: 'local-a',
    }] } as never);
    const execute = vi.spyOn(StorageServiceFacade, 'execute');
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'readWorkspaceStorageFile', input: {
        workspaceId: 'ws-a', relativePath: '../private.json',
      } }),
    }));
    expect(response.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it('forwards canonical provider capabilities from Kloks', async () => {
    stubLuthSession('verified-luth-user');
    vi.spyOn(StorageServiceFacade, 'execute').mockResolvedValue({
      providers: [{ id: 'google_drive', available: true }, { id: 'backblaze_b2', available: true }],
    } as never);
    const response = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'getProviderCapabilities', input: {} }),
    }));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.providers[0].available).toBe(true);
    expect(data.providers[1].available).toBe(true);
  });
});


describe('portable binary cache gateway with mocked canonical Kloks', () => {
  it('transports a remote binary file through same-origin JSON safely', async () => {
    stubLuthSession('verified-luth-user');
    vi.spyOn(WorkspaceServiceFacade, 'execute').mockResolvedValue({ workspaces: [{
      id: 'ws-a', storageProvider: 'google_drive', storageConnectionId: 'conn',
      googleRootFolderId: 'root', localFolderKey: 'local',
    }] } as never);
    const execute = vi.spyOn(StorageServiceFacade, 'execute')
      .mockResolvedValueOnce(new Uint8Array([0, 127, 128, 255]) as never)
      .mockResolvedValueOnce({ success: true } as never);
    const get = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({operation: 'readWorkspaceStorageFile',input: { workspaceId:'ws-a', relativePath:'audio/test.bin' } }),
    }));
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ found: true, contentBase64: 'AH+A/w==' });
    const post = await fetchHandler(new Request('http://localhost:3000/api/auth/storage/invoke', {
      method: 'POST', headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({operation: 'writeWorkspaceStorageFile',input: {
        workspaceId: 'ws-a', relativePath:'audio/test.bin', contentBase64: 'AH+A/w==',
      }}),
    }));
    expect(post.status).toBe(200);
    const written = execute.mock.calls[1][1] as { content: Uint8Array };
    expect(Array.from(written.content)).toEqual([0,127,128,255]);
  });
});
