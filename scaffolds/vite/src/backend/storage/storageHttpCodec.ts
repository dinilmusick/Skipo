/** Portable JSON byte envelope for the narrow Kloks workspace file gateway.
 * Provider implementation and credentials remain strictly inside Kloks. */
export function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let index = 0; index < bytes.length; index += 8192)
    chunks.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
  return btoa(chunks.join(''));
}
export function fromBase64(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new Error('Invalid canonical file upload encoding.');
  const data = atob(value);
  return Uint8Array.from(data, char => char.charCodeAt(0));
}
export function decodeStorageRequest(operation: string, input: unknown): unknown {
  if (operation !== 'writeWorkspaceStorageFile' || !input || typeof input !== 'object')
    return input;
  const values = input as Record<string, unknown>;
  if (values.contentBase64 === undefined) return input;
  if (typeof values.contentBase64 !== 'string' || values.content !== undefined)
    throw new Error('Canonical file upload must contain exactly one supported content representation.');
  const { contentBase64, ...rest } = values;
  return { ...rest, content: fromBase64(contentBase64) };
}
export function encodeStorageResponse(operation: string, result: unknown): unknown {
  if (operation !== 'readWorkspaceStorageFile') return result;
  if (result == null) return { found: false };
  if (!(result instanceof Uint8Array))
    throw new Error('Canonical file service returned an unsupported binary response.');
  return { found: true, contentBase64: toBase64(result) };
}
