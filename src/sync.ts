import { App, TFile, Platform } from "obsidian";
import { DriveClient, RemoteFile, RemoteTree } from "./drive";
import { GSyncSettings } from "./settings";
import type { TransferProgress } from "./progress";
import { AndroidFiles } from "./android-files";
import { transferChunkBytes } from "./transfer-settings";
import { assertLocalUnchanged, sameStat, Snapshot } from "./local-files";
import { hashLocalFile, validSha256 } from "./checksum";
import { sameRemoteVersion } from "./remote-metadata";
import { driveTimeToMs, msToDriveTime } from "./modified-time";

/** What both sides looked like the last time this path was in sync. */
export interface SyncRecord {
  remoteId: string;
  remoteRev: string;
  localMtime: number;
  localSize: number;
  /**
   * Drive's modifiedTime at that moment. Lets a later sync see that only the time changed
   * (same bytes, so the same md5). Missing in records saved by older versions.
   */
  remoteTime?: string;
}
export type SyncState = Record<string, SyncRecord>;

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  /** Files whose contents matched Drive and only took Drive's modified time. */
  retimed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: string[];
  errors: string[];
  warnings: string[];
  skipped: string[];
  /** Local edits/new files in read-only folders that were not uploaded. */
  readOnlyKept: string[];
}

/** One vault folder <-> one Drive folder. The main pair covers the whole vault (prefix ""). */
export interface SyncScope {
  /** Vault folder this pair covers ("" = whole vault). */
  localPrefix: string;
  /** Drive folder path, e.g. "Obsidian/Notes" or "Shared drives/Company/Notes". */
  remotePath: string;
  /** Vault folders handled by other pairs, which this pair must leave alone. */
  otherPrefixes: string[];
  /** The user can only view this Drive folder: never upload or delete there. */
  readOnly: boolean;
}

export interface SyncHooks {
  /** Persist state mid-sync so a crash doesn't lose finished work. */
  checkpoint: () => Promise<void>;
  transfer?: (progress: TransferProgress) => void;
  progress: (done: number, total: number, transferred: number) => void;
  /** While the Drive folder is being listed: folders listed so far and items found. */
  scanning?: (folders: number, items: number) => void;
}

const rev = (f: RemoteFile) => f.md5Checksum ?? f.modifiedTime;

/**
 * Files above this size keep their local time when only Drive's time changed: setting the time
 * means reading and rewriting the whole file, which is not worth it for large media.
 */
export const RETIME_MAX_BYTES = 32 * 1024 * 1024;

/** How far a file's time may differ from the time we just set and still count as ours. */
export const RETIME_TIME_SLACK_MS = 2000;

function parseExcludes(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

/**
 * Exclude rules, one per line (gitignore-like):
 * - `*.tmp`: any file whose name ends in .tmp
 * - `node_modules` or `node_modules/`: any file or folder with that name, at any depth, and everything inside it
 * - `Templates/Daily/` or `/Templates/`: that path from the vault (or folder pair) root, and everything inside it
 * Works for folder paths too: if a folder is excluded, so is everything in it, which lets the
 * Drive listing skip excluded folders without walking them.
 */
export function isExcluded(path: string, rules: string[], configDir: string): boolean {
  // Never touch the vault config folder (usually .obsidian, but user-configurable)
  // or any hidden file/folder (.trash, .git ...) on either side.
  if (configDir && (path === configDir || path.startsWith(configDir + "/"))) return true;
  const segments = path.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return true;
  return rules.some((r) => {
    if (r.startsWith("*.")) return path.toLowerCase().endsWith(r.slice(1).toLowerCase());
    const anchored = r.replace(/^\/+|\/+$/g, "");
    if (!anchored) return false;
    if (r.startsWith("/") || anchored.includes("/")) return path === anchored || path.startsWith(anchored + "/");
    return segments.includes(anchored);
  });
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function conflictPath(path: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const base = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  return `${dir}${base} (conflict ${stamp})${ext}`;
}

export function underPrefix(path: string, prefix: string): boolean {
  return !prefix || path === prefix || path.startsWith(prefix + "/");
}

export async function runSync(
  app: App,
  drive: DriveClient,
  settings: GSyncSettings,
  state: SyncState,
  hooks: SyncHooks,
  scope: SyncScope = { localPrefix: "", remotePath: settings.remoteFolder, otherPrefixes: [], readOnly: false }
): Promise<SyncResult> {
  const vault = app.vault;
  const res: SyncResult = { uploaded: 0, downloaded: 0, retimed: 0, deletedLocal: 0, deletedRemote: 0, conflicts: [], errors: [], warnings: [], skipped: [], readOnlyKept: [] };
  const prefix = scope.localPrefix.replace(/^\/+|\/+$/g, "");
  const inScope = (path: string) => underPrefix(path, prefix) && !scope.otherPrefixes.some((o) => o && underPrefix(path, o));
  /** Vault path -> path inside the Drive folder. */
  const toRemote = (path: string) => (prefix ? path.slice(prefix.length + 1) : path);
  const toVault = (rel: string) => (prefix ? (rel ? `${prefix}/${rel}` : prefix) : rel);
  const maxBytes = Math.max(0, settings.maxFileSizeMB) * 1024 * 1024;
  const rules = parseExcludes(settings.excludes);
  const configDir = vault.configDir;
  const android = Platform.isAndroidApp ? new AndroidFiles(vault.adapter, configDir) : null;
  if (android) res.warnings.push(...await android.recover());

  const rootId = await drive.ensureFolderPath(scope.remotePath);
  // Don't walk Drive folders this pair will never sync: excluded ones (node_modules/ ...) and
  // vault folders that belong to other pairs.
  const listed: RemoteTree = await drive.listTree(rootId, {
    skip: (rel) => {
      const path = toVault(rel);
      return isExcluded(path, rules, configDir) || !inScope(path);
    },
    progress: hooks.scanning,
  });
  res.warnings.push(...listed.warnings);
  // Re-key the Drive listing by vault path, so the rest of the engine works in vault paths.
  const tree: RemoteTree = { files: new Map(), folders: new Map(), warnings: listed.warnings };
  for (const [rel, f] of listed.files) tree.files.set(toVault(rel), f);
  for (const [rel, id] of listed.folders) tree.folders.set(toVault(rel), id);

  const local = new Map<string, TFile>();
  for (const f of vault.getFiles()) if (inScope(f.path) && !isExcluded(f.path, rules, configDir)) local.set(f.path, f);
  const remote = tree.files;

  // ---- helpers ------------------------------------------------------------
  const record = async (path: string, r: RemoteFile, expected?: Snapshot) => {
    const st = await vault.adapter.stat(path);
    if (expected !== undefined && !sameStat(expected, st)) throw new Error("Local file changed before recording sync; retry sync");
    if (!st) return;
    state[path] = { remoteId: r.id, remoteRev: rev(r), localMtime: st.mtime, localSize: st.size };
    if (r.modifiedTime) state[path].remoteTime = r.modifiedTime;
  };

  const ensureRemoteParent = async (path: string): Promise<string> => {
    const parts = toRemote(path).split("/").slice(0, -1);
    let cur = prefix;
    let parentId = tree.folders.get(prefix) as string;
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      let id = tree.folders.get(cur);
      if (!id) {
        id = await drive.createFolder(p, parentId);
        tree.folders.set(cur, id);
      }
      parentId = id;
    }
    return parentId;
  };

  const ensureLocalParent = async (path: string) => {
    const parts = path.split("/").slice(0, -1);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!vault.getAbstractFileByPath(cur)) await vault.createFolder(cur);
    }
  };

  /** Write a file. With `mtime`, the file keeps that modified time instead of "now". */
  const writeLocal = async (path: string, data: ArrayBuffer, mtime?: number) => {
    const options = mtime === undefined ? undefined : { mtime };
    const existing = vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) await vault.modifyBinary(existing, data, options);
    else {
      await ensureLocalParent(path);
      await vault.createBinary(path, data, options);
    }
  };

  const uploadNew = async (path: string, data: ArrayBuffer, modifiedTime?: string): Promise<RemoteFile> => {
    if (scope.readOnly) throw new Error("Read-only folder: uploads are not allowed");
    const parentId = await ensureRemoteParent(path);
    const name = path.split("/").pop() as string;
    return drive.createFile(name, parentId, data, modifiedTime);
  };

  const downloading = (path: string, remote: RemoteFile) => {
    hooks.transfer?.({ phase: "download", path, bytes: 0, total: Number(remote.size) });
    return drive.downloadChunks(remote, (bytes, total) => hooks.transfer?.({ phase: "download", path, bytes, total }), transferChunkBytes(settings.transferChunkSizeMiB));
  };

  const downloadLocal = async (path: string, remote: RemoteFile) => {
    if (!android) {
      hooks.transfer?.({ phase: "download", path });
      const data = await drive.download(remote.id);
      hooks.transfer?.({ phase: "install", path });
      return writeLocal(path, data, driveTimeToMs(remote.modifiedTime));
    }
    // Android installs the staged copy with adapter.copy, which takes no modified time,
    // so the file keeps the install time.
    const expected = await vault.adapter.stat(path);
    const staged = await android.stage(downloading(path, remote), () => downloading(path, remote));
    try {
      hooks.transfer?.({ phase: "install", path });
      await staged.install(path, expected);
    }
    finally { await staged.dispose(); }
  };

  const uploadLocal = async (path: string, remoteId?: string): Promise<RemoteFile> => {
    if (scope.readOnly) throw new Error("Read-only folder: uploads are not allowed");
    if (!android) {
      hooks.transfer?.({ phase: "upload", path });
      const file = vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error("Local file missing");
      // Read the time from disk around the read, so the time sent belongs to the bytes sent.
      const before = await vault.adapter.stat(path);
      if (!before || before.type !== "file") throw new Error("Local file missing");
      const data = await vault.readBinary(file);
      await assertLocalUnchanged(vault.adapter, path, before);
      const modifiedTime = msToDriveTime(before.mtime);
      return remoteId ? drive.updateFile(remoteId, data, modifiedTime) : uploadNew(path, data, modifiedTime);
    }
    const expected = await vault.adapter.stat(path);
    if (!expected) throw new Error("Local file missing");
    const modifiedTime = msToDriveTime(expected.mtime);
    const target = remoteId ? { id: remoteId, modifiedTime } : {
      name: path.split("/").pop() as string, parentId: await ensureRemoteParent(path), modifiedTime,
    };
    await android.assertUnchanged(path, expected);
    const chunkSize = transferChunkBytes(settings.transferChunkSizeMiB);
    const uploaded = await drive.uploadChunks(expected.size, android.readChunks(path, chunkSize), target,
      (bytes, total) => hooks.transfer?.({ phase: "upload", path, bytes, total }), chunkSize);
    await android.assertUnchanged(path, expected);
    return uploaded;
  };

  /**
   * Whether the local file changed since the last sync. Obsidian's cached stat may lag behind
   * a write (for example right after we set a file's time), so a difference is checked on disk.
   * Otherwise a lagging cache would look like an edit and be uploaded again and again.
   */
  const localChangedSince = async (f: TFile, s: SyncRecord): Promise<boolean> => {
    if (f.stat.mtime === s.localMtime && f.stat.size === s.localSize) return false;
    const st = await vault.adapter.stat(f.path);
    if (!st) return true;
    return st.mtime !== s.localMtime || st.size !== s.localSize;
  };

  /** True when any tab (editor, PDF, image ...) shows this file. */
  const isOpenInEditor = (path: string): boolean => {
    let open = false;
    app.workspace?.iterateAllLeaves((leaf) => {
      const file = (leaf.view as { file?: TFile | null }).file;
      if (file?.path === path) open = true;
    });
    return open;
  };

  /**
   * Neither side's bytes changed, but Drive's modified time did (another device uploaded the
   * same bytes with a new time). Give the local file that time without downloading.
   * Returns true when the local file was rewritten.
   */
  const followRemoteTime = async (path: string, l: TFile, r: RemoteFile, s: SyncRecord): Promise<boolean> => {
    if (!r.modifiedTime) return false;
    if (s.remoteTime === r.modifiedTime) return false;
    const remember = () => { s.remoteTime = r.modifiedTime; return false; };
    // Records from older versions have no remoteTime. Then we cannot tell whether Drive's time
    // is newer information or just the upload time, so only remember it.
    if (s.remoteTime === undefined) return remember();
    // Android installs files with adapter.copy, which cannot set a time.
    if (android) return remember();
    const mtime = driveTimeToMs(r.modifiedTime);
    if (mtime === undefined) return remember();
    // An edit made right after the write gets "now" as its time. If Drive's time is that close
    // to now, the check after the write could not tell the edit apart, so try a later sync.
    if (Math.abs(mtime - Date.now()) <= RETIME_TIME_SLACK_MS) return false;
    // Rewriting a note that is open in an editor could disturb typing; try a later sync.
    if (isOpenInEditor(path)) return false;

    // Use the disk, not Obsidian's cached stat, which may not have seen a fresh edit yet.
    const expected = await vault.adapter.stat(path);
    if (!expected || expected.type !== "file") throw new Error("Local file missing");
    // An edit the cache has not seen yet: leave it (and Drive's time) for the next sync,
    // which will upload the edit.
    if (expected.mtime !== s.localMtime || expected.size !== s.localSize) return false;
    if (expected.mtime === mtime) return remember();
    if (expected.size > RETIME_MAX_BYTES) return remember();

    const data = await vault.readBinary(l);
    await assertLocalUnchanged(vault.adapter, path, expected);
    hooks.transfer?.({ phase: "install", path });
    await writeLocal(path, data, mtime);
    // An edit that lands right after the write must not be recorded as "in sync". Such an edit
    // gets "now" as its time, far from the old time we set; the 2 s slack allows for file
    // systems that store times coarsely.
    const written = await vault.adapter.stat(path);
    if (!written) throw new Error("Local file missing after setting its time; retry sync");
    const sizeKept = written.size === data.byteLength;
    const timeKept = Math.abs(written.mtime - mtime) <= RETIME_TIME_SLACK_MS;
    if (!sizeKept || !timeKept) throw new Error("Local file changed while setting its time; retry sync");
    await record(path, r, written);
    return true;
  };

  /** A path that is free both here and in Drive, next to `path`. */
  const freeCopyPath = async (path: string, label: string): Promise<string> => {
    let c = conflictPath(path).replace("(conflict ", `(${label} `);
    while (await vault.adapter.exists(c) || tree.files.has(c)) {
      const suffix = "-" + crypto.randomUUID().slice(0, 8);
      const dot = c.lastIndexOf(".");
      c = dot > c.lastIndexOf("/") ? c.slice(0, dot) + suffix + c.slice(dot) : c + suffix;
    }
    return c;
  };

  /**
   * Read-only folder: Drive is the source of truth. A local edit is kept as a
   * "(local edit …)" copy next to the file, then the Drive version is restored.
   */
  const restoreFromDrive = async (path: string, l: TFile | undefined, r: RemoteFile) => {
    if (l) {
      const copy = await freeCopyPath(path, "local edit");
      await vault.adapter.copy(path, copy);
      res.readOnlyKept.push(copy);
    }
    await downloadLocal(path, r);
    await record(path, r);
    res.downloaded++;
  };

  const syncReadOnly = async (path: string, l: TFile | undefined, r: RemoteFile | undefined, s: SyncRecord | undefined) => {
    if (l && r) {
      const lChanged = !s || await localChangedSince(l, s);
      const rChanged = !s || rev(r) !== s.remoteRev || r.id !== s.remoteId;
      if (!lChanged && !rChanged) {
        if (s && await followRemoteTime(path, l, r, s)) res.retimed++;
        return;
      }
      if (!s && validSha256(r.sha256Checksum) && String(l.stat.size) === r.size) {
        const digest = await hashLocalFile(vault.adapter, path,
          bytes => hooks.transfer?.({ phase: "hash", path, bytes, total: l.stat.size }));
        if (digest === r.sha256Checksum.toLowerCase()) { await record(path, r); return; }
      }
      if (lChanged) await restoreFromDrive(path, l, r);
      else { await downloadLocal(path, r); await record(path, r); res.downloaded++; }
    } else if (l && !r) {
      if (s && settings.propagateDeletes && !(await localChangedSince(l, s))) {
        await app.fileManager.trashFile(l); // removed in Drive -> remove here
        delete state[path];
        res.deletedLocal++;
      } else {
        delete state[path];
        res.readOnlyKept.push(path); // new local file: stays on this device only
      }
    } else if (!l && r) {
      await downloadLocal(path, r); // also restores files deleted on this device
      await record(path, r);
      res.downloaded++;
    } else {
      delete state[path];
    }
  };

  const resolveBothChanged = async (path: string, l: TFile, r: RemoteFile) => {
    const expected = await vault.adapter.stat(path);
    if (!expected || expected.type !== "file") throw new Error("Local file missing during comparison");
    // Only compare files already matched by their full vault-relative path.
    // A missing/invalid checksum keeps the exact comparison fallback.
    let equal: boolean | undefined;
    const remoteSize = /^\d+$/.test(r.size ?? "") ? Number(r.size) : NaN;
    if (Number.isSafeInteger(remoteSize) && expected.size !== remoteSize) equal = false;
    else if (validSha256(r.sha256Checksum)) {
      const digest = await hashLocalFile(vault.adapter, path,
        bytes => hooks.transfer?.({ phase: "hash", path, bytes, total: expected.size }));
      if (!sameRemoteVersion(r, await drive.getFile(r.id))) throw new Error("Remote file changed during comparison; retry sync");
      await assertLocalUnchanged(vault.adapter, path, expected);
      equal = digest === r.sha256Checksum.toLowerCase();
      if (equal) { await record(path, r, expected); return; }
    }
    if (android) {
      const staged = await android.stage(downloading(path, r), () => downloading(path, r));
      try {
        if (equal === undefined) {
          hooks.transfer?.({ phase: "compare", path });
          equal = await android.equal(path, staged.path);
        }
        await android.assertUnchanged(path, expected);
        if (equal) { await record(path, r, expected); return; }
        let cPath = conflictPath(path);
        while (await vault.adapter.exists(cPath) || tree.files.has(cPath)) {
          const suffix = "-" + crypto.randomUUID();
          const dot = cPath.lastIndexOf(".");
          cPath = dot > cPath.lastIndexOf("/") ? cPath.slice(0, dot) + suffix + cPath.slice(dot) : cPath + suffix;
        }
        hooks.transfer?.({ phase: "install", path: cPath });
        await staged.install(cPath, null);
        const cRemote = await uploadLocal(cPath);
        await record(cPath, cRemote);
        await android.assertUnchanged(path, expected);
        const updated = await uploadLocal(path, r.id);
        await record(path, updated);
        res.conflicts.push(path);
        return;
      } finally { await staged.dispose(); }
    }
    hooks.transfer?.({ phase: equal === undefined ? "compare" : "download", path });
    const [ld, rd] = await Promise.all([vault.readBinary(l), drive.download(r.id)]);
    await assertLocalUnchanged(vault.adapter, path, expected);
    if (equal === undefined && sameBytes(ld, rd)) {
      await record(path, r, expected);
      return;
    }
    // Keep both: local wins the original name, Drive's version is saved beside it.
    const cPath = conflictPath(path);
    hooks.transfer?.({ phase: "install", path: cPath });
    // The copy is Drive's version, so it keeps Drive's time; the original keeps the local time.
    // Times that look wrong (see modified-time.ts) are left out, and the file gets "now".
    const remoteMtime = driveTimeToMs(r.modifiedTime);
    await writeLocal(cPath, rd, remoteMtime);
    hooks.transfer?.({ phase: "upload", path: cPath });
    const cRemote = await uploadNew(cPath, rd, msToDriveTime(remoteMtime));
    await record(cPath, cRemote);
    hooks.transfer?.({ phase: "upload", path });
    const updated = await drive.updateFile(r.id, ld, msToDriveTime(expected.mtime));
    await record(path, updated);
    res.conflicts.push(path);
  };

  // ---- main pass ----------------------------------------------------------
  const paths = Array.from(new Set([...local.keys(), ...[...remote.keys()].filter(inScope), ...Object.keys(state).filter(inScope)])).sort();

  const work = () => res.uploaded + res.downloaded + res.retimed + res.deletedLocal + res.deletedRemote + res.conflicts.length;
  let lastCheckpointWork = 0;
  let lastCheckpointAt = Date.now();
  let done = 0;

  for (const path of paths) {
    done++;
    hooks.progress(done - 1, paths.length, work());
    // Save progress every 10 transfers or 5 seconds.
    if (work() - lastCheckpointWork >= 10 || (work() > lastCheckpointWork && Date.now() - lastCheckpointAt > 5000)) {
      await hooks.checkpoint();
      lastCheckpointWork = work();
      lastCheckpointAt = Date.now();
    }
    if (isExcluded(path, rules, configDir)) continue;
    if (android?.blockedPaths.has(path)) {
      res.errors.push(`${path}: interrupted transfer needs recovery before syncing`);
      continue;
    }
    try {
      const l = local.get(path);
      const r = remote.get(path);
      if (maxBytes > 0 && ((l && l.stat.size > maxBytes) || (r && Number(r.size ?? 0) > maxBytes))) {
        res.skipped.push(path);
        continue;
      }
      const s = state[path];

      if (scope.readOnly) {
        await syncReadOnly(path, l, r, s);
        continue;
      }

      if (l && r) {
        if (!s) {
          await resolveBothChanged(path, l, r); // first time we've seen both: compare contents
          continue;
        }
        const lChanged = await localChangedSince(l, s);
        const rChanged = rev(r) !== s.remoteRev || r.id !== s.remoteId;
        if (lChanged && rChanged) await resolveBothChanged(path, l, r);
        else if (lChanged) {
          const updated = await uploadLocal(path, r.id);
          await record(path, updated);
          res.uploaded++;
        } else if (rChanged) {
          await downloadLocal(path, r);
          await record(path, r);
          res.downloaded++;
        } else if (await followRemoteTime(path, l, r, s)) {
          res.retimed++;
        }
      } else if (l && !r) {
        if (s && settings.propagateDeletes && !(await localChangedSince(l, s))) {
          await app.fileManager.trashFile(l); // deleted in Drive -> delete here
          delete state[path];
          res.deletedLocal++;
        } else {
          const created = await uploadLocal(path);
          await record(path, created);
          res.uploaded++;
        }
      } else if (!l && r) {
        if (s && settings.propagateDeletes && rev(r) === s.remoteRev) {
          await drive.trash(r.id); // deleted here -> move to Drive trash
          delete state[path];
          res.deletedRemote++;
        } else {
          await downloadLocal(path, r);
          await record(path, r);
          res.downloaded++;
        }
      } else {
        delete state[path]; // gone on both sides
      }
    } catch (e) {
      res.errors.push(`${path}: ${(e as Error).message}`);
    }
  }
  hooks.progress(paths.length, paths.length, work());
  return res;
}
