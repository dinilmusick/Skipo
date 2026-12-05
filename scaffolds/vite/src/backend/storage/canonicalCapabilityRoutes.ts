import { StorageServiceFacade, WorkspaceServiceFacade } from '@ultrst-armada/kloks/backend/krnl-services';
import { appId, workspaceEnvironment } from '../ecosystem/appIdentity_Pure.js';

/** Kloks owns storage and connection I/O; only these narrow operations cross the app boundary. */
export const BROWSER_STORAGE_OPERATIONS = Object.freeze([
  'getProviderCapabilities',
  'getConnections',
  'testBackblazeCredentials',
  'createBackblazeConnection',
  'listBackblazeConnectionBuckets',
  'listGoogleDriveFolders',
  'createGoogleDriveFolder',
  'renameGoogleDriveFolder',
  'selectGoogleDriveRootFolder',
  'getGoogleDriveAccountIdentity',
  'testGoogleDriveConnection',
  'listWorkspaceStorageFiles',
  'readWorkspaceStorageFile',
  'writeWorkspaceStorageFile',
  'deleteWorkspaceStorageFile',
] as const);

const FILE_OPERATIONS = new Set<string>([
  'listWorkspaceStorageFiles', 'readWorkspaceStorageFile',
  'writeWorkspaceStorageFile', 'deleteWorkspaceStorageFile',
]);
const CLOUD_PROVIDERS = new Set(['google_drive', 'backblaze_b2']);
const providers = new Set(['local_fs', ...CLOUD_PROVIDERS]);

type WorkspaceRow = Record<string, unknown> & { id: string };
type BrokerResult = { authorizationUrl: string };
type BrokerCapability = {
  requestAuthorization: (input: Readonly<{
    verifiedUserId: string; applicationId: string; returnTo: string;
  }>) => Promise<BrokerResult>;
};

/** This is a server-injected service capability, never an application environment variable.
 * Its implementation lives at the system-owned Kloks/Luth broker, not in Skipo. */
export function getCanonicalStorageBroker(env?: Record<string, unknown>): BrokerCapability | null {
  const value = env?.CANONICAL_STORAGE_BROKER;
  if (!value || typeof value !== 'object' ||
      typeof (value as BrokerCapability).requestAuthorization !== 'function') return null;
  return value as BrokerCapability;
}

export async function listWorkspaces(userId: string, env?: Record<string, unknown>) {
  if (!userId) throw new Error('Verified Luth identity required.');
  return WorkspaceServiceFacade.execute('listWorkspaces', { userId, env: workspaceEnvironment(env) });
}

export async function createWorkspace(userId: string, workspace: unknown, env?: Record<string, unknown>) {
  if (!userId) throw new Error('Verified Luth identity required.');
  if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace) ||
      typeof (workspace as { name?: unknown }).name !== 'string' ||
      !(workspace as { name: string }).name.trim()) {
    throw new Error('Workspace name is required.');
  }
  const input = workspace as Record<string, unknown>;
  const storage = input.storage && typeof input.storage === 'object' && !Array.isArray(input.storage)
    ? input.storage as Record<string, unknown> : {};
  const provider = String(input.storageProvider || storage.provider || 'local_fs');
  if (!providers.has(provider)) throw new Error('Unsupported workspace provider.');
  const connectionId = String(input.storageConnectionId || storage.connectionId || '').trim();
  if (CLOUD_PROVIDERS.has(provider) && !connectionId) throw new Error('An owned provider connection is required.');
  const root = String(input.googleRootFolderId || storage.googleRootFolderId || '').trim();
  if (provider === 'google_drive' && !root) throw new Error('A workspace-specific Google Drive folder is required.');
  const optional = (value: unknown, limit = 1024): string | undefined =>
    typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : undefined;
  const publicFields: Record<string, unknown> = {};
  const publicStorage: Record<string, unknown> = { provider };
  for (const key of ['localFolderName', 'localFolderKey', 'b2BucketName', 'googleEmail', 'googleRootFolderName'] as const) {
    const value = optional(input[key] ?? storage[key]);
    if (value) {
      publicFields[key] = value;
      publicStorage[key] = value;
    }
  }
  const description = optional(input.description ?? storage.description);
  if (description) publicFields.description = description;
  if (connectionId) publicStorage.connectionId = connectionId;
  if (provider === 'google_drive') {
    publicStorage.googleRootFolderId = root;
    publicFields.googleRootFolderId = root;
  }
  return WorkspaceServiceFacade.execute('createWorkspace', {
    userId,
    workspace: {
      name: (input.name as string).trim(),
      ...publicFields,
      storage: publicStorage,
      storageProvider: provider,
      ...(connectionId ? { storageConnectionId: connectionId } : {}),
    },
    env: workspaceEnvironment(env),
  });
}

export async function deleteWorkspace(userId: string, workspaceId: string, env?: Record<string, unknown>) {
  if (!userId) throw new Error('Verified Luth identity required.');
  if (!workspaceId || !workspaceId.trim()) throw new Error('Workspace identity is required.');
  return WorkspaceServiceFacade.execute('deleteWorkspace', {
    userId,
    workspaceId: workspaceId.trim(),
    env: workspaceEnvironment(env),
  });
}

function validRelativePath(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !value.startsWith('/') && !value.includes('\\') &&
    value.split('/').every(part => !!part && part !== '.' && part !== '..' && !part.includes('\0'));
}

async function scopedFileInput(
  userId: string, input: Record<string, unknown>, env?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspaceId = input.workspaceId;
  if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('Workspace identity is required.');
  const rows = await listWorkspaces(userId, env) as { workspaces?: unknown[] };
  if (!Array.isArray(rows?.workspaces)) throw new Error('Canonical workspace directory is unavailable.');
  const owned = rows.workspaces.find(value =>
    !!value && typeof value === 'object' && (value as WorkspaceRow).id === workspaceId,
  ) as WorkspaceRow | undefined;
  if (!owned) throw new Error('Workspace does not belong to the verified Luth user and application.');
  const provider = String(owned.storageProvider || 'local_fs');
  if (!CLOUD_PROVIDERS.has(provider)) {
    throw new Error('Local workspaces use the Kloks local cache, not the remote provider gateway.');
  }
  const connectionId = String(owned.storageConnectionId || '');
  if (!connectionId) throw new Error('Workspace provider association is missing.');
  const folderPrefix = String(owned.localFolderKey || '');
  if (!folderPrefix || folderPrefix.includes('/') || folderPrefix === '..') {
    throw new Error('Workspace storage prefix is invalid.');
  }
  const { userId: _user, env: _env, connectionId: _connection, folderPrefix: _prefix,
    rootFolderId: _root, bucketName: _bucket, storageProvider: _provider,
    workspace: _workspace, ...rest } = input;
  if (rest.relativePath !== undefined && !validRelativePath(rest.relativePath)) {
    throw new Error('Unsafe workspace-relative file path.');
  }
  if (rest.subPrefix !== undefined && rest.subPrefix !== '' && !validRelativePath(rest.subPrefix)) {
    throw new Error('Unsafe workspace-relative directory path.');
  }
  if (provider === 'google_drive' && !owned.googleRootFolderId) {
    throw new Error('Persisted Google Drive workspace root is missing.');
  }
  return {
    ...rest, connectionId, folderPrefix,
    ...(provider === 'google_drive'
      ? { rootFolderId: String(owned.googleRootFolderId) }
      : { bucketName: String(owned.b2BucketName || '') }),
  };
}

/** The broker is system-owned. Neither Google SDKs nor code/token exchange run in an app. */
export async function startGoogleDriveAuthorization(
  userId: string, returnTo: string, env?: Record<string, unknown>, requestOrigin?: string,
): Promise<BrokerResult> {
  if (!userId) throw new Error('Verified Luth identity required.');
  const broker = getCanonicalStorageBroker(env);
  if (!broker) throw new Error('CANONICAL_GOOGLE_DRIVE_BROKER_UNAVAILABLE');
  const destination = new URL(returnTo);
  const loopbackDestination = ['localhost', '127.0.0.1', '[::1]'].includes(destination.hostname);
  if ((requestOrigin && destination.origin !== new URL(requestOrigin).origin) ||
      destination.username || destination.password || destination.hash ||
      !['https:', 'http:'].includes(destination.protocol) ||
      (destination.protocol === 'http:' && !loopbackDestination)) {
    throw new Error('OAuth return URI must belong to the authenticated application.');
  }
  const result = await broker.requestAuthorization({
    verifiedUserId: userId, applicationId: appId, returnTo: destination.toString(),
  });
  const url = new URL(result.authorizationUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.pathname !== '/api/storage/connections/google/start') {
    throw new Error('Canonical broker returned an invalid authorization handoff.');
  }
  return { authorizationUrl: url.toString() };
}

export async function invokeStorage(
  userId: string, operation: string, input: unknown, env?: Record<string, unknown>,
) {
  if (!userId) throw new Error('Verified Luth identity required.');
  if (!(BROWSER_STORAGE_OPERATIONS as readonly string[]).includes(operation)) {
    throw new Error('Storage operation is not available to browsers.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Storage operation input must be an object.');
  }
  const { userId: _callerId, env: _callerEnv, ...safe } = input as Record<string, unknown>;
  const scope = FILE_OPERATIONS.has(operation) ? await scopedFileInput(userId, safe, env) : safe;
  return StorageServiceFacade.execute(operation, {
    ...scope, userId, env: workspaceEnvironment(env),
  });
}

/** Resolve an owned workspace record for the verified Luth user and application. */
export async function getOwnedWorkspace(
  userId: string, workspaceId: string, env?: Record<string, unknown>,
): Promise<WorkspaceRow | null> {
  if (!userId || !workspaceId) return null;
  const rows = await listWorkspaces(userId, env) as { workspaces?: unknown[] };
  if (!Array.isArray(rows?.workspaces)) return null;
  const match = rows.workspaces.find(value =>
    !!value && typeof value === 'object' && (value as WorkspaceRow).id === workspaceId,
  );
  return (match as WorkspaceRow | undefined) ?? null;
}

/** Provider-agnostic workspace file API (Google Drive, Backblaze B2, and future Kloks providers). */
export async function listWorkspaceFiles(
  userId: string, workspaceId: string, subPrefix = '', env?: Record<string, unknown>,
) {
  return invokeStorage(userId, 'listWorkspaceStorageFiles', {
    workspaceId,
    ...(subPrefix ? { subPrefix } : {}),
  }, env);
}

export async function readWorkspaceFile(
  userId: string, workspaceId: string, relativePath: string, env?: Record<string, unknown>,
): Promise<Uint8Array | null> {
  const result = await invokeStorage(userId, 'readWorkspaceStorageFile', { workspaceId, relativePath }, env);
  if (result == null) return null;
  if (result instanceof Uint8Array) return result;
  if (typeof result === 'string') return new TextEncoder().encode(result);
  throw new Error('Canonical workspace storage returned an unsupported file payload.');
}

export async function readWorkspaceTextFile(
  userId: string, workspaceId: string, relativePath: string, env?: Record<string, unknown>,
): Promise<string | null> {
  const bytes = await readWorkspaceFile(userId, workspaceId, relativePath, env);
  return bytes == null ? null : new TextDecoder().decode(bytes);
}

export async function writeWorkspaceFile(
  userId: string,
  workspaceId: string,
  relativePath: string,
  content: string | Uint8Array,
  contentType = 'application/octet-stream',
  env?: Record<string, unknown>,
) {
  return invokeStorage(userId, 'writeWorkspaceStorageFile', {
    workspaceId,
    relativePath,
    content,
    contentType,
  }, env);
}

export async function deleteWorkspaceFile(
  userId: string, workspaceId: string, relativePath: string, env?: Record<string, unknown>,
) {
  return invokeStorage(userId, 'deleteWorkspaceStorageFile', { workspaceId, relativePath }, env);
}
