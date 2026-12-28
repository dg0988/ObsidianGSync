import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { runSync, SyncState, RETIME_MAX_BYTES } from '../src/sync';
import { msToDriveTime, driveTimeToMs, FUTURE_TOLERANCE_MS } from '../src/modified-time';
import { DriveClient } from '../src/drive';
import { uploadSessionMetadata } from '../src/drive-transfer';
import { md5 } from '@noble/hashes/legacy.js';

// Modified times travel with the files: uploads send the local time to Drive, downloads give
// the file Drive's time. Desktop/iOS path; Android installs staged copies (see transfer.test.ts).
(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);
const iso = (ms: number) => new Date(ms).toISOString();

const JAN_2020 = Date.UTC(2020, 0, 2, 3, 4, 5);
const MAR_2021 = Date.UTC(2021, 2, 4, 5, 6, 7);
const MAY_2022 = Date.UTC(2022, 4, 6, 7, 8, 9);
const JUL_2023 = Date.UTC(2023, 6, 8, 9, 10, 11);

/** In-memory vault whose writes keep a given modified time, like Obsidian's DataWriteOptions. */
function fakeVault(initial: Record<string, { text: string | Uint8Array; mtime: number }>) {
  let now = Date.UTC(2025, 0, 1); // "now" stays in the past so every time here is plausible
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const bytesOf = (t: string | Uint8Array) => (typeof t === 'string' ? enc(t) : t);
  for (const [p, f] of Object.entries(initial)) data.set(p, { bytes: bytesOf(f.text), mtime: f.mtime });
  /** Paths whose cached TFile.stat lags behind the disk, like Obsidian's index right after a write. */
  const staleStat = new Map<string, { mtime: number; size: number }>();
  const writes: { path: string; options?: { mtime?: number } }[] = [];
  const write = (p: string, b: ArrayBuffer, options?: { mtime?: number }) => {
    writes.push({ path: p, options });
    data.set(p, { bytes: new Uint8Array(b.slice(0)), mtime: options?.mtime ?? (now += 1000) });
  };
  const stat = (p: string) => {
    const f = data.get(p);
    return f ? { type: 'file' as const, mtime: f.mtime, size: f.bytes.length, ctime: 0 } : null;
  };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: { ...stat(p), ...staleStat.get(p) } });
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
    modifyBinary: async (f: { path: string }, b: ArrayBuffer, options?: { mtime?: number }) => write(f.path, b, options),
    createBinary: async (p: string, b: ArrayBuffer, options?: { mtime?: number }) => write(p, b, options),
    createFolder: async () => {},
  };
  /** Paths open in an editor tab. */
  const open = new Set<string>();
  const workspace = {
    iterateAllLeaves: (callback: (leaf: { view: { file?: { path: string } } }) => void) => {
      for (const p of open) callback({ view: { file: { path: p } } });
      callback({ view: {} }); // a tab with no file, such as the graph view
    },
  };
  const app = { vault, workspace, fileManager: { trashFile: async (f: { path: string }) => { data.delete(f.path); } } };
  const edit = (p: string, text: string, mtime: number) => data.set(p, { bytes: enc(text), mtime });
  return { app, data, writes, edit, staleStat, open, text: (p: string) => dec(data.get(p)!.bytes), mtime: (p: string) => data.get(p)?.mtime };
}

/** In-memory Drive. A write without modifiedTime gets the server's "now", like real Drive. */
function fakeDrive(initial: Record<string, { text: string | Uint8Array; modifiedTime: string }>) {
  let n = 0;
  let now = Date.UTC(2025, 6, 1);
  const files = new Map<string, { id: string; bytes: Uint8Array; modifiedTime: string }>();
  const bytesOf = (t: string | Uint8Array) => (typeof t === 'string' ? enc(t) : t);
  for (const [p, f] of Object.entries(initial)) files.set(p, { id: `f${++n}`, bytes: bytesOf(f.text), modifiedTime: f.modifiedTime });
  const sent: { path: string; modifiedTime?: string }[] = [];
  const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, '0')).join('');
  const meta = (path: string) => {
    const f = files.get(path)!;
    return { id: f.id, name: path.split('/').pop()!, mimeType: 'text/plain', md5Checksum: md5Hex(f.bytes), modifiedTime: f.modifiedTime, size: String(f.bytes.length) };
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id)!;
  const store = (path: string, id: string, data: ArrayBuffer, modifiedTime?: string) => {
    sent.push({ path, modifiedTime });
    files.set(path, { id, bytes: new Uint8Array(data.slice(0)), modifiedTime: modifiedTime ?? iso(now += 1000) });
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
    createFile: async (name: string, parent: string, data: ArrayBuffer, modifiedTime?: string) =>
      store(`${parent}/${name}`, `f${++n}`, data, modifiedTime),
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string) => {
      const [path] = byId(id);
      return store(path, id, data, modifiedTime);
    },
    trash: async (id: string) => { files.delete(byId(id)[0]); },
  };
  /** Another device uploaded: new bytes and/or a new time. */
  const put = (p: string, text: string | Uint8Array, modifiedTime: string) => {
    const old = files.get(p);
    files.set(p, { id: old?.id ?? `f${++n}`, bytes: bytesOf(text), modifiedTime });
  };
  return { drive, files, sent, put, text: (p: string) => dec(files.get(p)!.bytes) };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };
const sync = (v: ReturnType<typeof fakeVault>, d: ReturnType<typeof fakeDrive>, state: SyncState) =>
  runSync(v.app as any, d.drive as any, settings, state, hooks);

/** Both sides hold a.md with these times, already synced (as the patched version records it). */
async function synced(mtime: number, remoteTime: string, text: string | Uint8Array = 'A') {
  const v = fakeVault({ 'a.md': { text, mtime } });
  const d = fakeDrive({ 'Notes/a.md': { text, modifiedTime: remoteTime } });
  const state: SyncState = {};
  const first = await sync(v, d, state);
  assert.deepEqual(first.errors, []);
  v.writes.length = 0;
  d.sent.length = 0;
  return { v, d, state };
}

// ---- time conversion ------------------------------------------------------------

test('a local time becomes an RFC 3339 Drive time', () => {
  assert.equal(msToDriveTime(JAN_2020), '2020-01-02T03:04:05.000Z');
});

test('a missing, zero, negative or non-finite local time gives no Drive time', () => {
  assert.equal(msToDriveTime(undefined), undefined);
  assert.equal(msToDriveTime(0), undefined);
  assert.equal(msToDriveTime(-1), undefined);
  assert.equal(msToDriveTime(NaN), undefined);
  assert.equal(msToDriveTime(Infinity), undefined);
  assert.equal(msToDriveTime(9e15), undefined, 'beyond what Date can hold');
});

test('a local time up to a day ahead of this clock is sent; later than that is not', () => {
  const now = JUL_2023;
  assert.equal(msToDriveTime(now + FUTURE_TOLERANCE_MS, now), iso(now + FUTURE_TOLERANCE_MS));
  assert.equal(msToDriveTime(now + FUTURE_TOLERANCE_MS + 1, now), undefined);
});

test('a Drive time becomes a local time, in any zone it is written in', () => {
  assert.equal(driveTimeToMs('2020-01-02T03:04:05.000Z'), JAN_2020);
  assert.equal(driveTimeToMs('2020-01-02T12:04:05.000+09:00'), JAN_2020);
});

test('a missing, unreadable, zone-less, 1970 or far-future Drive time gives no local time', () => {
  assert.equal(driveTimeToMs(undefined), undefined);
  assert.equal(driveTimeToMs(''), undefined);
  assert.equal(driveTimeToMs('not a time'), undefined);
  assert.equal(driveTimeToMs('2020-01-02T03:04:05'), undefined, 'without a zone it would be read in this device\'s zone');
  assert.equal(driveTimeToMs('1970-01-01T00:00:00.000Z'), undefined);
  assert.equal(driveTimeToMs(iso(JUL_2023 + FUTURE_TOLERANCE_MS + 1), JUL_2023), undefined);
});

// ---- uploads ------------------------------------------------------------------

test('a new local file is uploaded with its local modified time', async () => {
  const v = fakeVault({ 'a.md': { text: 'A', mtime: JAN_2020 } });
  const d = fakeDrive({});
  const r = await sync(v, d, {});
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.sent, [{ path: 'Notes/a.md', modifiedTime: iso(JAN_2020) }]);
  assert.equal(v.mtime('a.md'), JAN_2020, 'uploading does not touch the local time');
});

test('a changed local file is uploaded with its new local modified time', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  v.edit('a.md', 'A2', MAR_2021);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 1);
  assert.deepEqual(d.sent, [{ path: 'Notes/a.md', modifiedTime: iso(MAR_2021) }]);
  assert.equal(state['a.md'].remoteTime, iso(MAR_2021), 'the record keeps the time Drive now has');
});

test('a file edited while it is read for upload is not sent with a time from before the edit', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  v.edit('a.md', 'A2', MAR_2021);
  const read = v.app.vault.readBinary;
  v.app.vault.readBinary = async (f) => { const b = await read(f); v.edit('a.md', 'A3', MAY_2022); return b; };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.deepEqual(d.sent, []);
});

// ---- downloads ----------------------------------------------------------------

test('a new Drive file is downloaded with Drive\'s modified time', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(JAN_2020) } });
  const state: SyncState = {};
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('a.md'), 'A');
  assert.equal(v.mtime('a.md'), JAN_2020);
  assert.equal(state['a.md'].localMtime, JAN_2020);
  assert.equal(state['a.md'].remoteTime, iso(JAN_2020));
});

test('a changed Drive file is downloaded with Drive\'s new modified time', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A2', iso(MAR_2021));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.downloaded, 1);
  assert.equal(v.text('a.md'), 'A2');
  assert.equal(v.mtime('a.md'), MAR_2021);
  assert.deepEqual(d.sent, [], 'a download does not upload the time back');
});

test('a Drive file without a usable time is written as before, with no time option', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: '' } });
  const r = await sync(v, d, {});
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, [{ path: 'a.md', options: undefined }]);
});

// ---- time-only changes ---------------------------------------------------------

test('when only Drive\'s time changed, the local file takes that time without a download', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021)); // same bytes, so the same md5
  let downloads = 0;
  const download = d.drive.download;
  d.drive.download = async (id: string) => { downloads++; return download(id); };
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(downloads, 0);
  assert.equal(r.retimed, 1, 'counted as a time change');
  assert.equal(r.downloaded, 0, 'not counted as a download');
  assert.equal(v.text('a.md'), 'A');
  assert.equal(v.mtime('a.md'), MAR_2021);
  assert.equal(state['a.md'].localMtime, MAR_2021, 'the new local time is recorded, so it is not seen as a local edit');
  assert.equal(state['a.md'].remoteTime, iso(MAR_2021));
  assert.deepEqual(d.sent, []);
  const again = await sync(v, d, state);
  assert.equal(again.uploaded + again.downloaded + again.retimed, 0, 'the next sync has nothing to do');
});

test('after a time change, a cached stat that still shows the old time is not taken for an edit', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  await sync(v, d, state);
  v.staleStat.set('a.md', { mtime: JAN_2020, size: 1 }); // Obsidian's index has not caught up
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded + again.downloaded + again.retimed, 0);
  assert.deepEqual(d.sent, []);
});

test('an edit Obsidian\'s cache has not seen yet is not taken over by a time change, and is uploaded next', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  v.edit('a.md', 'B', MAY_2022); // on disk
  v.staleStat.set('a.md', { mtime: JAN_2020, size: 1 }); // the cache still matches the record
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  assert.equal(r.retimed, 0);
  assert.equal(state['a.md'].localMtime, JAN_2020, 'nothing is recorded');
  v.staleStat.clear();
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded, 1);
  assert.equal(d.text('Notes/a.md'), 'B');
  assert.equal(v.mtime('a.md'), MAY_2022, 'the edit keeps its own time');
});

test('a time-only change is skipped when the local file already has that time', async () => {
  const { v, d, state } = await synced(MAR_2021, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const r = await sync(v, d, state);
  assert.equal(r.retimed, 0);
  assert.deepEqual(v.writes, []);
  assert.equal(state['a.md'].remoteTime, iso(MAR_2021));
});

test('a time-only change is skipped for files above the size limit; the time is remembered', async () => {
  const big = new Uint8Array(RETIME_MAX_BYTES + 1);
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020), big);
  d.put('Notes/a.md', big, iso(MAR_2021));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 0);
  assert.deepEqual(v.writes, []);
  assert.equal(v.mtime('a.md'), JAN_2020);
  assert.equal(state['a.md'].remoteTime, iso(MAR_2021));
});

test('a time-only change with an unusable Drive time leaves the file alone and remembers the time', async () => {
  for (const bad of ['not a time', iso(Date.now() + 2 * FUTURE_TOLERANCE_MS)]) {
    const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
    d.put('Notes/a.md', 'A', bad);
    const r = await sync(v, d, state);
    assert.deepEqual(r.errors, [], bad);
    assert.deepEqual(v.writes, [], bad);
    assert.equal(state['a.md'].remoteTime, bad, bad);
  }
});

test('a Drive file with no time at all leaves the file and the record alone', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', '');
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  assert.equal(state['a.md'].remoteTime, iso(JAN_2020));
});

test('a file edited while its contents are read for a time change is not rewritten', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const read = v.app.vault.readBinary;
  v.app.vault.readBinary = async (f) => { const b = await read(f); v.edit('a.md', 'A edited', MAY_2022); return b; };
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.deepEqual(v.writes, []);
  assert.equal(v.text('a.md'), 'A edited');
});

test('a file that disappears before a time change is reported, not recreated', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const stat = v.app.vault.adapter.stat;
  v.app.vault.adapter.stat = async (p) => (p === 'a.md' ? null : stat(p));
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /Local file missing/);
  assert.deepEqual(v.writes, []);
});

test('an edit that lands right after a time change is not recorded as synced', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const modify = v.app.vault.modifyBinary;
  v.app.vault.modifyBinary = async (f, b, o) => { await modify(f, b, o); v.edit('a.md', 'B', MAY_2022); }; // same size
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /retry sync/);
  assert.equal(r.retimed, 0);
  assert.equal(state['a.md'].localMtime, JAN_2020, 'the record still points before the edit');
  v.app.vault.modifyBinary = modify;
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded, 1, 'the edit is uploaded on the next sync');
  assert.equal(d.text('Notes/a.md'), 'B');
});

test('a file system that stores times to the second still counts as a kept time, and the next sync has nothing to do', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021 + 500));
  const modify = v.app.vault.modifyBinary;
  v.app.vault.modifyBinary = async (f, b, o) => modify(f, b, { mtime: Math.floor(o!.mtime! / 1000) * 1000 });
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 1);
  assert.equal(v.mtime('a.md'), MAR_2021);
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded + again.downloaded + again.retimed, 0);
});

test('a change of size right after a time change is not recorded as synced', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const modify = v.app.vault.modifyBinary;
  v.app.vault.modifyBinary = async (f, b, o) => { await modify(f, b, o); v.edit('a.md', 'A longer', MAR_2021); }; // same time
  const r = await sync(v, d, state);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /retry sync/);
  assert.equal(r.retimed, 0);
  assert.equal(state['a.md'].localSize, 1, 'the record still holds the size before the edit');
});

test('a Drive time within the slack of this clock is left for a later sync, so an edit made now cannot pass for it', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(Date.now()));
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 0);
  assert.deepEqual(v.writes, []);
  assert.equal(state['a.md'].remoteTime, iso(JAN_2020), 'not remembered, so a later sync applies it');
});

test('a time change is left for a later sync while the file is open in an editor tab', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  v.open.add('a.md');
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 0);
  assert.deepEqual(v.writes, []);
  assert.equal(state['a.md'].remoteTime, iso(JAN_2020), 'not remembered, so a later sync applies it');
  v.open.clear();
  const again = await sync(v, d, state);
  assert.deepEqual(again.errors, []);
  assert.equal(again.retimed, 1, 'applied once the tab is closed');
  assert.equal(v.mtime('a.md'), MAR_2021);
});

test('a file deleted in Drive is deleted here even when the cached stat still shows the time before a time change', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  await sync(v, d, state);
  v.staleStat.set('a.md', { mtime: JAN_2020, size: 1 });
  d.files.delete('Notes/a.md');
  const first = await sync(v, d, state);
  assert.deepEqual(first.errors, []);
  assert.equal(first.uploaded, 0, 'not taken for a local edit and uploaded while waiting');
  assert.equal(v.data.has('a.md'), true, 'kept for the wait before deleting');
  state['a.md'].missingSince = Date.now() - 6 * 60 * 1000;
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(v.data.has('a.md'), false);
  assert.equal(r.uploaded, 0, 'not taken for a local edit and uploaded again');
});

test('in a view-only folder, an edit the cache has not seen is not taken over by a time change, and is kept as a copy next', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  const viewOnly = { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: true };
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  v.edit('a.md', 'B', MAY_2022);
  v.staleStat.set('a.md', { mtime: JAN_2020, size: 1 });
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, viewOnly);
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 0);
  assert.deepEqual(v.writes, []);
  assert.equal(v.text('a.md'), 'B');
  v.staleStat.clear();
  const again = await runSync(v.app as any, d.drive as any, settings, state, hooks, viewOnly);
  assert.deepEqual(again.errors, []);
  assert.equal(v.text('a.md'), 'A', 'Drive\'s version is restored');
  assert.equal(again.readOnlyKept.length, 1, 'the edit is kept as a copy');
});

test('records from older versions (no Drive time) only learn the time; the local file is not touched', async () => {
  const v = fakeVault({ 'a.md': { text: 'A', mtime: JAN_2020 } });
  const d = fakeDrive({ 'Notes/a.md': { text: 'A', modifiedTime: iso(MAY_2022) } });
  const state: SyncState = {};
  await sync(v, d, state);
  delete state['a.md'].remoteTime; // as saved by GSync 1.1.6
  v.writes.length = 0;
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.writes, []);
  assert.equal(v.mtime('a.md'), JAN_2020);
  assert.equal(state['a.md'].remoteTime, iso(MAY_2022));
});

test('a local edit wins over a time-only change in Drive', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  v.edit('a.md', 'A local', MAY_2022);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 1);
  assert.equal(d.text('Notes/a.md'), 'A local');
  assert.deepEqual(d.sent, [{ path: 'Notes/a.md', modifiedTime: iso(MAY_2022) }]);
  assert.equal(v.mtime('a.md'), MAY_2022);
});

test('a time-only change in a view-only folder also gives the local file Drive\'s time', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A', iso(MAR_2021));
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: true });
  assert.deepEqual(r.errors, []);
  assert.equal(r.retimed, 1);
  assert.equal(v.mtime('a.md'), MAR_2021);
  assert.deepEqual(d.sent, []);
});

test('in a view-only folder, a local edit is replaced by Drive\'s version with Drive\'s time', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  v.edit('a.md', 'A local', MAY_2022);
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: true });
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('a.md'), 'A');
  assert.equal(v.mtime('a.md'), JAN_2020);
  assert.equal(r.readOnlyKept.length, 1, 'the local edit is kept as a copy');
});

// ---- conflicts -----------------------------------------------------------------

test('in a conflict, the copy keeps Drive\'s time and the original is uploaded with the local time', async () => {
  const { v, d, state } = await synced(JAN_2020, iso(JAN_2020));
  d.put('Notes/a.md', 'A from Drive', iso(MAR_2021));
  v.edit('a.md', 'A local', MAY_2022);
  const r = await sync(v, d, state);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.conflicts, ['a.md']);
  const copy = [...v.data.keys()].find((p) => p.includes('(conflict '))!;
  assert.equal(v.text(copy), 'A from Drive');
  assert.equal(v.mtime(copy), MAR_2021);
  assert.equal(v.mtime('a.md'), MAY_2022);
  assert.deepEqual(d.sent, [
    { path: `Notes/${copy}`, modifiedTime: iso(MAR_2021) },
    { path: 'Notes/a.md', modifiedTime: iso(MAY_2022) },
  ]);
});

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

test('createFile puts modifiedTime in the multipart metadata', async () => {
  const { drive, sent } = recordingClient();
  await drive.createFile('a.md', 'parent1', enc('A').buffer, iso(JAN_2020));
  assert.equal(sent[0].method, 'POST');
  assert.match(sent[0].url, /uploadType=multipart/);
  assert.deepEqual(metadataOf(sent[0]), { name: 'a.md', parents: ['parent1'], modifiedTime: iso(JAN_2020) });
  assert.ok(bodyText(sent[0]).includes('\r\n\r\nA\r\n--'), 'the file bytes follow the metadata');
});

test('createFile without a time sends the same metadata as before', async () => {
  const { drive, sent } = recordingClient();
  await drive.createFile('a.md', 'parent1', enc('A').buffer);
  assert.deepEqual(metadataOf(sent[0]), { name: 'a.md', parents: ['parent1'] });
});

test('updateFile with a time sends a multipart PATCH carrying modifiedTime', async () => {
  const { drive, sent } = recordingClient();
  await drive.updateFile('f1', enc('A').buffer, iso(JAN_2020));
  assert.equal(sent[0].method, 'PATCH');
  assert.match(sent[0].url, /\/files\/f1\?uploadType=multipart/);
  assert.match(sent[0].contentType!, /^multipart\/related; boundary=/);
  assert.deepEqual(metadataOf(sent[0]), { modifiedTime: iso(JAN_2020) });
  const boundary = sent[0].contentType!.split('boundary=')[1];
  const body = bodyText(sent[0]);
  assert.ok(body.includes('\r\n\r\nA\r\n--' + boundary + '--'), 'the file bytes follow the metadata and the body is closed');
});

test('updateFile without a time sends the plain media PATCH as before', async () => {
  const { drive, sent } = recordingClient();
  await drive.updateFile('f1', enc('A').buffer);
  assert.equal(sent[0].method, 'PATCH');
  assert.match(sent[0].url, /\/files\/f1\?uploadType=media/);
  assert.equal(sent[0].contentType, 'application/octet-stream');
  assert.equal(bodyText(sent[0]), 'A');
});

test('a resumable upload session carries modifiedTime when there is one', () => {
  assert.deepEqual(uploadSessionMetadata({ name: 'a.md', parentId: 'p1', modifiedTime: iso(JAN_2020) }),
    { name: 'a.md', parents: ['p1'], modifiedTime: iso(JAN_2020) });
  assert.deepEqual(uploadSessionMetadata({ id: 'f1', modifiedTime: iso(JAN_2020) }), { modifiedTime: iso(JAN_2020) });
  assert.deepEqual(uploadSessionMetadata({ name: 'a.md', parentId: 'p1' }), { name: 'a.md', parents: ['p1'] });
  assert.deepEqual(uploadSessionMetadata({ id: 'f1' }), {});
});
