import { luthFetch } from './luthAuthClient.js';

export interface WorkspaceStorageFileEntry {
  fileName: string;
  sizeBytes?: number;
  uploadTimestamp?: number;
}

export interface WorkspaceStorageClient {
  listFiles(workspaceId: string, subPrefix?: string): Promise<WorkspaceStorageFileEntry[]>;
  readBytes(workspaceId: string, relativePath: string): Promise<Uint8Array | null>;
  readText(workspaceId: string, relativePath: string): Promise<string | null>;
  readJson<T = unknown>(workspaceId: string, relativePath: string): Promise<T | null>;
  writeBytes(workspaceId: string, relativePath: string, content: Uint8Array, contentType?: string): Promise<void>;
  writeText(workspaceId: string, relativePath: string, content: string, contentType?: string): Promise<void>;
  writeJson(workspaceId: string, relativePath: string, value: unknown): Promise<void>;
  deleteFile(workspaceId: string, relativePath: string): Promise<boolean>;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let index = 0; index < bytes.length; index += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
  }
  return btoa(chunks.join(''));
}

function base64ToBytes(value: string): Uint8Array {
  const decoded = atob(value);
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

/**
 * Uniform top-level client API for workspace storage across all Skipo apps.
 * Works identically for Google Drive, Backblaze B2, and future Kloks providers.
 */
export function createWorkspaceStorageClient(
  request: typeof luthFetch = luthFetch,
): WorkspaceStorageClient {
  async function invoke<T = unknown>(operation: string, input: Record<string, unknown>): Promise<T> {
    const response = await request('/api/auth/storage/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation, input }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success === false) {
      throw new Error(String(payload?.error || `Workspace storage ${operation} failed (HTTP ${response.status}).`));
    }
    return payload as T;
  }

  return {
    async listFiles(workspaceId, subPrefix = '') {
      const result = await invoke<WorkspaceStorageFileEntry[] | { files?: WorkspaceStorageFileEntry[] }>(
        'listWorkspaceStorageFiles',
        { workspaceId, ...(subPrefix ? { subPrefix } : {}) },
      );
      return Array.isArray(result) ? result : Array.isArray(result?.files) ? result.files : [];
    },

    async readBytes(workspaceId, relativePath) {
      const result = await invoke<{ found?: boolean; contentBase64?: string }>(
        'readWorkspaceStorageFile',
        { workspaceId, relativePath },
      );
      if (!result?.found || typeof result.contentBase64 !== 'string') return null;
      return base64ToBytes(result.contentBase64);
    },

    async readText(workspaceId, relativePath) {
      const bytes = await this.readBytes(workspaceId, relativePath);
      return bytes == null ? null : new TextDecoder().decode(bytes);
    },

    async readJson<T = unknown>(workspaceId, relativePath) {
      const text = await this.readText(workspaceId, relativePath);
      return text == null ? null : JSON.parse(text) as T;
    },

    async writeBytes(workspaceId, relativePath, content, contentType = 'application/octet-stream') {
      await invoke('writeWorkspaceStorageFile', {
        workspaceId,
        relativePath,
        contentBase64: bytesToBase64(content),
        contentType,
      });
    },

    async writeText(workspaceId, relativePath, content, contentType = 'text/plain; charset=utf-8') {
      await this.writeBytes(workspaceId, relativePath, new TextEncoder().encode(content), contentType);
    },

    async writeJson(workspaceId, relativePath, value) {
      await this.writeText(workspaceId, relativePath, JSON.stringify(value), 'application/json');
    },

    async deleteFile(workspaceId, relativePath) {
      const result = await invoke<boolean | { deleted?: boolean }>('deleteWorkspaceStorageFile', {
        workspaceId,
        relativePath,
      });
      return typeof result === 'boolean' ? result : Boolean(result?.deleted ?? true);
    },
  };
}

export const workspaceStorage = createWorkspaceStorageClient();
