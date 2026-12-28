import type { DataAdapter } from 'obsidian';
import type { BinarySource } from './drive-transfer';
import { assertLocalUnchanged, LOCAL_READ_CHUNK_SIZE, readLocalChunks, Snapshot } from './local-files';
import { MAX_TRANSFER_CHUNK_BYTES } from './transfer-settings';

export interface StagedFile {
  path: string;
  install(target: string, expected: Snapshot): Promise<void>;
  dispose(): Promise<void>;
}

/** Obsidian's mobile adapter (checked in 1.15) writes data this large as a series of 1 MiB appends. */
const ADAPTER_SINGLE_WRITE_BYTES = 5 * 1024 * 1024;

interface NativeFilesystem { writeFile(options: { directory: unknown; path: string; data: string }): Promise<unknown> }
/** The Capacitor Filesystem plugin Obsidian's mobile app registers, if present. */
function nativeFilesystem(): NativeFilesystem | null {
  const cap = (window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor;
  const fs = cap?.Plugins?.Filesystem as Partial<NativeFilesystem> | undefined;
  return fs && typeof fs.writeFile === 'function' ? fs as NativeFilesystem : null;
}

/** Base64 without building one huge intermediate string of characters. */
export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const step = 3 * 16384; // a multiple of 3, so the pieces join into valid base64
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    let binary = '';
    for (let j = 0; j < slice.length; j += 8192) binary += String.fromCharCode(...slice.subarray(j, j + 8192));
    parts.push(btoa(binary));
  }
  return parts.join('');
}

/** Largest file staged in one write once appending has proven unreliable on this device. */
export const WHOLE_FILE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Remembered on this device (not in the vault) once appendBinary has produced a wrong file size. */
const APPEND_UNRELIABLE_KEY = 'gsync:append-unreliable';
function remembered(): boolean {
  try { return window.localStorage.getItem(APPEND_UNRELIABLE_KEY) === '1'; } catch { return false; }
}
let appendUnreliable = remembered();
function markAppendUnreliable(): void {
  appendUnreliable = true;
  try { window.localStorage.setItem(APPEND_UNRELIABLE_KEY, '1'); } catch { /* memory only */ }
}
/** For tests. */
export const resetAppendCheck = () => {
  appendUnreliable = false;
  try { window.localStorage.removeItem(APPEND_UNRELIABLE_KEY); } catch { /* none */ }
};

/** appendBinary finished but the staged file has the wrong size (GitHub issue #5). */
export class AppendMismatchError extends Error {
  constructor(readonly expected: number, readonly actual: number | undefined, readonly chunk: number, readonly chunkBytes: number) {
    super(`Incomplete staged file: expected ${expected} bytes after chunk ${chunk} (${chunkBytes} bytes), device reports ${actual ?? 'no file'}`);
  }
}

/**
 * Invisible format characters (Unicode category Cf), such as the zero width joiner inside
 * composite emoji. Installing a file with adapter.copy dropped U+200D from its name on Android
 * (GitHub issue #14), while writing it through the vault keeps the name.
 */
export const hasFormatCharacters = (path: string) => /\p{Cf}/u.test(path);

/** Writes a whole file through the vault API (vault.createBinary or vault.modifyBinary). */
export type VaultWrite = (path: string, data: ArrayBuffer) => Promise<void>;

/** Only public adapter APIs. Staging files stay under the excluded config directory. */
export class AndroidFiles {
  private root: string;
  readonly blockedPaths = new Set<string>();
  /**
   * `vaultWrite` installs files whose path has invisible format characters (see
   * hasFormatCharacters) and that are small enough for one native write.
   */
  constructor(private adapter: DataAdapter, configDir: string, private vaultWrite?: VaultWrite) {
    this.root = `${configDir}/plugins/gsync/transfers`;
    if (typeof adapter.appendBinary !== 'function') throw new Error('Android streaming requires Obsidian 1.12.3 or later');
  }
  assertUnchanged(path: string, expected: Snapshot): Promise<void> {
    return assertLocalUnchanged(this.adapter, path, expected);
  }
  private async mkdir(path: string): Promise<void> {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (!await this.adapter.exists(prefix)) await this.adapter.mkdir(prefix);
    }
  }
  private async checkedCopy(source: string, target: string): Promise<void> {
    const before = await this.adapter.stat(source);
    if (!before || before.type !== 'file') throw new Error('Copy source missing');
    await this.adapter.copy(source, target);
    if ((await this.adapter.stat(target))?.size !== before.size) throw new Error('Incomplete native file copy');
    await this.assertUnchanged(source, before);
  }
  readChunks(path: string, chunkSize = LOCAL_READ_CHUNK_SIZE): AsyncGenerator<ArrayBuffer> {
    return readLocalChunks(this.adapter, path, chunkSize);
  }
  async equal(a: string, b: string): Promise<boolean> {
    const sa = await this.adapter.stat(a), sb = await this.adapter.stat(b);
    if (!sa || !sb) throw new Error('File missing during comparison');
    if (sa.size !== sb.size) return false;
    const right = this.readChunks(b)[Symbol.asyncIterator]();
    try {
      for await (const left of this.readChunks(a)) {
        const next = await right.next();
        if (next.done || left.byteLength !== next.value.byteLength) return false;
        const x = new Uint8Array(left), y = new Uint8Array(next.value);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      }
      return (await right.next()).done === true;
    } finally {
      await right.return?.(undefined);
    }
  }
  /**
   * Download into a private staging file. Normally each chunk is appended as it arrives, so
   * memory use stays at one chunk. Some Android devices report a wrong size after appendBinary
   * (GitHub issue #5); when that happens and `again` can restart the download, GSync switches to
   * writing whole files (up to WHOLE_FILE_LIMIT_BYTES) on this device from then on.
   */
  async stage(chunks: BinarySource, again?: () => BinarySource): Promise<StagedFile> {
    if (!appendUnreliable) {
      try {
        return await this.stageWith(chunks, false);
      } catch (e) {
        if (!(e instanceof AppendMismatchError) || !again) throw e;
        markAppendUnreliable();
        console.warn(`GSync: ${e.message}. Switching to whole-file writes on this device.`);
        chunks = again();
      }
    }
    return this.stageWith(chunks, true);
  }
  /** stat() can lag behind a write on some devices: re-check briefly before calling it a mismatch. */
  private async settledSize(path: string, expected: number): Promise<number | undefined> {
    let size: number | undefined;
    for (let attempt = 0; ; attempt++) {
      size = (await this.adapter.stat(path))?.size;
      if (size === expected || attempt === 5) return size;
      await new Promise(r => window.setTimeout(r, 40 * 2 ** attempt));
    }
  }
  /**
   * Write a whole file in one native call. Obsidian's mobile adapter turns writeBinary of
   * ADAPTER_SINGLE_WRITE_BYTES or more into 1 MiB native appends, and on devices where appending
   * is broken (GitHub issue #5: only the first MiB lands) that loses data. Returns true when the
   * direct native write was used.
   */
  private async writeWhole(path: string, data: Uint8Array<ArrayBuffer>): Promise<boolean> {
    const internals = this.adapter as unknown as { fs?: { dir?: unknown }; getFullPath?: (p: string) => string };
    const native = nativeFilesystem();
    if (data.byteLength >= ADAPTER_SINGLE_WRITE_BYTES && native && internals.fs?.dir !== undefined && typeof internals.getFullPath === 'function') {
      await native.writeFile({ directory: internals.fs.dir, path: internals.getFullPath(path), data: toBase64(data) });
      return true;
    }
    await this.adapter.writeBinary(path, data.buffer);
    return false;
  }
  private async stageWith(chunks: BinarySource, whole: boolean): Promise<StagedFile> {
    const dir = `${this.root}/transfer-${crypto.randomUUID()}`;
    await this.mkdir(dir);
    const path = `${dir}/data`, backup = `${dir}/original`, journal = `${dir}/journal.json`;
    try {
      let size = 0, count = 0;
      if (whole) {
        // One write per file: costs memory, so only for files up to WHOLE_FILE_LIMIT_BYTES.
        const parts: ArrayBuffer[] = [];
        for await (const chunk of chunks) {
          if (chunk.byteLength > MAX_TRANSFER_CHUNK_BYTES) throw new Error('Oversized download chunk');
          size += chunk.byteLength;
          if (size > WHOLE_FILE_LIMIT_BYTES) throw new Error(`File is larger than ${WHOLE_FILE_LIMIT_BYTES / 1048576} MiB, ` +
            'the most this device can sync because its storage reports wrong sizes for appended files (see GSync issue #5)');
          parts.push(chunk);
        }
        const data = new Uint8Array(size);
        let offset = 0;
        for (const part of parts.splice(0)) { data.set(new Uint8Array(part), offset); offset += part.byteLength; }
        const native = await this.writeWhole(path, data);
        const actual = await this.settledSize(path, size);
        if (actual !== size) throw new Error(`Incomplete staged file: wrote ${size} bytes${native ? ' in one native write' : ''}, device reports ${actual ?? 'no file'}`);
      } else {
        await this.adapter.writeBinary(path, new ArrayBuffer(0));
        for await (const chunk of chunks) {
          if (chunk.byteLength > MAX_TRANSFER_CHUNK_BYTES) throw new Error('Oversized download chunk');
          await this.adapter.appendBinary(path, chunk);
          size += chunk.byteLength;
          count++;
          const actual = await this.settledSize(path, size);
          if (actual !== size) throw new AppendMismatchError(size, actual, count, chunk.byteLength);
        }
      }
    } catch (e) {
      await this.adapter.rmdir(dir, true).catch(() => undefined);
      throw e;
    }
    return {
      path,
      dispose: async () => {
        // A journal belongs to recovery, not routine temporary-file cleanup.
        if (await this.adapter.exists(dir) && !await this.adapter.exists(journal) && !await this.adapter.exists(`${dir}/recovered.json`)) await this.adapter.rmdir(dir, true);
      },
      install: async (target, expected) => {
        await this.assertUnchanged(target, expected);
        const stagedSize = (await this.adapter.stat(path))?.size;
        if (this.vaultWrite && hasFormatCharacters(target) && stagedSize !== undefined && stagedSize < ADAPTER_SINGLE_WRITE_BYTES) {
          // Issue #14: adapter.copy loses characters such as U+200D from the name. Below
          // ADAPTER_SINGLE_WRITE_BYTES the vault writes the file in one native call, the same way
          // Obsidian saves a note, so it needs no journal and no append.
          const data = await this.adapter.readBinary(path);
          if (data.byteLength !== stagedSize) throw new Error('Incomplete staged file');
          await this.assertUnchanged(target, expected);
          await this.vaultWrite(target, data);
          if ((await this.settledSize(target, stagedSize)) !== stagedSize) throw new Error('Incomplete installed file');
          await this.adapter.rmdir(dir, true).catch(() => undefined);
          return;
        }
        const parent = target.split('/').slice(0, -1).join('/');
        if (parent) await this.mkdir(parent);
        // Copying preserves the visible TFile identity; renaming it into a hidden
        // directory would emit a user-visible rename and break Vault's cache.
        if (expected) {
          await this.checkedCopy(target, backup);
          if ((await this.adapter.stat(backup))?.size !== expected.size) throw new Error('Incomplete backup');
          await this.assertUnchanged(target, expected);
        }
        const pending = `${dir}/journal.pending`;
        await this.adapter.write(pending, JSON.stringify({ target, hadOriginal: expected !== null }));
        await this.adapter.rename(pending, journal);
        try { await this.assertUnchanged(target, expected); }
        catch (e) { await this.adapter.remove(journal); throw e; }
        // On Android adapter.copy is native and reconciles the target after copying.
        // It is not atomic: the journal allows recovery of an interrupted copy.
        try {
          await this.checkedCopy(path, target);
          if ((await this.adapter.stat(target))?.size !== (await this.adapter.stat(path))?.size) throw new Error('Incomplete installed file');
          await this.adapter.remove(journal);
        } catch (e) {
          // Best-effort immediate rollback; a failed rollback keeps the journal.
          await this.recover();
          throw e;
        }
        // A complete replacement is durable; failed cleanup is handled on next run.
        await this.adapter.rmdir(dir, true).catch(() => undefined);
      },
    };
  }
  async recover(): Promise<string[]> {
    const warnings: string[] = [];
    if (!await this.adapter.exists(this.root)) return warnings;
    for (const dir of (await this.adapter.list(this.root)).folders) {
      if (!dir.startsWith(`${this.root}/transfer-`) || dir.slice(this.root.length + 1).includes('/')) continue;
      const journal = `${dir}/journal.json`, backup = `${dir}/original`;
      if (await this.adapter.exists(journal)) {
        let recoveryTarget: string | undefined;
        try {
          const entry: unknown = JSON.parse(await this.adapter.read(journal));
          if (!entry || typeof entry !== 'object' || !('target' in entry) || typeof entry.target !== 'string' ||
            !('hadOriginal' in entry) || typeof entry.hadOriginal !== 'boolean') throw new Error('Invalid recovery journal');
          const target = entry.target;
          recoveryTarget = target;
          if (!target || target.includes("\\") || target.split('/').some(p => !p || p.startsWith('.'))) throw new Error('Invalid recovery path');
          if (entry.hadOriginal && !await this.adapter.exists(backup)) throw new Error('Recovery backup missing');
          // Preserve even an incomplete destination: it may contain edits made
          // after the crash, including edits between repeated recovery attempts.
          let retained = `${dir}/retained-target`;
          if (await this.adapter.exists(retained)) retained += `-${crypto.randomUUID()}`;
          if (await this.adapter.exists(target)) {
            const pending = `${dir}/retained-${crypto.randomUUID()}.pending`;
            await this.checkedCopy(target, pending);
            await this.adapter.rename(pending, retained);
          }
          if (entry.hadOriginal) await this.checkedCopy(backup, target);
          else if (await this.adapter.exists(target)) await this.adapter.remove(target);
          await this.adapter.write(`${dir}/recovered.json`, JSON.stringify({ target }));
          await this.adapter.remove(journal);
          this.blockedPaths.delete(target);
          warnings.push(`Interrupted transfer recovered; copies retained at ${dir}`);
          continue;
        } catch {
          if (recoveryTarget) this.blockedPaths.add(recoveryTarget);
          // Never delete a directory whose journal cannot be interpreted.
          warnings.push(`Transfer recovery needs attention; copies preserved at ${dir}`);
          continue;
        }
      }
      if (!await this.adapter.exists(`${dir}/recovered.json`)) await this.adapter.rmdir(dir, true);
    }
    return warnings;
  }
}
