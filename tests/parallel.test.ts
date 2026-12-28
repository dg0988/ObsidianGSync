import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { runSync, SyncState } from '../src/sync';
import { filesAtOnce } from '../src/transfer-settings';

const P = Platform as { isAndroidApp: boolean; isMobile?: boolean };
P.isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const tick = () => new Promise((r) => setTimeout(r, 2));

function vaultWith(files: Record<string, string>) {
  let clock = 1000;
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const folders: string[] = [];
  for (const [k, v] of Object.entries(files)) data.set(k, { bytes: enc(v), mtime: ++clock });
  const stat = (p: string) => { const f = data.get(p); return f ? { type: 'file' as const, mtime: f.mtime, size: f.bytes.length, ctime: 0 } : null; };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const vault = {
    configDir: '.obsidian',
    adapter: { stat: async (p: string) => stat(p), exists: async (p: string) => data.has(p) },
    getFiles: () => [...data.keys()].map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : folders.includes(p) ? {} : null),
    readBinary: async (f: { path: string }) => data.get(f.path)!.bytes.slice().buffer,
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => { data.set(f.path, { bytes: new Uint8Array(b), mtime: ++clock }); },
    createBinary: async (p: string, b: ArrayBuffer) => { await tick(); data.set(p, { bytes: new Uint8Array(b), mtime: ++clock }); },
    createFolder: async (p: string) => {
      await tick();
      if (folders.includes(p)) throw new Error('Folder already exists.');
      folders.push(p);
    },
  };
  return { app: { vault, fileManager: { trashFile: async () => {} } }, data, folders };
}

function slowDrive(remote: Record<string, string> = {}) {
  let n = 0, inFlight = 0;
  const stats = { maxInFlight: 0, folders: [] as string[] };
  const meta = (id: string, name: string, bytes: Uint8Array) => ({ id, name, mimeType: 'text/plain', md5Checksum: `m${id}`, modifiedTime: '', size: String(bytes.length) });
  const files = new Map(Object.entries(remote).map(([p, v]) => [p, meta(`r${++n}`, p.split('/').pop()!, enc(v))]));
  const busy = async <T>(f: () => T) => {
    inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    await tick();
    inFlight--;
    return f();
  };
  const drive = {
    ensureFolderPath: async (p: string) => p,
    createFolder: async (name: string, parent: string) => busy(() => { stats.folders.push(`${parent}/${name}`); return `${parent}/${name}`; }),
    listTree: async (root: string) => ({ files: new Map([...files].map(([p, f]) => [p.slice(root.length + 1), f])), folders: new Map([['', root]]), warnings: [] }),
    createFile: async (name: string, parent: string, data: ArrayBuffer) => busy(() => meta(`f${++n}`, name, new Uint8Array(data))),
    download: async () => busy(() => enc('remote').buffer),
    getFile: async () => { throw new Error('not used'); },
    fileStatus: async () => ({ exists: true, trashed: false, parents: [] }),
  };
  return { drive, stats };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16, maxDeletesPerSync: 50 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };
const scope = { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: false };
const tenNotes = () => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n${i}.md`, String(i)]));

test('"Files at once": Auto is 4 on desktop and 2 on iPhone/iPad; values are kept to 1-8', () => {
  assert.equal(filesAtOnce(undefined), 4);
  assert.equal(filesAtOnce(0), 4);
  assert.equal(filesAtOnce(0, true), 2);
  assert.equal(filesAtOnce('3'), 3);
  assert.equal(filesAtOnce(99), 8);
  assert.equal(filesAtOnce(-2, true), 2);
  assert.equal(filesAtOnce('junk'), 4);
});

test('desktop uploads 4 files at a time by default, and 1 when set to 1', async () => {
  const v = vaultWith(tenNotes());
  const d = slowDrive();
  const r = await runSync(v.app as any, d.drive as any, settings, {} as SyncState, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(r.uploaded, 10);
  assert.equal(d.stats.maxInFlight, 4);
  const one = slowDrive();
  await runSync(vaultWith(tenNotes()).app as any, one.drive as any, { ...settings, filesAtOnce: 1 }, {} as SyncState, hooks, scope);
  assert.equal(one.stats.maxInFlight, 1);
});

test('iPhone/iPad default to 2 files at a time', async () => {
  P.isMobile = true;
  try {
    const ios = slowDrive();
    await runSync(vaultWith(tenNotes()).app as any, ios.drive as any, settings, {} as SyncState, hooks, scope);
    assert.equal(ios.stats.maxInFlight, 2);
  } finally { P.isMobile = false; }
});

test('files going to the same new folder create it once, in Drive and on this device', async () => {
  const v = vaultWith({ 'Daily/a.md': 'A', 'Daily/b.md': 'B', 'Daily/c.md': 'C', 'Daily/d.md': 'D' });
  const d = slowDrive({ 'Notes/Inbox/x.md': 'X', 'Notes/Inbox/y.md': 'Y', 'Notes/Inbox/z.md': 'Z' });
  const r = await runSync(v.app as any, d.drive as any, settings, {} as SyncState, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.stats.folders, ['Notes/Daily'], 'one Drive folder for four uploads');
  assert.deepEqual(v.folders, ['Inbox'], 'one local folder for three downloads');
  assert.equal(r.uploaded + r.downloaded, 7);
});

test('progress is saved during a parallel sync, one save at a time', async () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}.md`, String(i)]));
  let saving = 0, overlap = false, saves = 0;
  const checkpoint = async () => {
    if (saving) overlap = true;
    saving++; saves++;
    await tick();
    saving--;
  };
  await runSync(vaultWith(many).app as any, slowDrive().drive as any, settings, {} as SyncState, { ...hooks, checkpoint }, scope);
  assert.ok(saves >= 2, `saved ${saves} times`);
  assert.equal(overlap, false);
});
