import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { runSync, SyncState, RETIME_MAX_BYTES, CREATED_TIMES_STOPPED_WARNING, syncWideWarnings } from '../src/sync';
import { CREATED_TIME_PROPERTY, FUTURE_TOLERANCE_MS } from '../src/modified-time';
import { DriveClient } from '../src/drive';
import { DRIVE_FILE_FIELDS } from '../src/remote-metadata';
import { uploadSessionMetadata } from '../src/drive-transfer';
import { md5 } from '@noble/hashes/legacy.js';

// Created times travel with the files too. Drive has no writable created time, so it is kept in
// the file's properties. The earliest created time wins: a copy, an import or a download makes a
// file look newer than it is, never older. Desktop/iOS path; Android is in transfer.test.ts.
(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);
const iso = (ms: number) => new Date(ms).toISOString();

const JAN_2020 = Date.UTC(2020, 0, 2, 3, 4, 5);
const MAR_2021 = Date.UTC(2021, 2, 4, 5, 6, 7);
const MAY_2022 = Date.UTC(2022, 4, 6, 7, 8, 9);
const JUL_2023 = Date.UTC(2023, 6, 8, 9, 10, 11);
const SEP_2024 = Date.UTC(2024, 8, 10, 11, 12, 13);

type Times = { mtime?: number; ctime?: number };

/**
 * In-memory vault. Writes keep the given modified and created times, like Obsidian's
 * DataWriteOptions on Windows, macOS and iOS. A new file written without a created time gets
 * "now"; an existing file keeps its created time. `keepsCtime: false` is a device that cannot
 * set created times (Obsidian does nothing there on Linux).
 */
function fakeVault(initial: Record<string, { text: string | Uint8Array; mtime: number; ctime: number }>, opts: { keepsCtime?: boolean } = {}) {
  const keepsCtime = opts.keepsCtime ?? true;
  let now = Date.UTC(2025, 0, 1); // "now" stays in the past so every time here is plausible
  const data = new Map<string, { bytes: Uint8Array; mtime: number; ctime: number }>();
  const bytesOf = (t: string | Uint8Array) => (typeof t === 'string' ? enc(t) : t);
  for (const [p, f] of Object.entries(initial)) data.set(p, { bytes: bytesOf(f.text), mtime: f.mtime, ctime: f.ctime });
  const writes: { path: string; options?: Times }[] = [];
  const write = (p: string, b: ArrayBuffer, options?: Times) => {
    writes.push({ path: p, options });
    const old = data.get(p);
    const mtime = options?.mtime ?? (now += 1000);
    let ctime = old ? old.ctime : (now += 1000);
    if (keepsCtime && options?.ctime !== undefined) ctime = options.ctime;
    data.set(p, { bytes: new Uint8Array(b.slice(0)), mtime, ctime });
  };
  const stat = (p: string) => {
    const f = data.get(p);
    return f ? { type: 'file' as const, mtime: f.mtime, ctime: f.ctime, size: f.bytes.length } : null;
  };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const adapter = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => data.has(p),
    readBinary: async (p: string) => data.get(p)!.bytes.slice().buffer,
    copy: async (from: string, to: string) => { data.set(to, { ...data.get(from)! }); },
  };
  const vault = {
    configDir: '.obsidian',
    adapter,
    getFiles: () => [...data.keys()].map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : null),
    readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer, options?: Times) => write(f.path, b, options),
    createBinary: async (p: string, b: ArrayBuffer, options?: Times) => write(p, b, options),
    createFolder: async () => {},
  };
  /** Paths open in an editor tab. */
  const open = new Set<string>();
  const workspace = {
    iterateAllLeaves: (callback: (leaf: { view: { file?: { path: string } } }) => void) => {
      for (const p of open) callback({ view: { file: { path: p } } });
    },
  };
  const app = { vault, workspace, fileManager: { trashFile: async (f: { path: string }) => { data.delete(f.path); } } };
  const edit = (p: string, text: string, mtime: number) => { const f = data.get(p)!; data.set(p, { ...f, bytes: enc(text), mtime }); };
  return {
    app, data, writes, open, edit,
    text: (p: string) => dec(data.get(p)!.bytes),
    mtime: (p: string) => data.get(p)?.mtime,
    ctime: (p: string) => data.get(p)?.ctime,
  };
}

/**
 * In-memory Drive. Properties stay when the contents are replaced, like real Drive.
 * `bumpsTimeOnMetadata` makes a metadata-only change move modifiedTime to "now";
 * `ignoresPutBack` also ignores a modifiedTime sent with it; `dropsProperties` keeps no created
 * time sent as metadata only.
 */
type DriveOpts = { bumpsTimeOnMetadata?: boolean; ignoresPutBack?: boolean; dropsProperties?: boolean };
function fakeDrive(initial: Record<string, { text: string | Uint8Array; modifiedTime: string; createdTime?: string }>, opts: DriveOpts = {}) {
  let n = 0;
  let now = Date.UTC(2025, 6, 1);
  const files = new Map<string, { id: string; bytes: Uint8Array; modifiedTime: string; createdTime?: string }>();
  const bytesOf = (t: string | Uint8Array) => (typeof t === 'string' ? enc(t) : t);
  for (const [p, f] of Object.entries(initial)) files.set(p, { id: `f${++n}`, bytes: bytesOf(f.text), modifiedTime: f.modifiedTime, createdTime: f.createdTime });
  /** Every write: which call, which file, and the times it carried. */
  const sent: Record<string, string>[] = [];
  const log = (call: string, path: string, modifiedTime?: string, createdTime?: string) => {
    const entry: Record<string, string> = { call, path };
    if (modifiedTime) entry.modifiedTime = modifiedTime;
    if (createdTime) entry.createdTime = createdTime;
    sent.push(entry);
  };
  const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, '0')).join('');
  const meta = (path: string) => {
    const f = files.get(path)!;
    const m: Record<string, unknown> = { id: f.id, name: path.split('/').pop()!, mimeType: 'text/plain', md5Checksum: md5Hex(f.bytes), modifiedTime: f.modifiedTime, size: String(f.bytes.length) };
    if (f.createdTime !== undefined) m.properties = { [CREATED_TIME_PROPERTY]: f.createdTime };
    return m;
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id)!;
  const store = (call: string, path: string, id: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) => {
    log(call, path, modifiedTime, createdTime);
    const old = files.get(path);
    files.set(path, { id, bytes: new Uint8Array(data.slice(0)), modifiedTime: modifiedTime ?? iso(now += 1000), createdTime: createdTime ?? old?.createdTime });
    return meta(path);
  };
  const drive = {
    ensureFolderPath: async (p: string) => p,
    createFolder: async (name: string, parent: string) => `${parent}/${name}`,
    listTree: async (root: string) => {
      const out = new Map<string, ReturnType<typeof meta>>();
      for (const path of files.keys()) if (path.startsWith(root + '/')) out.set(path.slice(root.length + 1), meta(path));
      return { files: out, folders: new Map([['', root]]), warnings: [] };
    },
    download: async (id: string) => byId(id)[1].bytes.slice().buffer,
    getFile: async (id: string) => meta(byId(id)[0]),
    fileStatus: async (id: string) => ({ exists: [...files.values()].some((f) => f.id === id), trashed: false, parents: [] as string[] }),
    createFile: async (name: string, parent: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) =>
      store('create', `${parent}/${name}`, `f${++n}`, data, modifiedTime, createdTime),
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) =>
      store('update', byId(id)[0], id, data, modifiedTime, createdTime),
    setCreatedTime: async (id: string, createdTime: string, modifiedTime?: string) => {
      const [path, f] = byId(id);
      log('metadata', path, modifiedTime, createdTime);
      if (!opts.dropsProperties) f.createdTime = createdTime;
      if (modifiedTime && !opts.ignoresPutBack) f.modifiedTime = modifiedTime;
      else if (opts.bumpsTimeOnMetadata) f.modifiedTime = iso(now += 1000);
      return meta(path);
    },
    trash: async (id: string) => { files.delete(byId(id)[0]); },
  };
  /** Another device uploaded new bytes and/or times. */
  const put = (p: string, text: string | Uint8Array, modifiedTime: string, createdTime?: string) => {
    const old = files.get(p);
    files.set(p, { id: old?.id ?? `f${++n}`, bytes: bytesOf(text), modifiedTime, createdTime: createdTime ?? old?.createdTime });
  };
  /** Another device changed only the created time. */
  const setCreated = (p: string, createdTime: string) => { files.get(p)!.createdTime = createdTime; };
  return {
    drive, files, sent, put, setCreated,
    text: (p: string) => dec(files.get(p)!.bytes),
    createdTime: (p: string) => files.get(p)?.createdTime,
    modifiedTime: (p: string) => files.get(p)?.modifiedTime,
  };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };
const viewOnly = { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: true };
const sync = (v: ReturnType<typeof fakeVault>, d: ReturnType<typeof fakeDrive>, state: SyncState, scope?: typeof viewOnly) =>
  runSync(v.app as any, d.drive as any, settings, state, hooks, scope);

/** Nothing was written on either side. */
function nothingDone(r: Awaited<ReturnType<typeof sync>>, v: ReturnType<typeof fakeVault>, d: ReturnType<typeof fakeDrive>) {
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded + r.downloaded + r.retimed + r.conflicts.length, 0);
  assert.deepEqual(v.writes, []);
  assert.deepEqual(d.sent, []);
}

/** Both sides hold a.md with these times, already synced; the write logs are cleared. */
async function synced(local: { mtime: number; ctime: number }, remote: { modifiedTime: string; createdTime?: string }, text: string | Uint8Array = 'A', opts: { keepsCtime?: boolean } = {}, driveOpts: DriveOpts = {}) {
  const v = fakeVault({ 'a.md': { text, ...local } }, opts);
  const d = fakeDrive({ 'Notes/a.md': { text, ...remote } }, driveOpts);
  const state: SyncState = {};
  const first = await sync(v, d, state);
  assert.deepEqual(first.errors, []);
  v.writes.length = 0;
  d.sent.length = 0;
  return { v, d, state };
}

/** Both sides hold a.md with the same times and nothing left to do. */
const settled = (text: string | Uint8Array = 'A', opts: { keepsCtime?: boolean } = {}) =>
  synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) }, text, opts);

// ---- Drive requests ------------------------------------------------------------

type Sent = { url: string; method?: string; contentType?: string; body?: string | ArrayBuffer };
function recordingClient() {
  const drive = new DriveClient(async () => 'token');
  const sent: Sent[] = [];
  (drive as unknown as { req: (u: string, o: Omit<Sent, 'url'>) => Promise<unknown> }).req = async (url, opts = {}) => {
    sent.push({ url, ...opts });
    return { json: { id: 'f1' } };
  };
  return { drive, sent };
}
const bodyText = (s: Sent) => (typeof s.body === 'string' ? s.body : dec(s.body!));
const metadataOf = (s: Sent) => JSON.parse(bodyText(s).split('\r\n\r\n')[1].split('\r\n')[0]);

test('createFile puts the created time in the file\'s properties, next to modifiedTime', async () => {
  const { drive, sent } = recordingClient();
  await drive.createFile('a.md', 'parent1', enc('A').buffer, iso(MAY_2022), iso(JAN_2020));
  assert.deepEqual(metadataOf(sent[0]), {
    name: 'a.md', parents: ['parent1'], modifiedTime: iso(MAY_2022), properties: { [CREATED_TIME_PROPERTY]: iso(JAN_2020) },
  });
});

test('updateFile with only a created time sends a multipart PATCH whose metadata holds just that property', async () => {
  const { drive, sent } = recordingClient();
  await drive.updateFile('f1', enc('A').buffer, undefined, iso(JAN_2020));
  assert.equal(sent[0].method, 'PATCH');
  assert.match(sent[0].url, /\/files\/f1\?uploadType=multipart/);
  assert.deepEqual(metadataOf(sent[0]), { properties: { [CREATED_TIME_PROPERTY]: iso(JAN_2020) } });
});

test('setCreatedTime changes only metadata: a JSON PATCH with the property, and modifiedTime only when given', async () => {
  const { drive, sent } = recordingClient();
  await drive.setCreatedTime('f1', iso(JAN_2020));
  await drive.setCreatedTime('f1', iso(JAN_2020), iso(MAY_2022));
  for (const s of sent) {
    assert.equal(s.method, 'PATCH');
    assert.match(s.url, /\/drive\/v3\/files\/f1\?/, 'the metadata endpoint, not the upload one');
    assert.equal(s.contentType, 'application/json');
    assert.ok(new URL(s.url).searchParams.get('fields')!.includes('properties'), 'the reply carries the property back');
  }
  assert.deepEqual(JSON.parse(sent[0].body as string), { properties: { [CREATED_TIME_PROPERTY]: iso(JAN_2020) } });
  assert.deepEqual(JSON.parse(sent[1].body as string), { modifiedTime: iso(MAY_2022), properties: { [CREATED_TIME_PROPERTY]: iso(JAN_2020) } });
});

test('the file metadata fields asked of Drive include properties', () => {
  assert.ok(DRIVE_FILE_FIELDS.split(',').includes('properties'));
});

test('the created time property fits Drive\'s limit of 124 bytes for key and value', () => {
  assert.ok(enc(CREATED_TIME_PROPERTY + iso(JAN_2020)).length <= 124);
});

// ---- uploads and downloads -------------------------------------------------------

test('a new local file is uploaded with its local created time', async () => {
  const v = fakeVault({ 'a.md': { text: 'A', mtime: MAY_2022, ctime: JAN_2020 } });
  const d = fakeDrive({});
  const state: SyncState = {};
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'create', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) }]);
  v.writes.length = 0;
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a new Drive file is downloaded with Drive\'s created time', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) } });
  const state: SyncState = {};
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), MAY_2022);
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a new Drive file without a created time is written with no created-time option', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } });
  const r = await sync(v, d, {});
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, [{ path: 'a.md', options: { mtime: MAY_2022 } }]);
});

test('an upload sends the earlier of the local and Drive created times', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) });
  v.edit('a.md', 'A2', JUL_2023);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'update', path: 'Notes/a.md', modifiedTime: iso(JUL_2023), createdTime: iso(JAN_2020) }]);
});

test('after an upload that kept Drive\'s earlier created time, the local file takes that time', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) });
  v.edit('a.md', 'A2', JUL_2023);
  await sync(v, d, state);
  v.writes.length = 0;
  d.sent.length = 0;
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), JUL_2023, 'the modified time stays');
  assert.deepEqual(d.sent, []);
});

test('a download keeps the local created time when it is earlier than Drive\'s', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) });
  d.put('Notes/a.md', 'A2', iso(JUL_2023), iso(MAR_2021));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.downloaded, 1);
  assert.equal(v.text('a.md'), 'A2');
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), JUL_2023);
});

test('a download gives the local file Drive\'s created time when Drive\'s is earlier', async () => {
  const { v, d, state } = await settled();
  d.put('Notes/a.md', 'A2', iso(JUL_2023), iso(JAN_2020));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
});

// ---- created-time-only changes ---------------------------------------------------

test('when only Drive\'s created time became earlier, the local file takes it without a download and keeps its modified time', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(JAN_2020));
  let downloads = 0;
  const download = d.drive.download;
  d.drive.download = async (id: string) => { downloads++; return download(id); };
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(downloads, 0);
  assert.equal(r.retimed, 1, 'counted as a time change');
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), MAY_2022);
  assert.equal(v.text('a.md'), 'A');
  assert.deepEqual(d.sent, []);
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a later created time in Drive does not replace an earlier local one, which is sent back to Drive', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(JUL_2023));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  assert.equal(v.ctime('a.md'), MAR_2021);
  assert.deepEqual(d.sent, [{ call: 'metadata', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) }]);
});

test('a local created time earlier than Drive\'s is sent to Drive as metadata only, keeping Drive\'s modified time', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  // The first sync matched the contents; this one sends the time.
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 0, 'the contents are not uploaded again');
  assert.equal(r.retimed, 1);
  assert.deepEqual(d.sent, [{ call: 'metadata', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) }]);
  assert.equal(d.createdTime('Notes/a.md'), iso(JAN_2020));
  assert.equal(d.modifiedTime('Notes/a.md'), iso(MAY_2022));
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a local created time is sent to Drive when Drive has none', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022) });
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'metadata', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) }]);
});

test('a created time is sent in one request together with Drive\'s modified time, so a Drive that moves it on a metadata change keeps it', async () => {
  const v = fakeVault({ 'a.md': { text: 'A', mtime: MAY_2022, ctime: JAN_2020 } });
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } }, { bumpsTimeOnMetadata: true });
  const state: SyncState = {};
  await sync(v, d, state);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [
    { call: 'metadata', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) },
  ]);
  assert.equal(d.modifiedTime('Notes/a.md'), iso(MAY_2022));
  v.writes.length = 0;
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a created-time request that Drive applied but whose answer was lost leaves Drive\'s and the local modified time as they were', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) }, 'A', {}, { bumpsTimeOnMetadata: true });
  const setCreatedTime = d.drive.setCreatedTime;
  d.drive.setCreatedTime = async (id: string, createdTime: string, modifiedTime?: string) => {
    await setCreatedTime(id, createdTime, modifiedTime);
    throw new Error('network error after Drive applied the change');
  };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  d.drive.setCreatedTime = setCreatedTime;
  assert.equal(d.modifiedTime('Notes/a.md'), iso(MAY_2022), 'Drive\'s modified time did not move');
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(v.mtime('a.md'), MAY_2022, 'the local modified time did not take the time of the request');
  assert.equal(d.modifiedTime('Notes/a.md'), iso(MAY_2022));
  assert.equal(d.createdTime('Notes/a.md'), iso(JAN_2020));
});

test('a created time sent while Drive\'s contents changed is not recorded, so the new contents are downloaded next', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const setCreatedTime = d.drive.setCreatedTime;
  d.drive.setCreatedTime = async (id: string, createdTime: string, modifiedTime?: string) => {
    d.put('Notes/a.md', 'A from another device', iso(JUL_2023));
    return setCreatedTime(id, createdTime, modifiedTime);
  };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  d.drive.setCreatedTime = setCreatedTime;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.downloaded, 1);
  assert.equal(v.text('a.md'), 'A from another device');
});

test('a local edit made while a created time is being sent is not recorded as synced', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const setCreatedTime = d.drive.setCreatedTime;
  d.drive.setCreatedTime = async (id: string, createdTime: string, modifiedTime?: string) => {
    v.edit('a.md', 'A edited', JUL_2023);
    return setCreatedTime(id, createdTime, modifiedTime);
  };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  d.drive.setCreatedTime = setCreatedTime;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded, 1);
  assert.equal(d.text('Notes/a.md'), 'A edited');
});

test('records from older versions (no created time recorded) still take Drive\'s earlier created time', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(JAN_2020));
  delete state['a.md'].remoteCtime; // as saved by a version without created times
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
});

test('on a device that cannot set created times, the rewrite is tried once and not repeated', async () => {
  const { v, d, state } = await settled('A', { keepsCtime: false });
  d.setCreated('Notes/a.md', iso(JAN_2020));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.writes.length, 1);
  assert.equal(v.ctime('a.md'), MAR_2021, 'this device kept its own created time');
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a created-time change and a modified-time change in Drive are applied in one write', async () => {
  const { v, d, state } = await settled();
  d.put('Notes/a.md', 'A', iso(JUL_2023), iso(JAN_2020)); // same bytes
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 1);
  assert.deepEqual(v.writes, [{ path: 'a.md', options: { mtime: JUL_2023, ctime: JAN_2020 } }]);
});

test('a created-time change is left for a later sync while the file is open in an editor tab', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(JAN_2020));
  v.open.add('a.md');
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  v.open.clear();
  await sync(v, d, state);
  assert.equal(v.ctime('a.md'), JAN_2020);
});

test('a created-time change is skipped for files above the size limit; the time is remembered', async () => {
  const big = new Uint8Array(RETIME_MAX_BYTES + 1);
  const { v, d, state } = await settled(big);
  d.setCreated('Notes/a.md', iso(JAN_2020));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  assert.equal(state['a.md'].remoteCtime, iso(JAN_2020));
});

test('an unusable created time in Drive is not given to the local file', async () => {
  for (const bad of ['2020-01-02T03:04:05', 'not a time', iso(Date.now() + 2 * FUTURE_TOLERANCE_MS)]) {
    const { v, d, state } = await settled();
    d.setCreated('Notes/a.md', bad);
    const r = await sync(v, d, state);
    assert.deepEqual(r.errors, [], bad);
    assert.deepEqual(v.writes, [], bad);
    assert.equal(v.ctime('a.md'), MAR_2021, bad);
  }
});

test('an unusable local created time is not sent to Drive', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: 0 }, { modifiedTime: iso(MAY_2022) });
  nothingDone(await sync(v, d, state), v, d);
});

test('a local created time up to 2 seconds earlier than Drive\'s is not sent', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021 + 1500) });
  nothingDone(await sync(v, d, state), v, d);
});

test('a created time in Drive up to 2 seconds earlier than the local one is not taken', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(MAR_2021 - 1500));
  nothingDone(await sync(v, d, state), v, d);
  assert.equal(v.ctime('a.md'), MAR_2021);
});

// ---- view-only folders and conflicts --------------------------------------------

test('in a view-only folder, Drive\'s earlier created time is taken', async () => {
  const { v, d, state } = await settled();
  d.setCreated('Notes/a.md', iso(JAN_2020));
  const r = await sync(v, d, state, viewOnly);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
});

test('in a view-only folder, a local created time is never sent to Drive', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const r = await sync(v, d, state, viewOnly);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, []);
});

test('in a conflict, the copy keeps Drive\'s created time and the original is uploaded with the earlier of both', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  d.put('Notes/a.md', 'A from Drive', iso(JUL_2023), iso(JAN_2020));
  v.edit('a.md', 'A local', SEP_2024);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.conflicts, ['a.md']);
  const copy = [...v.data.keys()].find((p) => p.includes('(conflict '))!;
  assert.equal(v.ctime(copy), JAN_2020);
  assert.deepEqual(d.sent, [
    { call: 'create', path: `Notes/${copy}`, modifiedTime: iso(JUL_2023), createdTime: iso(JAN_2020) },
    { call: 'update', path: 'Notes/a.md', modifiedTime: iso(SEP_2024), createdTime: iso(JAN_2020) },
  ]);
});

// ---- review fixes ----------------------------------------------------------------

test('a resumable upload session sends the created time only for a new file', () => {
  assert.deepEqual(uploadSessionMetadata({ name: 'a.md', parentId: 'p1', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) }),
    { name: 'a.md', parents: ['p1'], modifiedTime: iso(MAY_2022), properties: { [CREATED_TIME_PROPERTY]: iso(JAN_2020) } });
  assert.deepEqual(uploadSessionMetadata({ id: 'f1', modifiedTime: iso(MAY_2022) }), { modifiedTime: iso(MAY_2022) });
});

test('a new local file with an unusable created time is uploaded without one', async () => {
  const v = fakeVault({ 'a.md': { text: 'A', mtime: MAY_2022, ctime: 0 } });
  const d = fakeDrive({});
  const r = await sync(v, d, {});
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'create', path: 'Notes/a.md', modifiedTime: iso(MAY_2022) }]);
});

test('an edited file with an unusable created time is uploaded without one when Drive has none', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: 0 }, { modifiedTime: iso(MAY_2022) });
  v.edit('a.md', 'A2', JUL_2023);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'update', path: 'Notes/a.md', modifiedTime: iso(JUL_2023) }]);
});

test('placeholder created times from before 1980-01-02 are neither sent nor taken', async () => {
  const fatEpoch = Date.UTC(1980, 0, 1, 12);
  const sending = await synced({ mtime: MAY_2022, ctime: fatEpoch }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const sent = await sync(sending.v, sending.d, sending.state);
  assert.deepEqual(sent.errors, []);
  assert.deepEqual(sending.d.sent, [], 'the placeholder is not sent');
  assert.equal(sending.v.ctime('a.md'), MAR_2021, 'the local file takes Drive\'s real time instead');
  for (const placeholder of [iso(0), iso(fatEpoch)]) {
    const { v, d, state } = await settled();
    d.setCreated('Notes/a.md', placeholder);
    const r = await sync(v, d, state);
    assert.deepEqual(r.errors, [], placeholder);
    assert.deepEqual(v.writes, [], placeholder);
    assert.equal(v.ctime('a.md'), MAR_2021, placeholder);
  }
});

test('while a modified-time change from Drive waits (file open), no created time is sent, so the change is not lost', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  d.put('Notes/a.md', 'A', iso(JUL_2023)); // same bytes, new modified time
  v.open.add('a.md');
  const waiting = await sync(v, d, state);
  assert.deepEqual(waiting.errors, []);
  assert.deepEqual(d.sent, []);
  assert.deepEqual(v.writes, []);
  v.open.clear();
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.mtime('a.md'), JUL_2023, 'the waiting change arrives');
  await sync(v, d, state);
  assert.equal(d.createdTime('Notes/a.md'), iso(JAN_2020), 'and then the created time is sent');
  assert.equal(d.modifiedTime('Notes/a.md'), iso(JUL_2023));
});

test('a file another device uploaded after the listing gets no created time, so its new modified time is not put back', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const listTree = d.drive.listTree;
  d.drive.listTree = async (root: string) => {
    const listed = await listTree(root);
    d.put('Notes/a.md', 'A from another device', iso(JUL_2023));
    return listed;
  };
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [], 'no created time was sent');
  assert.equal(d.modifiedTime('Notes/a.md'), iso(JUL_2023), 'Drive keeps the other device\'s modified time');
  d.drive.listTree = listTree;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.downloaded, 1);
  assert.equal(v.text('a.md'), 'A from another device');
  assert.equal(v.mtime('a.md'), JUL_2023);
});

test('a file whose Drive modified time alone changed after the listing gets no created time, so the new time is not put back', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const listTree = d.drive.listTree;
  d.drive.listTree = async (root: string) => {
    const listed = await listTree(root);
    d.put('Notes/a.md', 'A', iso(JUL_2023)); // same bytes
    return listed;
  };
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, []);
  assert.equal(d.modifiedTime('Notes/a.md'), iso(JUL_2023));
});

test('a file whose Drive created time changed after the listing gets no created time, so an earlier one from another device stays', async () => {
  const EARLIER = Date.UTC(2019, 0, 1);
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  const listTree = d.drive.listTree;
  d.drive.listTree = async (root: string) => {
    const listed = await listTree(root);
    d.setCreated('Notes/a.md', iso(EARLIER));
    return listed;
  };
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, []);
  assert.equal(d.createdTime('Notes/a.md'), iso(EARLIER));
  d.drive.listTree = listTree;
  await sync(v, d, state);
  assert.equal(v.ctime('a.md'), EARLIER, 'the next sync gives the local file the earlier time');
});

test('Drive\'s contents changing with the same modified time while a created time is sent is not recorded', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) }, 'A', {}, { bumpsTimeOnMetadata: true });
  const setCreatedTime = d.drive.setCreatedTime;
  d.drive.setCreatedTime = async (id: string, createdTime: string, modifiedTime?: string) => {
    await setCreatedTime(id, createdTime, modifiedTime);
    // Same modified time, so only the contents check can see the change.
    d.put('Notes/a.md', 'A from another device', iso(MAY_2022));
    return d.drive.getFile(id);
  };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  d.drive.setCreatedTime = setCreatedTime;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.downloaded, 1);
  assert.equal(v.text('a.md'), 'A from another device');
});

/** a.md and b.md both have a local created time to send, to a Drive that will not keep a modified time put back. */
async function putBackIgnored() {
  const v = fakeVault({
    'a.md': { text: 'A', mtime: MAY_2022, ctime: JAN_2020 },
    'b.md': { text: 'B', mtime: MAY_2022, ctime: JAN_2020 },
  });
  const d = fakeDrive({
    'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) },
    'Notes/b.md': { text: 'B', modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) },
  }, { bumpsTimeOnMetadata: true, ignoresPutBack: true });
  // Its own settings: the stop is saved in them.
  const ownSettings = { ...settings };
  const state: SyncState = {};
  const run = () => runSync(v.app as any, d.drive as any, ownSettings, state, hooks);
  // The first sync records both files; the second sends a.md's created time.
  await run();
  d.sent.length = 0;
  const stopped = await run();
  return { v, d, run, ownSettings, stopped };
}

test('when Drive will not keep a modified time put back, sending created times stops at that file', async () => {
  const { d, stopped } = await putBackIgnored();
  assert.equal(stopped.errors.length, 1);
  assert.match(stopped.errors[0], /did not keep the modified time/);
  assert.match(stopped.errors[0], /see "Created times" in GSync's settings/, 'the user sees this error, not the warning');
  assert.deepEqual(d.sent.map((s) => s.path), ['Notes/a.md'], 'b.md was not touched');
});

test('once Drive did not keep a modified time put back, later syncs send no created times on their own', async () => {
  const { v, d, run, ownSettings } = await putBackIgnored();
  assert.equal(ownSettings.createdTimesStopped, true, 'the stop is saved with the settings');
  v.writes.length = 0;
  d.sent.length = 0;
  const later = await run();
  assert.deepEqual(later.errors, []);
  assert.deepEqual(d.sent, [], 'b.md was not touched');
});

test('once created times are stopped, one warning for the whole sync says uploads still send them and how to undo the stop', async () => {
  const { run, ownSettings } = await putBackIgnored();
  const later = await run();
  assert.deepEqual(later.warnings, [], 'not repeated by each folder pair');
  assert.deepEqual(syncWideWarnings(ownSettings), [CREATED_TIMES_STOPPED_WARNING]);
  assert.match(CREATED_TIMES_STOPPED_WARNING, /Uploads still send them/);
  assert.match(CREATED_TIMES_STOPPED_WARNING, /press "Send again" next to "Created times" in GSync's settings/);
});

test('once the stop is undone, the next sync sends created times on their own again', async () => {
  const { d, run, ownSettings } = await putBackIgnored();
  ownSettings.createdTimesStopped = false;
  d.sent.length = 0;
  await run();
  assert.deepEqual(d.sent.map((s) => [s.call, s.path]), [['metadata', 'Notes/b.md']]);
});

test('if Drive moves a modified time again after the stop is undone, created times stop again', async () => {
  const { run, ownSettings } = await putBackIgnored();
  ownSettings.createdTimesStopped = false;
  const again = await run();
  assert.equal(again.errors.length, 1);
  assert.match(again.errors[0], /b\.md.*did not keep the modified time/);
  assert.equal(ownSettings.createdTimesStopped, true);
});

test('without a stop, a sync has no created-time warning', () => {
  assert.deepEqual(syncWideWarnings({ ...settings }), []);
});

test('once created times are stopped, an upload still sends the created time', async () => {
  const { v, d, run } = await putBackIgnored();
  v.edit('b.md', 'B2', JUL_2023);
  d.sent.length = 0;
  const later = await run();
  assert.deepEqual(later.errors, []);
  assert.deepEqual(d.sent.filter((s) => s.path === 'Notes/b.md'), [
    { call: 'update', path: 'Notes/b.md', modifiedTime: iso(JUL_2023), createdTime: iso(JAN_2020) },
  ]);
});

test('once Drive did not keep a modified time put back, this device keeps its own modified time', async () => {
  const { v, run } = await putBackIgnored();
  v.writes.length = 0;
  await run();
  assert.deepEqual(v.writes, []);
  assert.equal(v.mtime('a.md'), MAY_2022);
});

test('after an editor saves by replacing the file, the local file takes Drive\'s earlier created time again', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) });
  // A temp file renamed over the note: new contents and a new created time.
  v.data.set('a.md', { bytes: enc('A2'), mtime: JUL_2023, ctime: SEP_2024 });
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 1);
  assert.equal(d.createdTime('Notes/a.md'), iso(JAN_2020), 'Drive keeps the earlier time');
  await sync(v, d, state);
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), JUL_2023, 'the modified time stays');
});

test('a created time Drive did not keep is not sent again for that file', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) }, 'A', {}, { dropsProperties: true });
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /did not keep the created time/);
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a file downloaded when Drive has no created time does not send the download time, even after an edit', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } });
  const state: SyncState = {};
  await sync(v, d, state);
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
  v.edit('a.md', 'A2', JUL_2023);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'update', path: 'Notes/a.md', modifiedTime: iso(JUL_2023) }]);
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('a file downloaded without a created time takes one that arrives in Drive later, and is no longer marked as downloaded', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } });
  const state: SyncState = {};
  await sync(v, d, state);
  d.setCreated('Notes/a.md', iso(JAN_2020));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(state['a.md'].ctimeFromDownload, undefined);
});

test('on a device that cannot set created times, a file downloaded without one stays marked as downloaded after Drive gets one', async () => {
  const v = fakeVault({}, { keepsCtime: false });
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } });
  const state: SyncState = {};
  await sync(v, d, state);
  d.setCreated('Notes/a.md', iso(JAN_2020));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.notEqual(v.ctime('a.md'), JAN_2020, 'this device kept the download time');
  assert.equal(state['a.md'].ctimeFromDownload, true);
});

test('a conflict copy made when Drive has no created time does not send the copy\'s own', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022) });
  d.put('Notes/a.md', 'A from Drive', iso(JUL_2023));
  v.edit('a.md', 'A local', SEP_2024);
  const r = await sync(v, d, state);
  assert.deepEqual(r.conflicts, ['a.md']);
  const copy = [...v.data.keys()].find((p) => p.includes('(conflict '))!;
  assert.equal(d.sent.find((s) => s.path === `Notes/${copy}`)!.createdTime, undefined);
  v.writes.length = 0;
  d.sent.length = 0;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(d.sent.find((s) => s.path === `Notes/${copy}`), undefined);
});

test('after a conflict, the original takes the earlier created time it was uploaded with', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: MAR_2021 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  d.put('Notes/a.md', 'A from Drive', iso(JUL_2023), iso(JAN_2020));
  v.edit('a.md', 'A local', SEP_2024);
  await sync(v, d, state);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
  assert.equal(v.mtime('a.md'), SEP_2024);
});

test('records from older versions send an earlier local created time once, then stop', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  delete state['a.md'].remoteCtime;
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ call: 'metadata', path: 'Notes/a.md', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) }]);
  d.sent.length = 0;
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});

test('records from older versions with a later created time in Drive do not rewrite the local file', async () => {
  const { v, d, state } = await synced({ mtime: MAY_2022, ctime: JAN_2020 }, { modifiedTime: iso(MAY_2022), createdTime: iso(MAR_2021) });
  delete state['a.md'].remoteCtime;
  await sync(v, d, state);
  assert.deepEqual(v.writes, []);
  assert.equal(v.ctime('a.md'), JAN_2020);
});

test('on a device that cannot set created times, a download with Drive\'s created time is tried once', async () => {
  const v = fakeVault({}, { keepsCtime: false });
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022), createdTime: iso(JAN_2020) } });
  const state: SyncState = {};
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.notEqual(v.ctime('a.md'), JAN_2020);
  v.writes.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});
test('on a device that cannot set created times, an upload after an edit does not bring the rewrite back', async () => {
  const { v, d, state } = await settled('A', { keepsCtime: false });
  d.setCreated('Notes/a.md', iso(JAN_2020));
  await sync(v, d, state); // tried once
  v.edit('a.md', 'A2', JUL_2023);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 1);
  v.writes.length = 0;
  d.sent.length = 0;
  nothingDone(await sync(v, d, state), v, d);
});
test('a file with nothing to send costs no disk stat', async () => {
  const { v, d, state } = await settled();
  let stats = 0;
  const stat = v.app.vault.adapter.stat;
  v.app.vault.adapter.stat = async (p: string) => { stats++; return stat(p); };
  nothingDone(await sync(v, d, state), v, d);
  assert.equal(stats, 0);
});