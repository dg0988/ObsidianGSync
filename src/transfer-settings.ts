/** Supported Android request sizes; local comparison keeps its own 1 MiB blocks. */
export const TRANSFER_CHUNK_OPTIONS_MIB = [1, 2, 4, 8, 16] as const;
export const DEFAULT_TRANSFER_CHUNK_MIB = 16; // the size validated on an Android device
export const MAX_TRANSFER_CHUNK_BYTES = 16 * 1024 * 1024;
export function normalizeTransferChunkSizeMiB(value: unknown): number {
  return typeof value === 'number' && TRANSFER_CHUNK_OPTIONS_MIB.some(size => size === value)
    ? value : DEFAULT_TRANSFER_CHUNK_MIB;
}
export function transferChunkBytes(value: unknown): number {
  return normalizeTransferChunkSizeMiB(value) * 1024 * 1024;
}
export function assertTransferChunkBytes(bytes: number): void {
  if (!TRANSFER_CHUNK_OPTIONS_MIB.some(size => size * 1024 * 1024 === bytes)) {
    throw new Error('Unsupported transfer chunk size');
  }
}

/** Files synced at the same time with the setting on Auto (0): desktop, then iPhone/iPad. */
export const DEFAULT_FILES_AT_ONCE = 4;
export const MOBILE_FILES_AT_ONCE = 2;
export const MAX_FILES_AT_ONCE = 8;

/**
 * The "Files at once" setting as a usable number, 1 to 8. 0 or missing means Auto: 4 on desktop,
 * 2 on iPhone/iPad, where several large files in memory at once could crash the app.
 */
export function filesAtOnce(value: unknown, mobile = false): number {
  const n = Math.floor(Number(value ?? 0));
  if (!Number.isFinite(n) || n <= 0) return mobile ? MOBILE_FILES_AT_ONCE : DEFAULT_FILES_AT_ONCE;
  return Math.min(MAX_FILES_AT_ONCE, n);
}
