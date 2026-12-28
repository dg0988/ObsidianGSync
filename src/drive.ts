import { requestUrl, RequestUrlResponse } from "obsidian";

import { downloadChunks, uploadChunks, BinarySource, ByteProgress, UploadTarget } from "./drive-transfer";
import { withTimes } from "./modified-time";
import { DRIVE_FILE_FIELDS as FIELDS } from "./remote-metadata";
import type { DriveChange } from "./remote-cache";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Drive folders listed at the same time while scanning a tree. */
const LIST_CONCURRENCY = 4;

export interface RemoteFile {
  id: string;
  name: string;
  mimeType: string;
  md5Checksum?: string;
  sha256Checksum?: string;
  modifiedTime: string;
  size?: string;
  version?: string;
  /** Key-value pairs on the file; GSync keeps the local created time here. */
  properties?: Record<string, string>;
}

export interface RemoteTree {
  files: Map<string, RemoteFile>; // vault-relative path -> file
  folders: Map<string, string>; // vault-relative folder path -> folder id ("" = root)
  warnings: string[];
  /** Extra Drive files with the same path as one in `files` (same name in one folder, or in two folders with the same name). */
  duplicates?: Map<string, RemoteFile[]>;
}

/** What Drive says about one file, asked directly rather than through a folder listing. */
export interface FileStatus {
  /** False when Drive answers 404: deleted for good, or no longer shared with this account. */
  exists: boolean;
  trashed: boolean;
  parents: string[];
}

/** A Drive API error, with its HTTP status. */
export class DriveApiError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`Drive API ${status}: ${detail}`);
  }
}

/** A Drive folder GSync synced before is gone, and GSync was asked not to create it again. */
export class MissingFolderError extends Error {}

interface ShortcutOrFolder {
  id: string;
  mimeType: string;
  trashed?: boolean;
  driveId?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}

interface FileList {
  files: RemoteFile[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
}

function q(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** A multipart/related body: JSON metadata first, then the file bytes. */
function multipartBody(metadata: object, data: ArrayBuffer): { contentType: string; body: ArrayBuffer } {
  const boundary = "gsync-" + Math.random().toString(36).slice(2);
  const enc = new TextEncoder();
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(metadata) +
      `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.byteLength + tail.length);
  body.set(head, 0);
  body.set(new Uint8Array(data), head.length);
  body.set(tail, head.length + data.byteLength);
  return { contentType: `multipart/related; boundary=${boundary}`, body: body.buffer };
}

/** Folder name that marks a path as living in a Shared Drive: "Shared drives/<drive>/<path>". */
export const SHARED_DRIVES = "shared drives";

export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

/**
 * A Drive folder given by ID instead of path: "id:<folderId>" or a folder URL such as
 * https://drive.google.com/drive/folders/<folderId>. Returns the ID, or null for a normal path.
 */
export function folderIdFromSpec(spec: string): string | null {
  const s = spec.trim();
  const m =
    /^id:\s*([\w-]{10,})$/i.exec(s) ??
    /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|open\?id=)([\w-]{10,})/i.exec(s);
  return m ? m[1] : null;
}

export function isSharedDrivePath(path: string): boolean {
  const first = path.split(/[/\\]/).map((s) => s.trim()).filter(Boolean)[0];
  return first?.toLowerCase() === SHARED_DRIVES;
}

/**
 * Every Drive "files" and "permissions" call must say it supports Shared Drives, or items in
 * Shared Drives are invisible (404). Resumable upload session URLs are left untouched.
 */
export function withAllDrives(url: string): string {
  if (!/googleapis\.com\/(upload\/)?drive\/v3\/files/.test(url) || url.includes("upload_id=") || url.includes("supportsAllDrives=")) return url;
  return url + (url.includes("?") ? "&" : "?") + "supportsAllDrives=true";
}

/** The only addresses GSync sends its Google sign-in to. */
const DRIVE_ORIGIN = "https://www.googleapis.com";
const DRIVE_PATHS = ["/drive/v3/", "/upload/"];

/**
 * Throws unless `url` is a Google Drive API address. Every request GSync signs passes through
 * this, add-on requests included, so the sign-in can't be sent anywhere else.
 */
export function assertDriveUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("GSync only sends its Google sign-in to the Google Drive API, and this is not a web address.");
  }
  // Resumable upload sessions continue at the address Drive returns, under /upload/ on a
  // googleapis.com host.
  const uploadSession = u.protocol === "https:" && u.hostname.endsWith(".googleapis.com") && u.pathname.startsWith("/upload/");
  const driveApi = u.origin === DRIVE_ORIGIN && DRIVE_PATHS.some((p) => u.pathname.startsWith(p));
  if (u.username || u.password || u.port || !(driveApi || uploadSession)) {
    throw new Error(`GSync only sends its Google sign-in to the Google Drive API, not to ${u.origin}${u.pathname}.`);
  }
}

/** Headers an add-on may not set: GSync sets the sign-in itself. */
const MANAGED_HEADERS = new Set(["authorization", "host", "cookie", "proxy-authorization"]);

export interface FolderAccess {
  canEdit: boolean;
  inSharedDrive: boolean;
  canShare: boolean;
}

export class DriveClient {
  /** Folder id -> Shared Drive id, for listing Shared Drive folders. */
  private driveOf = new Map<string, string>();
  /** Resolved folder paths, valid for one sync. */
  private pathCache = new Map<string, string>();

  constructor(private getToken: () => Promise<string>) {}

  /** Forget resolved folder paths (call at the start of each sync). */
  resetCache(): void {
    this.pathCache.clear();
  }

  private async req(
    url: string,
    opts: { method?: string; body?: string | ArrayBuffer; contentType?: string; headers?: Record<string, string>; retry?: boolean } = {}
  ): Promise<RequestUrlResponse> {
    assertDriveUrl(url);
    url = withAllDrives(url);
    // A POST that failed with a server error may still have created the file or folder:
    // repeating it could make a duplicate. Only "too many requests", which Drive refuses
    // before doing anything, is retried.
    const method = (opts.method ?? "GET").toUpperCase();
    const retryServerErrors = method !== "POST";
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken();
      const r = await requestUrl({
        url,
        method: opts.method ?? "GET",
        body: opts.body,
        contentType: opts.contentType,
        headers: { ...opts.headers, Authorization: `Bearer ${token}` },
        throw: false,
      });
      if ((r.status === 429 || (r.status >= 500 && retryServerErrors)) && opts.retry !== false && attempt < 4) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (r.status >= 400) {
        let detail = "";
        try {
          detail = r.text.slice(0, 300);
        } catch {
          /* binary body */
        }
        throw new DriveApiError(r.status, detail);
      }
      return r;
    }
  }

  private listParams(query: string, fields: string, parentId: string): URLSearchParams {
    const params = new URLSearchParams({ q: query, fields, pageSize: "1000", includeItemsFromAllDrives: "true" });
    const driveId = this.driveOf.get(parentId);
    if (driveId) {
      params.set("corpora", "drive");
      params.set("driveId", driveId);
    } else {
      params.set("spaces", "drive");
    }
    return params;
  }

  async listChildren(folderId: string): Promise<RemoteFile[]> {
    const out: RemoteFile[] = [];
    let pageToken = "";
    do {
      const params = this.listParams(`'${q(folderId)}' in parents and trashed = false`, `nextPageToken, files(${FIELDS})`, folderId);
      if (pageToken) params.set("pageToken", pageToken);
      const r = await this.req(`${API}/files?${params.toString()}`);
      const body = r.json as FileList;
      // Working from part of a folder would look like deleted files: stop instead.
      if (!Array.isArray(body?.files)) throw new Error("Drive returned a folder listing without a file list; retry sync");
      if (body.incompleteSearch) throw new Error("Drive returned an incomplete folder listing; retry sync");
      out.push(...body.files);
      pageToken = body.nextPageToken ?? "";
    } while (pageToken);
    return out;
  }

  async createFolder(name: string, parentId: string): Promise<string> {
    const r = await this.req(`${API}/files?fields=id`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    const id = (r.json as RemoteFile).id;
    const driveId = this.driveOf.get(parentId);
    if (driveId) this.driveOf.set(id, driveId);
    return id;
  }

  /**
   * Find (or create) a direct child folder by name. A shortcut to a folder (how "Shared with me"
   * folders are added to My Drive) counts as that folder, so the shared folder itself is synced.
   * With two folders of the same name, the oldest is used, so every sync and every device picks
   * the same one. With `create` false, a missing folder throws MissingFolderError.
   */
  async ensureChildFolder(parentId: string, name: string, create = true): Promise<string> {
    const params = this.listParams(
      `'${q(parentId)}' in parents and name = '${q(name)}' and (mimeType = '${FOLDER_MIME}' or mimeType = '${SHORTCUT_MIME}') and trashed = false`,
      "files(id, mimeType, shortcutDetails(targetId, targetMimeType))",
      parentId
    );
    params.set("orderBy", "createdTime");
    const r = await this.req(`${API}/files?${params.toString()}`);
    const found = (r.json as { files?: ShortcutOrFolder[] }).files;
    if (!Array.isArray(found)) throw new Error("Drive returned a folder search without a file list; retry sync");
    const folder = found.find((f) => f.mimeType === FOLDER_MIME);
    if (folder) {
      const driveId = this.driveOf.get(parentId);
      if (driveId) this.driveOf.set(folder.id, driveId);
      return folder.id;
    }
    const shortcut = found.find((f) => f.shortcutDetails?.targetMimeType === FOLDER_MIME && f.shortcutDetails.targetId);
    if (shortcut?.shortcutDetails?.targetId) return this.folderById(shortcut.shortcutDetails.targetId);
    if (!create) throw new MissingFolderError(name);
    return this.createFolder(name, parentId);
  }

  /**
   * Check that an ID names a folder the user can see (following a shortcut) and return the
   * folder's ID. Folders in Shared Drives still need the GSync Teams add-on.
   */
  async folderById(id: string): Promise<string> {
    const fields = "id,mimeType,trashed,driveId,shortcutDetails(targetId,targetMimeType)";
    let f = (await this.req(`${API}/files/${encodeURIComponent(id)}?fields=${fields}`)).json as ShortcutOrFolder;
    if (f.mimeType === SHORTCUT_MIME && f.shortcutDetails?.targetId) {
      f = (await this.req(`${API}/files/${encodeURIComponent(f.shortcutDetails.targetId)}?fields=${fields}`)).json as ShortcutOrFolder;
    }
    if (f.mimeType !== FOLDER_MIME) throw new Error(`Drive item ${id} is not a folder.`);
    if (f.trashed) throw new Error(`Drive folder ${id} is in the trash.`);
    if (f.driveId) {
      if (!this.sharedDriveResolver) throw new Error("Folders in Shared Drives need the GSync Teams add-on.");
      this.driveOf.set(f.id, f.driveId);
    }
    return f.id;
  }

  /**
   * Set by the GSync Teams add-on: turns a Shared Drive's name into its id.
   * Without it, folders under "Shared drives/" can't be synced.
   */
  sharedDriveResolver: ((name: string) => Promise<string>) | null = null;

  /** Note that a folder belongs to a Shared Drive, so listings ask that drive. */
  registerSharedDrive(folderId: string, driveId: string): void {
    this.driveOf.set(folderId, driveId);
  }

  /**
   * Authorized Google Drive API request, with GSync's retries. For add-ons: only Google Drive API
   * addresses, and no headers that would replace GSync's sign-in.
   */
  async request(
    url: string,
    opts: { method?: string; body?: string | ArrayBuffer; contentType?: string; headers?: Record<string, string>; retry?: boolean } = {}
  ): Promise<RequestUrlResponse> {
    assertDriveUrl(url);
    for (const name of Object.keys(opts.headers ?? {})) {
      if (MANAGED_HEADERS.has(name.toLowerCase())) throw new Error(`GSync add-on requests can't set the ${name} header.`);
    }
    return this.req(url, opts);
  }

  /**
   * Resolve a folder path, creating missing folders. "Obsidian/My Vault" is under My Drive;
   * "Shared drives/Company/Notes" is inside the Shared Drive named "Company".
   * With `create: false` a missing folder is not created: GSync passes it once a folder has been
   * synced, because a new empty folder in its place would look as if every file was deleted.
   */
  async ensureFolderPath(path: string, opts: { create?: boolean } = {}): Promise<string> {
    const byId = folderIdFromSpec(path);
    if (byId) {
      const key = `id:${byId}`;
      const hit = this.pathCache.get(key);
      if (hit) return hit;
      const id = await this.folderById(byId);
      this.pathCache.set(key, id);
      return id;
    }
    const segments = path.split(/[/\\]/).map((s) => s.trim()).filter(Boolean);
    const key = segments.join("/");
    const cached = this.pathCache.get(key);
    if (cached) return cached;
    let parent = "root";
    let rest = segments;
    if (segments[0]?.toLowerCase() === SHARED_DRIVES) {
      if (!segments[1]) throw new Error('Add the Shared Drive\'s name after "Shared drives/".');
      if (!this.sharedDriveResolver) throw new Error("Folders in Shared Drives need the GSync Teams add-on.");
      parent = await this.sharedDriveResolver(segments[1]);
      this.driveOf.set(parent, parent);
      rest = segments.slice(2);
    }
    try {
      for (const name of rest) parent = await this.ensureChildFolder(parent, name, opts.create !== false);
    } catch (e) {
      if (e instanceof MissingFolderError) {
        throw new MissingFolderError(
          `The Drive folder "${segments.join("/")}" is missing (moved, renamed or deleted in Drive). ` +
            "GSync stopped instead of treating every synced file as deleted, and changed nothing. " +
            "Restore the folder, or enter its new location in GSync's settings. To start over in a new empty folder, enter the folder again in GSync's settings."
        );
      }
      throw e;
    }
    this.pathCache.set(key, parent);
    return parent;
  }

  /** What the signed-in user may do in a folder. */
  async folderAccess(folderId: string): Promise<FolderAccess> {
    const r = await this.req(`${API}/files/${encodeURIComponent(folderId)}?fields=driveId,capabilities(canAddChildren,canEdit,canShare)`);
    const f = r.json as { driveId?: string; capabilities?: { canAddChildren?: boolean; canEdit?: boolean; canShare?: boolean } };
    const c = f.capabilities ?? {};
    return { canEdit: c.canAddChildren !== false && c.canEdit !== false, inSharedDrive: !!f.driveId, canShare: !!c.canShare };
  }

  /**
   * List every file under a folder. `skip` gets each item's path inside the folder; a skipped
   * folder isn't walked at all. Folders are listed a few at a time, and `progress` reports how
   * far the listing has got.
   */
  async listTree(
    rootId: string,
    opts: { skip?: (path: string, isFolder: boolean) => boolean; progress?: (folders: number, items: number) => void } = {}
  ): Promise<RemoteTree> {
    const files = new Map<string, RemoteFile>();
    const folders = new Map<string, string>([["", rootId]]);
    const duplicates = new Map<string, RemoteFile[]>();
    const visited = new Set<string>([rootId]);
    const warnings: string[] = [];
    const queue: [string, string][] = [["", rootId]];
    let listedFolders = 0, items = 0;
    const visit = async (prefix: string, id: string) => {
      const children = await this.listChildren(id);
      listedFolders++;
      items += children.length;
      opts.progress?.(listedFolders, items);
      for (const f of children) {
        // Hidden files and folders (.obsidian, .git, .trash ...) are never part of note sync,
        // so don't spend requests walking them. Settings sync lists the config folder itself.
        if (f.name.startsWith(".")) continue;
        const path = prefix ? `${prefix}/${f.name}` : f.name;
        const isFolder = f.mimeType === FOLDER_MIME;
        if (opts.skip?.(path, isFolder)) continue;
        if (isFolder) {
          const driveId = this.driveOf.get(id);
          if (driveId) this.driveOf.set(f.id, driveId);
          if (!folders.has(path)) folders.set(path, f.id);
          else if (folders.get(path) !== f.id) {
            // Two Drive folders with the same name: list both, so files in the second one don't
            // look deleted. New files go to the first one found.
            warnings.push(`Two Drive folders have the same path; GSync reads both: ${path}`);
          }
          if (!visited.has(f.id)) {
            visited.add(f.id);
            queue.push([path, f.id]);
          }
        } else if (f.mimeType.startsWith("application/vnd.google-apps.")) {
          continue; // Google Docs/Sheets etc. can't be downloaded as files
        } else if (files.has(path)) {
          warnings.push(`Duplicate name in Drive, ignoring extra copy: ${path}`);
          duplicates.set(path, [...(duplicates.get(path) ?? []), f]);
        } else {
          files.set(path, f);
        }
      }
    };
    // A few folders at a time: much faster for big trees, gentle on Drive's rate limits.
    const running = new Set<Promise<void>>();
    while (queue.length || running.size) {
      while (queue.length && running.size < LIST_CONCURRENCY) {
        const [prefix, id] = queue.shift() as [string, string];
        const task: Promise<void> = visit(prefix, id).finally(() => running.delete(task));
        running.add(task);
      }
      if (!running.size) continue;
      try {
        await Promise.race(running);
      } catch (e) {
        await Promise.allSettled(running); // let the other listings finish before giving up
        throw e;
      }
    }
    return { files, folders, warnings, duplicates };
  }

  downloadChunks(file: RemoteFile, onProgress?: ByteProgress, chunkSize?: number): AsyncGenerator<ArrayBuffer> {
    return downloadChunks((url, options) => this.req(url, options), file, onProgress, chunkSize);
  }

  uploadChunks(size: number, chunks: BinarySource, target: UploadTarget, onProgress?: ByteProgress, chunkSize?: number): Promise<RemoteFile> {
    return uploadChunks((url, options) => this.req(url, options), size, chunks, target, onProgress, chunkSize);
  }

  /**
   * Whether Drive's changes feed covers this folder: folders in My Drive owned by this account,
   * and folders in a Shared Drive. Folders shared with you are listed in full every time.
   */
  async changesUsable(rootId: string): Promise<{ usable: boolean; driveId?: string }> {
    const r = await this.req(`${API}/files/${encodeURIComponent(rootId)}?fields=driveId,ownedByMe`);
    const f = r.json as { driveId?: string; ownedByMe?: boolean };
    if (f.driveId) return { usable: true, driveId: f.driveId };
    return { usable: f.ownedByMe === true };
  }

  /** The current position in Drive's changes feed. */
  async startPageToken(driveId?: string): Promise<string> {
    const params = new URLSearchParams({ supportsAllDrives: "true" });
    if (driveId) params.set("driveId", driveId);
    const r = await this.req(`${API}/changes/startPageToken?${params.toString()}`);
    const token = (r.json as { startPageToken?: string }).startPageToken;
    if (!token) throw new Error("Drive did not return a changes position; retry sync");
    return token;
  }

  /** Every change since `token`, and the position to start from next time. */
  async listChanges(token: string, driveId?: string): Promise<{ changes: DriveChange[]; newStartPageToken: string }> {
    const changes: DriveChange[] = [];
    let pageToken = token;
    for (;;) {
      const params = new URLSearchParams({
        pageToken,
        pageSize: "1000",
        includeRemoved: "true",
        supportsAllDrives: "true",
        fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${FIELDS},parents,trashed))`,
      });
      if (driveId) {
        params.set("driveId", driveId);
        params.set("includeItemsFromAllDrives", "true");
      }
      const r = await this.req(`${API}/changes?${params.toString()}`);
      const body = r.json as { changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string };
      if (!Array.isArray(body?.changes)) throw new Error("Drive returned a changes page without changes; retry sync");
      changes.push(...body.changes);
      if (body.nextPageToken) { pageToken = body.nextPageToken; continue; }
      if (!body.newStartPageToken) throw new Error("Drive's changes feed ended without a new position; retry sync");
      return { changes, newStartPageToken: body.newStartPageToken };
    }
  }

  /**
   * Ask Drive about one file directly. Used before deleting a local note because a listing no
   * longer shows it: a listing can miss a file, a direct answer says whether it's really gone.
   */
  async fileStatus(id: string): Promise<FileStatus> {
    try {
      const r = await this.req(`${API}/files/${encodeURIComponent(id)}?fields=id,trashed,parents`);
      const f = r.json as { trashed?: boolean; parents?: string[] };
      return { exists: true, trashed: f.trashed === true, parents: f.parents ?? [] };
    } catch (e) {
      if (e instanceof DriveApiError && e.status === 404) return { exists: false, trashed: false, parents: [] };
      throw e;
    }
  }

  async getFile(id: string): Promise<RemoteFile> {
    return (await this.req(`${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}`)).json as RemoteFile;
  }

  async download(id: string): Promise<ArrayBuffer> {
    const r = await this.req(`${API}/files/${id}?alt=media`);
    return r.arrayBuffer;
  }

  /**
   * Upload a new file. `modifiedTime` (RFC 3339) is the local file's modified time, so Drive
   * and the other devices see when the note was last edited, not when it was uploaded.
   * `createdTime` (RFC 3339) is kept in the file's properties, for the same reason.
   */
  async createFile(name: string, parentId: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string): Promise<RemoteFile> {
    const { contentType, body } = multipartBody(withTimes({ name, parents: [parentId] }, modifiedTime, createdTime), data);
    const r = await this.req(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, {
      method: "POST",
      contentType,
      body,
    });
    return r.json as RemoteFile;
  }

  /**
   * Replace a file's contents. With `modifiedTime`, Drive also keeps the local modified time;
   * with `createdTime`, the created-time property is set too.
   */
  async updateFile(id: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string): Promise<RemoteFile> {
    if (!modifiedTime && !createdTime) {
      const r = await this.req(`${UPLOAD}/files/${id}?uploadType=media&fields=${FIELDS}`, {
        method: "PATCH",
        contentType: "application/octet-stream",
        body: data,
      });
      return r.json as RemoteFile;
    }
    const { contentType, body } = multipartBody(withTimes({}, modifiedTime, createdTime), data);
    const r = await this.req(`${UPLOAD}/files/${id}?uploadType=multipart&fields=${FIELDS}`, {
      method: "PATCH",
      contentType,
      body,
    });
    return r.json as RemoteFile;
  }

  /**
   * Set only a file's created-time property; the contents are not sent. Drive may move the
   * modified time on any change, so a `modifiedTime` given here is set in the same request.
   */
  async setCreatedTime(id: string, createdTime: string, modifiedTime?: string): Promise<RemoteFile> {
    const r = await this.req(`${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}`, {
      method: "PATCH",
      contentType: "application/json",
      body: JSON.stringify(withTimes({}, modifiedTime, createdTime)),
    });
    return r.json as RemoteFile;
  }

  /** Moves to Drive's trash (recoverable for 30 days), never hard-deletes. */
  async trash(id: string): Promise<void> {
    await this.req(`${API}/files/${id}`, {
      method: "PATCH",
      contentType: "application/json",
      body: JSON.stringify({ trashed: true }),
    });
  }
}
