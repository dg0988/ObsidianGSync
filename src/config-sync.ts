import type { App, DataAdapter } from "obsidian";
import { md5 } from "@noble/hashes/legacy.js";
import type { DriveClient, RemoteFile } from "./drive";
import type { TransferProgress } from "./progress";
import type { SyncRecord, SyncState } from "./sync";

/**
 * Settings sync: mirrors the vault's config folder (usually .obsidian) to a folder of the
 * same name inside the main Drive folder. That's exactly where Google Drive for Desktop
 * already keeps a desktop vault's config, so phones and tablets pick up the same setup.
 */
export interface ConfigSyncSettings {
  enabled: boolean;
  /** app.json, hotkeys.json, core-plugins.json and other top-level settings files. */
  core: boolean;
  /** appearance.json, themes/, snippets/. */
  appearance: boolean;
  /** community-plugins.json: which community plugins are turned on. */
  pluginList: boolean;
  /** plugins/<id>/: the plugins themselves and their settings. */
  plugins: boolean;
  /** Plugin folder names (one per line) that stay separate on each device. */
  excludedPlugins: string;
  /**
   * Plugin folder names (one per line). When any are listed, "Installed plugins" syncs only these
   * folders (GitHub issue #20). Which plugins are turned on still follows `pluginList`.
   */
  onlyPlugins: string;
}

export const DEFAULT_CONFIG_SYNC: ConfigSyncSettings = {
  enabled: false,
  core: true,
  appearance: true,
  pluginList: true,
  plugins: true,
  excludedPlugins: "",
  onlyPlugins: "",
};

/** Plugins that must never be synced: GSync's own sign-in data and per-device state live there. */
export const ALWAYS_LOCAL_PLUGINS = ["gsync", "gdrive-vault-sync"];

/** Per-device files: window layout and recent files. */
const NEVER_SYNC_FILES = new Set(["workspace.json", "workspace-mobile.json"]);

export type ConfigCategory = "core" | "appearance" | "pluginList" | "plugins";

export function parsePluginList(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.trim().replace(/^plugins\//, "").replace(/\/+$/, ""))
    .filter((s) => s && !s.startsWith("#"));
}

/** Whether a plugin folder is left out by a non-empty "Only sync these plugins" list. */
export function notInOnlyList(id: string, cfg: ConfigSyncSettings): boolean {
  const only = parsePluginList(cfg.onlyPlugins ?? "");
  return only.length > 0 && !only.includes(id);
}

export function localPlugins(cfg: ConfigSyncSettings): Set<string> {
  return new Set([...ALWAYS_LOCAL_PLUGINS, ...parsePluginList(cfg.excludedPlugins)]);
}

/**
 * Which category a path inside the config folder belongs to, or null if it is never synced.
 * `rel` is relative to the config folder, e.g. "plugins/dataview/main.js".
 */
export function configCategory(rel: string, cfg: ConfigSyncSettings): ConfigCategory | null {
  const parts = rel.split("/");
  if (parts.some((p) => !p || p.startsWith(".") || p === "node_modules")) return null;
  const name = parts[parts.length - 1];
  if (name === "desktop.ini" || name === "Thumbs.db") return null;
  let cat: ConfigCategory | null = null;
  if (parts.length === 1) {
    if (NEVER_SYNC_FILES.has(name)) return null;
    if (name === "appearance.json") cat = "appearance";
    else if (name === "community-plugins.json") cat = "pluginList";
    else if (name.endsWith(".json")) cat = "core";
  } else if (parts[0] === "themes" || parts[0] === "snippets") {
    cat = "appearance";
  } else if (parts[0] === "plugins" && parts.length >= 3) {
    if (localPlugins(cfg).has(parts[1]) || notInOnlyList(parts[1], cfg)) return null;
    cat = "plugins";
  }
  return cat && cfg[cat] ? cat : null;
}

const CATEGORY_NAMES: Record<ConfigCategory, string> = {
  core: "Core settings and hotkeys",
  appearance: "Appearance",
  pluginList: "Enabled plugins list",
  plugins: "Installed plugins",
};

/**
 * Why a config path is left out on purpose, for the sync report, keyed by what to show: a plugin
 * folder ("plugins/obsidian-git") or a file. Null for paths that sync, and for hidden or system
 * files nobody needs to hear about.
 */
export function notSyncedReason(rel: string, cfg: ConfigSyncSettings): { key: string; reason: string } | null {
  const parts = rel.split("/");
  if (parts.some((p) => !p || p.startsWith(".") || p === "node_modules")) return null;
  const name = parts[parts.length - 1];
  if (name === "desktop.ini" || name === "Thumbs.db") return null;
  if (parts.length === 1 && NEVER_SYNC_FILES.has(name)) return { key: rel, reason: "window layout stays on each device" };
  if (parts[0] === "plugins" && parts.length >= 3) {
    const key = `plugins/${parts[1]}`;
    if (ALWAYS_LOCAL_PLUGINS.includes(parts[1])) return { key, reason: "GSync's own sign-in data stays on each device" };
    if (parsePluginList(cfg.excludedPlugins).includes(parts[1])) return { key, reason: 'listed in "Keep these plugins separate"' };
  }
  const cat: ConfigCategory | null =
    parts.length === 1
      ? name === "appearance.json" ? "appearance" : name === "community-plugins.json" ? "pluginList" : name.endsWith(".json") ? "core" : null
      : parts[0] === "themes" || parts[0] === "snippets" ? "appearance"
      : parts[0] === "plugins" && parts.length >= 3 ? "plugins"
      : null;
  if (cat && !cfg[cat]) {
    const key = cat === "plugins" ? `plugins/${parts[1]}` : parts[0] === "themes" || parts[0] === "snippets" ? parts[0] : rel;
    return { key, reason: `"${CATEGORY_NAMES[cat]}" is turned off in GSync's settings sync options` };
  }
  if (cat === "plugins" && notInOnlyList(parts[1], cfg)) return { key: `plugins/${parts[1]}`, reason: 'not listed in "Only sync these plugins"' };
  return null;
}

function parseIds(text: string): string[] | null {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

/**
 * Merge the enabled-plugin lists. Shared plugins follow `primary`; plugins kept local
 * (GSync itself and the exclude list) keep `keepLocalFrom`'s on/off state.
 */
export function mergePluginLists(primary: string[], keepLocalFrom: string[], local: Set<string>): string[] {
  const out = primary.filter((id) => !local.has(id));
  for (const id of keepLocalFrom) if (local.has(id) && !out.includes(id)) out.push(id);
  return out;
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** What happened to one file (or plugin folder) in the config folder, for the sync report. */
export interface ConfigReportItem {
  /** Full vault path, e.g. ".obsidian/themes/Minimal/theme.css" or ".obsidian/plugins/obsidian-git". */
  path: string;
  outcome: "downloaded" | "uploaded" | "deleted here" | "moved to Drive trash" | "skipped" | "failed" | "not synced";
  reason?: string;
}

export interface ConfigSyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;
  errors: string[];
  /** Config files skipped because they are over the size limit (full vault paths). */
  skipped: string[];
  /** Every file that moved, was skipped or failed, plus what the settings leave out on purpose. */
  items: ConfigReportItem[];
  /** How many config files were checked. */
  checked: number;
  /** True when something arrived from Drive that needs an Obsidian restart. */
  needsRestart: boolean;
}

export interface ConfigSyncHooks {
  /** Called before each file, and once more at the end, with how many files have been checked. */
  progress?: (done: number, total: number) => void;
  /** The file being transferred, so the progress notice can show it. */
  transfer?: (progress: TransferProgress) => void;
  /** Saves sync state, so an interrupted settings sync resumes instead of starting over. */
  checkpoint?: () => Promise<void>;
}

function md5Hex(data: ArrayBuffer): string {
  return Array.from(md5(new Uint8Array(data)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sameBytes(x: ArrayBuffer, y: ArrayBuffer): boolean {
  const a = new Uint8Array(x), b = new Uint8Array(y);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

const rev = (f: RemoteFile) => f.md5Checksum ?? f.modifiedTime;
const enc = new TextEncoder();
const dec = new TextDecoder();

async function listLocal(adapter: DataAdapter, root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    const { files, folders } = await adapter.list(dir);
    for (const f of files) out.push(f.slice(root.length + 1));
    for (const d of folders) {
      const name = d.slice(d.lastIndexOf("/") + 1);
      if (!name.startsWith(".") && name !== "node_modules") await walk(d);
    }
  };
  if (await adapter.exists(root)) await walk(root);
  return out;
}

async function ensureLocalDir(adapter: DataAdapter, path: string) {
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
  }
}

/**
 * Two-way sync of the config folder. Settings files are small, so whole-file transfers are
 * fine; anything over `maxBytes` is skipped.
 * - First run on a device: where both sides have a file and they differ, Drive's copy wins,
 *   so a new phone adopts the existing setup instead of overwriting it.
 * - Later: if both sides changed, this device wins (no conflict copies inside the config folder).
 */
export async function runConfigSync(
  app: App,
  drive: DriveClient,
  cfg: ConfigSyncSettings,
  mainRootId: string,
  state: SyncState,
  opts: { propagateDeletes: boolean; maxBytes: number },
  hooks: ConfigSyncHooks = {}
): Promise<ConfigSyncResult> {
  const adapter = app.vault.adapter;
  const configDir = app.vault.configDir;
  const res: ConfigSyncResult = { uploaded: 0, downloaded: 0, deleted: 0, errors: [], skipped: [], items: [], checked: 0, needsRestart: false };
  const rootId = await drive.ensureChildFolder(mainRootId, configDir);
  const tree = await drive.listTree(rootId);
  const allLocal = await listLocal(adapter, configDir);
  const local = new Set(allLocal.filter((rel) => configCategory(rel, cfg)));
  const remote = new Map([...tree.files].filter(([rel]) => configCategory(rel, cfg)));
  const keepLocal = localPlugins(cfg);

  const full = (rel: string) => `${configDir}/${rel}`;
  const note = (rel: string, outcome: ConfigReportItem["outcome"], reason?: string) =>
    res.items.push(reason ? { path: full(rel), outcome, reason } : { path: full(rel), outcome });
  // What the settings leave out on purpose, once per plugin folder or file.
  const leftOut = new Map<string, string>();
  for (const rel of new Set([...allLocal, ...tree.files.keys()])) {
    const why = configCategory(rel, cfg) ? null : notSyncedReason(rel, cfg);
    if (why && !leftOut.has(why.key)) leftOut.set(why.key, why.reason);
  }
  for (const [key, reason] of [...leftOut].sort(([a], [b]) => a.localeCompare(b))) note(key, "not synced", reason);
  const record = async (rel: string, r: RemoteFile) => {
    const st = await adapter.stat(full(rel));
    if (st) state[rel] = { remoteId: r.id, remoteRev: rev(r), localMtime: st.mtime, localSize: st.size };
  };
  const remoteParent = async (rel: string): Promise<string> => {
    let parentId = rootId;
    let cur = "";
    for (const p of rel.split("/").slice(0, -1)) {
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
  const download = (rel: string, id: string) => {
    hooks.transfer?.({ phase: "download", path: full(rel) });
    return drive.download(id);
  };
  const write = async (rel: string, data: ArrayBuffer) => {
    await ensureLocalDir(adapter, full(rel));
    await adapter.writeBinary(full(rel), data);
    res.needsRestart = true;
  };
  const upload = async (rel: string, data: ArrayBuffer, remoteId?: string): Promise<RemoteFile> => {
    hooks.transfer?.({ phase: "upload", path: full(rel) });
    return remoteId ? drive.updateFile(remoteId, data) : drive.createFile(rel.split("/").pop() as string, await remoteParent(rel), data);
  };
  /**
   * First time both sides have a file: is Drive's copy different? Drive's MD5 answers that
   * without downloading, which keeps a first sync (or one resumed after an interruption) fast.
   * Returns Drive's bytes when they had to be fetched.
   */
  const differsFromDrive = async (rel: string, local: ArrayBuffer, r: RemoteFile): Promise<{ differs: boolean; data?: ArrayBuffer }> => {
    if (r.size !== undefined && Number(r.size) !== local.byteLength) return { differs: true };
    if (r.md5Checksum) return { differs: md5Hex(local) !== r.md5Checksum.toLowerCase() };
    const data = await download(rel, r.id);
    return { differs: !sameBytes(local, data), data };
  };
  const changedLocally = async (rel: string, s: SyncRecord) => {
    const st = await adapter.stat(full(rel));
    return !st || st.mtime !== s.localMtime || st.size !== s.localSize;
  };

  /** community-plugins.json: shared entries sync, locally-kept plugins keep this device's state. */
  const syncPluginList = async (rel: string, r: RemoteFile | undefined, s: SyncRecord | undefined) => {
    const hasLocal = local.has(rel);
    const L = hasLocal ? parseIds(await adapter.read(full(rel))) : null;
    const R = r ? parseIds(dec.decode(await download(rel, r.id))) : null;
    if (hasLocal && L === null) throw new Error("Local community-plugins.json is not valid JSON");
    const lChanged = hasLocal && (!s || (await changedLocally(rel, s)));
    const rChanged = !!r && (!s || rev(r) !== s.remoteRev || r.id !== s.remoteId);
    if (!lChanged && !rChanged) return;
    // Drive's list wins on the first run and whenever this device didn't change its own list.
    const fromDrive = R !== null && (!s || !lChanged || L === null);
    const merged = fromDrive ? mergePluginLists(R, L ?? [], keepLocal) : mergePluginLists(L ?? [], L ?? [], keepLocal);
    // This code runs inside GSync, so GSync is on: never let a synced list turn it off.
    if (!merged.includes("gsync")) merged.push("gsync");
    if (L === null || !sameSet(L, merged)) await write(rel, enc.encode(JSON.stringify(merged, null, 2)).buffer);
    // What Drive should hold: this device's shared entries, plus Drive's state for locally-kept plugins.
    const forDrive = mergePluginLists(merged, R ?? [], keepLocal);
    let updated = r;
    if (!R || !sameSet(R, forDrive)) {
      updated = await upload(rel, enc.encode(JSON.stringify(forDrive, null, 2)).buffer, r?.id);
      res.uploaded++;
      note(rel, "uploaded");
    } else if (fromDrive) {
      res.downloaded++;
      note(rel, "downloaded");
    }
    if (updated) await record(rel, updated);
  };

  const paths = Array.from(new Set([...local, ...remote.keys(), ...Object.keys(state)])).sort();
  const work = () => res.uploaded + res.downloaded + res.deleted;
  let lastCheckpointWork = 0;
  let lastCheckpointAt = Date.now();
  for (const [i, rel] of paths.entries()) {
    hooks.progress?.(i, paths.length);
    // Save progress every 10 transfers or 5 seconds, so an interrupted run picks up where it left off.
    if (hooks.checkpoint && (work() - lastCheckpointWork >= 10 || (work() > lastCheckpointWork && Date.now() - lastCheckpointAt > 5000))) {
      await hooks.checkpoint();
      lastCheckpointWork = work();
      lastCheckpointAt = Date.now();
    }
    try {
      if (!configCategory(rel, cfg)) continue;
      res.checked++;
      const hasLocal = local.has(rel);
      const r = remote.get(rel);
      const s = state[rel];
      const st = hasLocal ? await adapter.stat(full(rel)) : null;
      if (opts.maxBytes > 0 && ((st && st.size > opts.maxBytes) || (r && Number(r.size ?? 0) > opts.maxBytes))) {
        res.skipped.push(full(rel));
        const size = Math.max(st?.size ?? 0, Number(r?.size ?? 0));
        note(rel, "skipped", `${(size / 1048576).toFixed(1)} MB, over the ${(opts.maxBytes / 1048576).toFixed(0)} MB file size limit`);
        continue;
      }
      if (rel === "community-plugins.json") {
        await syncPluginList(rel, r, s);
        continue;
      }
      if (hasLocal && r) {
        const lChanged = !s || (await changedLocally(rel, s));
        const rChanged = !s || rev(r) !== s.remoteRev || r.id !== s.remoteId;
        if (!s) {
          const { differs, data } = await differsFromDrive(rel, await adapter.readBinary(full(rel)), r);
          if (differs) {
            await write(rel, data ?? (await download(rel, r.id))); // first run: adopt the setup already in Drive
            res.downloaded++;
            note(rel, "downloaded");
          }
          await record(rel, r);
        } else if (lChanged) {
          await record(rel, await upload(rel, await adapter.readBinary(full(rel)), r.id));
          res.uploaded++;
          note(rel, "uploaded");
        } else if (rChanged) {
          await write(rel, await download(rel, r.id));
          await record(rel, r);
          res.downloaded++;
          note(rel, "downloaded");
        }
      } else if (hasLocal) {
        if (s && opts.propagateDeletes && !(await changedLocally(rel, s))) {
          await adapter.remove(full(rel)); // removed on another device
          delete state[rel];
          res.deleted++;
          res.needsRestart = true;
          note(rel, "deleted here", "removed on another device");
        } else {
          await record(rel, await upload(rel, await adapter.readBinary(full(rel))));
          res.uploaded++;
          note(rel, "uploaded");
        }
      } else if (r) {
        if (s && opts.propagateDeletes && rev(r) === s.remoteRev) {
          await drive.trash(r.id); // removed on this device
          delete state[rel];
          res.deleted++;
          note(rel, "moved to Drive trash", "removed on this device");
        } else {
          await write(rel, await download(rel, r.id));
          await record(rel, r);
          res.downloaded++;
          note(rel, "downloaded");
        }
      } else {
        delete state[rel];
      }
    } catch (e) {
      res.errors.push(`${configDir}/${rel}: ${(e as Error).message}`);
      note(rel, "failed", (e as Error).message);
    }
  }
  hooks.progress?.(paths.length, paths.length);
  return res;
}
