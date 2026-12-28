import { DriveApiError, FOLDER_MIME, RemoteFile, RemoteTree } from "./drive";

/**
 * What one synced Drive folder looked like after the last full listing, kept up to date from
 * Drive's changes feed (GitHub issue #17). Between full listings a sync reads only what changed
 * since the saved position, instead of listing every folder again.
 *
 * Paths are relative to the synced Drive folder, as listTree returns them.
 */
export interface RemoteCache {
  version: 1;
  rootId: string;
  /** Excludes and folder pairs the listing was made with; a change means a full listing. */
  filterKey: string;
  /** Position in Drive's changes feed that `files` and `folders` are up to date with. */
  token: string;
  /** When the last full listing was made (ms). */
  fullAt: number;
  files: Record<string, RemoteFile>;
  folders: Record<string, string>;
}

/** Where caches are kept: one per synced folder (whole vault, each pair). */
export interface CacheStore {
  load(key: string): Promise<RemoteCache | null>;
  save(key: string, cache: RemoteCache | null): Promise<void>;
}

/** A file as the changes feed returns it: also its parents and whether it's in the trash. */
export interface ChangedFile extends RemoteFile {
  parents?: string[];
  trashed?: boolean;
}

export interface DriveChange {
  changeType?: string;
  fileId?: string;
  removed?: boolean;
  file?: ChangedFile;
}

/** What the changes feed needs from DriveClient. */
export interface ChangesClient {
  listTree(rootId: string, opts: { skip?: (path: string, isFolder: boolean) => boolean; progress?: (folders: number, items: number) => void }): Promise<RemoteTree>;
  changesUsable(rootId: string): Promise<{ usable: boolean; driveId?: string }>;
  startPageToken(driveId?: string): Promise<string>;
  listChanges(token: string, driveId?: string): Promise<{ changes: DriveChange[]; newStartPageToken: string }>;
}

/** A full listing at least this often, in case the changes feed ever missed something. */
export const FULL_LISTING_EVERY_MS = 24 * 60 * 60 * 1000;

const keep = (f: ChangedFile): RemoteFile => {
  const out: RemoteFile = { id: f.id, name: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime };
  if (f.md5Checksum !== undefined) out.md5Checksum = f.md5Checksum;
  if (f.sha256Checksum !== undefined) out.sha256Checksum = f.sha256Checksum;
  if (f.size !== undefined) out.size = f.size;
  if (f.version !== undefined) out.version = f.version;
  if (f.properties !== undefined) out.properties = f.properties;
  return out;
};

/**
 * Apply changes from Drive's changes feed to a cache, in place. Returns why a full listing is
 * needed instead, or null when the cache is up to date. Folder changes (new, renamed, moved,
 * trashed) and two files at one path always need a full listing.
 */
export function applyChanges(cache: RemoteCache, changes: DriveChange[], skip: (path: string, isFolder: boolean) => boolean): string | null {
  const folderPath = new Map<string, string>();
  for (const [path, id] of Object.entries(cache.folders)) folderPath.set(id, path);
  const filePath = new Map<string, string>();
  for (const [path, f] of Object.entries(cache.files)) filePath.set(f.id, path);
  const forget = (id: string) => {
    const old = filePath.get(id);
    if (old === undefined) return;
    delete cache.files[old];
    filePath.delete(id);
  };

  for (const c of changes) {
    if (c.changeType && c.changeType !== "file") continue; // Shared Drive renames and such
    const f = c.file;
    const id = c.fileId ?? f?.id;
    if (!id) return "Drive reported a change without a file id";
    const gone = !!c.removed || !f || f.trashed === true;
    const parent = f?.parents?.find((p) => folderPath.has(p));

    if (folderPath.has(id)) {
      // A synced folder. Unchanged (for example GSync just made it): nothing to do.
      const path = folderPath.get(id) as string;
      const slash = path.lastIndexOf("/");
      const expectedParent = cache.folders[slash >= 0 ? path.slice(0, slash) : ""];
      const sameName = f?.name === (slash >= 0 ? path.slice(slash + 1) : path);
      if (!gone && path && sameName && f?.parents?.includes(expectedParent)) continue;
      if (!gone && !path && id === cache.rootId) continue; // the synced folder itself
      return "a synced Drive folder was renamed, moved or deleted";
    }
    if (gone) { forget(id); continue; }
    const file = f as ChangedFile;
    if (file.mimeType === FOLDER_MIME) {
      if (parent !== undefined) return "a folder was added to the synced Drive folder";
      continue; // a folder elsewhere in Drive
    }
    if (parent === undefined || file.mimeType.startsWith("application/vnd.google-apps.")) {
      forget(id); // moved out of the synced folder, or a Google Doc/shortcut, which isn't synced
      continue;
    }
    const dir = folderPath.get(parent) as string;
    const path = dir ? `${dir}/${file.name}` : file.name;
    if (file.name.startsWith(".") || skip(path, false)) { forget(id); continue; }
    const other = cache.files[path];
    if (other && other.id !== id) return `two Drive files have the same path: ${path}`;
    forget(id);
    cache.files[path] = keep(file);
    filePath.set(id, path);
  }
  return null;
}

export function treeFromCache(cache: RemoteCache): RemoteTree {
  return {
    files: new Map(Object.entries(cache.files)),
    folders: new Map(Object.entries(cache.folders)),
    warnings: [],
    duplicates: new Map(),
  };
}

export interface RemoteListing {
  tree: RemoteTree;
  /** True when only changes were read. */
  incremental: boolean;
  /** Why a full listing was made, when one was. */
  fullReason?: string;
  /**
   * Save the cache, with the folders the sync ended up with (it may have made some). Call only
   * after a sync with no errors: otherwise the next sync reads the same changes again.
   */
  commit(folders: Map<string, string>): Promise<void>;
}

/** Read the Drive folder: only its changes when a usable cache is saved, otherwise every folder. */
export async function listRemote(
  drive: ChangesClient,
  rootId: string,
  opts: {
    skip: (path: string, isFolder: boolean) => boolean;
    progress?: (folders: number, items: number) => void;
    store?: CacheStore;
    key: string;
    filterKey: string;
    fullListing?: boolean;
    now?: number;
  }
): Promise<RemoteListing> {
  const store = opts.store;
  const now = opts.now ?? Date.now();
  const full = async (fullReason: string, usable: boolean, driveId?: string): Promise<RemoteListing> => {
    // The position is read before the listing, so changes made while listing are read next time.
    const token = usable && store ? await drive.startPageToken(driveId) : "";
    const tree = await drive.listTree(rootId, { skip: opts.skip, progress: opts.progress });
    const cacheable = usable && !!store && !tree.duplicates?.size;
    return {
      tree,
      incremental: false,
      fullReason,
      commit: async (folders) => {
        if (!store) return;
        if (!cacheable) { await store.save(opts.key, null); return; }
        await store.save(opts.key, {
          version: 1, rootId, filterKey: opts.filterKey, token, fullAt: now,
          files: Object.fromEntries(tree.files), folders: Object.fromEntries(folders),
        });
      },
    };
  };

  if (!store) return full("no cache", false);
  const { usable, driveId } = await drive.changesUsable(rootId);
  if (!usable) return full("this Drive folder isn't in My Drive or a Shared Drive", false);
  if (opts.fullListing) return full("full listing asked for", true, driveId);
  const cache = await store.load(opts.key);
  if (!cache || cache.version !== 1) return full("first listing", true, driveId);
  if (cache.rootId !== rootId) return full("the Drive folder changed", true, driveId);
  if (cache.filterKey !== opts.filterKey) return full("excludes or folder pairs changed", true, driveId);
  if (!(now - cache.fullAt < FULL_LISTING_EVERY_MS) ) return full("daily full listing", true, driveId);

  let feed: { changes: DriveChange[]; newStartPageToken: string };
  try {
    feed = await drive.listChanges(cache.token, driveId);
  } catch (e) {
    // An expired or unknown position: start again from a full listing.
    if (e instanceof DriveApiError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429) {
      return full("Drive no longer knows the saved position", true, driveId);
    }
    throw e;
  }
  const why = applyChanges(cache, feed.changes, opts.skip);
  if (why) return full(why, true, driveId);
  const tree = treeFromCache(cache);
  opts.progress?.(0, tree.files.size);
  return {
    tree,
    incremental: true,
    commit: async (folders) => {
      await store.save(opts.key, { ...cache, token: feed.newStartPageToken, folders: Object.fromEntries(folders) });
    },
  };
}
