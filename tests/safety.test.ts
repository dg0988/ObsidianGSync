import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { runSync, SyncState } from '../src/sync';
import { DriveClient, DriveApiError, FOLDER_MIME, MissingFolderError } from '../src/drive';
import { md5 } from '@noble/hashes/legacy.js';

// Desktop/iOS code path; Android transfers are covered in transfer.test.ts.
(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);

function fakeVault(initial: Record<string, string>) {
  let clock = 1000;
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
  /** Files on disk that Obsidian's file list hasn't picked up yet. */
  const unlisted = new Set<string>();
  const put = (p: string, bytes: Uint8Array) => data.set(p, { bytes, mtime: ++clock });
  for (const [k, v] of Object.entries(initial)) put(k, enc(v));
  const stat = (p: string) => {
    const f = data.get(p);
    return f ? { type: 'file' as const, mtime: f.mtime, size: f.bytes.length, ctime: 0 } : null;
  };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const isFolder = (p: string) => [...data.keys()].some((k) => k.startsWith(p + '/'));
  const adapter = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => data.has(p) || isFolder(p),
    copy: async (a: string, b: string) => { put(b, data.get(a)!.bytes.slice()); },
    readBinary: async (p: string) => data.get(p)!.bytes.slice().buffer,
    writeBinary: async (p: string, b: ArrayBuffer) => { put(p, new Uint8Array(b.slice(0))); },
  };
  const vault = {
    configDir: '.obsidian',
    adapter,
    getFiles: () => [...data.keys()].filter((k) => !k.startsWith('.obsidian/') && !unlisted.has(k)).map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : isFolder(p) ? {} : null),
    readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => adapter.writeBinary(f.path, b),
    createBinary: async (p: string, b: ArrayBuffer) => adapter.writeBinary(p, b),
    createFolder: async () => {},
  };
  const trashed: string[] = [];
  const app = { vault, fileManager: { trashFile: async (f: { path: string }) => { trashed.push(f.path); data.delete(f.path); } } };
  const text = (p: string) => (data.has(p) ? dec(data.get(p)!.bytes) : undefined);
  return { app, data, text, trashed, unlisted, put: (p: string, s: string) => put(p, enc(s)) };
}

/** In-memory Drive. Folder ids are their full paths; files live at full paths. */
function fakeDrive(initial: Record<string, string>) {
  let n = 0;
  const files = new Map<string, { id: string; bytes: Uint8Array; v: number }>();
  for (const [k, v] of Object.entries(initial)) files.set(k, { id: `f${++n}`, bytes: enc(v), v: 1 });
  const calls = { uploads: [] as string[], trashed: [] as string[], downloads: [] as string[], ensure: [] as { path: string; create?: boolean }[] };
  /** File ids the folder listing leaves out (as if Drive's listing missed them). */
  const hidden = new Set<string>();
  /** Files moved out of every synced folder: id -> parent folder id. */
  const elsewhere = new Map<string, string>();
  /** A listing older than Drive: path -> metadata to list instead of the current one. */
  const stale = new Map<string, ReturnType<typeof meta>>();
  const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, '0')).join('');
  const meta = (path: string) => {
    const f = files.get(path)!;
    return { id: f.id, name: path.split('/').pop()!, mimeType: 'text/plain', md5Checksum: md5Hex(f.bytes), modifiedTime: '', size: String(f.bytes.length) };
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id);
  const drive = {
    ensureFolderPath: async (path: string, opts: { create?: boolean } = {}) => { calls.ensure.push({ path, create: opts.create }); return path; },
    createFolder: async (name: string, parent: string) => `${parent}/${name}`,
    listTree: async (root: string) => {
      const out = new Map<string, ReturnType<typeof meta>>();
      const folders = new Map<string, string>([['', root]]);
      for (const path of files.keys()) {
        if (!path.startsWith(root + '/')) continue;
        const rel = path.slice(root.length + 1);
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.set(parts.slice(0, i).join('/'), `${root}/${parts.slice(0, i).join('/')}`);
        if (hidden.has(files.get(path)!.id)) continue;
        out.set(rel, stale.get(path) ?? meta(path));
      }
      return { files: out, folders, warnings: [] };
    },
    download: async (id: string) => { const [path, f] = byId(id)!; calls.downloads.push(path); return f.bytes.slice().buffer; },
    getFile: async (id: string) => meta(byId(id)![0]),
    fileStatus: async (id: string) => {
      const hit = byId(id);
      if (!hit) return { exists: false, trashed: false, parents: [] as string[] };
      const parent = elsewhere.get(id) ?? hit[0].slice(0, hit[0].lastIndexOf('/'));
      return { exists: true, trashed: false, parents: [parent] };
    },
    createFile: async (name: string, parent: string, data: ArrayBuffer) => {
      const path = `${parent}/${name}`;
      files.set(path, { id: `f${++n}`, bytes: new Uint8Array(data.slice(0)), v: 1 });
      calls.uploads.push(path);
      return meta(path);
    },
    updateFile: async (id: string, data: ArrayBuffer) => {
      const [path, f] = byId(id)!;
      f.bytes = new Uint8Array(data.slice(0));
      f.v++;
      calls.uploads.push(path);
      return meta(path);
    },
    trash: async (id: string) => {
      const [path] = byId(id)!;
      files.delete(path);
      calls.trashed.push(path);
    },
  };
  const text = (p: string) => (files.has(p) ? dec(files.get(p)!.bytes) : undefined);
  const edit = (p: string, s: string) => { const f = files.get(p)!; f.bytes = enc(s); f.v++; };
  const move = (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); };
  return { drive, files, calls, text, edit, move, hidden, elsewhere, stale, meta };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16, maxDeletesPerSync: 50 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };
const scope = { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: false };

/** Five notes, synced once. */
async function synced(extra: Record<string, unknown> = {}) {
  const v = fakeVault({ 'a.md': 'A', 'b.md': 'B', 'c.md': 'C', 'd.md': 'D', 'e.md': 'E' });
  const d = fakeDrive({});
  const state: SyncState = {};
  const s = { ...settings, ...extra };
  const first = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(first.errors, []);
  assert.equal(d.files.size, 5);
  return { v, d, state, s };
}

// ---- deletion limit ----------------------------------------------------------

test('a sync that would delete more files than the limit deletes nothing and says so', async () => {
  const { v, d, state, s } = await synced({ maxDeletesPerSync: 3 });
  for (const p of ['a.md', 'b.md', 'c.md', 'd.md']) v.data.delete(p);
  v.put('new.md', 'N');
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(d.calls.trashed, [], 'nothing trashed in Drive');
  assert.equal(r.heldDeletions, 4);
  assert.match(r.errors[0], /nothing was deleted.*4 in Drive.*deletion limit of 3.*Sync now, allowing deletions/);
  assert.ok(d.files.has('Notes/new.md'), 'everything else still synced');
  assert.ok(state['a.md'], 'held files keep their history, so the next sync asks again');
  assert.equal(v.text('a.md'), undefined, 'held deletions are not undone either');
});

test('"Sync now, allowing deletions" goes past the limit once', async () => {
  const { v, d, state, s } = await synced({ maxDeletesPerSync: 3 });
  for (const p of ['a.md', 'b.md', 'c.md', 'd.md']) v.data.delete(p);
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope, { allowDeletions: true });
  assert.deepEqual(r.errors, []);
  assert.equal(r.deletedRemote, 4);
  assert.deepEqual([...d.files.keys()], ['Notes/e.md']);
});

test('a limit of 0 means no limit, and deletions within the limit go ahead', async () => {
  const { v, d, state, s } = await synced({ maxDeletesPerSync: 0 });
  for (const p of ['a.md', 'b.md', 'c.md']) v.data.delete(p);
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(r.deletedRemote, 3);
  const again = await synced();
  again.v.data.delete('a.md');
  assert.equal((await runSync(again.v.app as any, again.d.drive as any, again.s, again.state, hooks, scope)).deletedRemote, 1);
});

test('settings saved by older versions get the default limit of 50', async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 60; i++) many[`n${i}.md`] = String(i);
  const v = fakeVault(many);
  const d = fakeDrive({});
  const state: SyncState = {};
  const old = { ...settings };
  delete old.maxDeletesPerSync;
  await runSync(v.app as any, d.drive as any, old, state, hooks, scope);
  for (let i = 0; i < 51; i++) v.data.delete(`n${i}.md`);
  const r = await runSync(v.app as any, d.drive as any, old, state, hooks, scope);
  assert.deepEqual(d.calls.trashed, []);
  assert.match(r.errors[0], /deletion limit of 50/);
});

test('an empty vault deletes nothing in Drive, even under the limit', async () => {
  const { v, d, state, s } = await synced();
  v.data.clear(); // e.g. the vault folder didn't load
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(d.calls.trashed, []);
  assert.equal(d.files.size, 5);
  assert.match(r.errors[0], /this device has no files in this folder/);
});

test('an empty Drive folder deletes nothing on this device, even under the limit', async () => {
  const { v, d, state, s } = await synced();
  d.files.clear(); // e.g. the folder was emptied or swapped for another
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(v.trashed, []);
  assert.equal(v.text('a.md'), 'A');
  assert.match(r.errors[0], /the Drive folder has no files/);
});

test('a folder pair counts only its own files, and its message names its Drive folder', async () => {
  const v = fakeVault({ 'Work/a.md': 'A', 'Work/b.md': 'B', 'Work/c.md': 'C', 'other.md': 'O' });
  const d = fakeDrive({});
  const state: SyncState = {};
  const pair = { localPrefix: 'Work', remotePath: 'Team', otherPrefixes: [], readOnly: false };
  await runSync(v.app as any, d.drive as any, { ...settings, maxDeletesPerSync: 2 }, state, hooks, pair);
  for (const p of ['Work/a.md', 'Work/b.md', 'Work/c.md']) v.data.delete(p);
  const r = await runSync(v.app as any, d.drive as any, { ...settings, maxDeletesPerSync: 2 }, state, hooks, pair);
  assert.deepEqual(d.calls.trashed, []);
  assert.match(r.errors[0], /^Team: nothing was deleted/);
});

test('with "Sync deletions" off nothing is counted or held', async () => {
  const { v, d, state, s } = await synced({ propagateDeletes: false });
  v.data.clear();
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('a.md'), 'A', 'files come back, as before');
});

// ---- before deleting a local note --------------------------------------------

test('a note the Drive listing left out is not deleted here when Drive still has it', async () => {
  const { v, d, state, s } = await synced();
  d.hidden.add(d.files.get('Notes/a.md')!.id);
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.equal(v.text('a.md'), 'A');
  assert.deepEqual(v.trashed, []);
  assert.match(r.errors.join('\n'), /a\.md: Drive still has this file, but its folder listing left it out/);
  assert.ok(state['a.md'], 'history kept for the next sync');
});

test('a note moved out of the synced folder in Drive is kept here and uploaded again', async () => {
  const { v, d, state, s } = await synced();
  const id = d.files.get('Notes/a.md')!.id;
  d.move('Notes/a.md', 'Archive/a.md');
  d.elsewhere.set(id, 'Archive');
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('a.md'), 'A');
  assert.equal(d.text('Notes/a.md'), 'A');
  assert.equal(r.uploaded, 1);
  assert.notEqual(state['a.md'].remoteId, id);
});

test('a note renamed in Drive is moved here: the old name goes, the new one arrives', async () => {
  const { v, d, state, s } = await synced();
  d.move('Notes/a.md', 'Notes/renamed.md');
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('a.md'), undefined);
  assert.equal(v.text('renamed.md'), 'A');
  assert.equal(r.deletedLocal, 1);
});

test('a note trashed or deleted in Drive is deleted here once it has stayed gone for 5 minutes', async () => {
  const { v, d, state, s } = await synced();
  d.files.delete('Notes/a.md');
  const first = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(v.trashed, [], 'the first sync that finds it gone only notes the time');
  assert.match(first.warnings.join('\n'), /once they've stayed deleted for 5 minute/);
  const soon = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(v.trashed, [], 'still within the wait');
  assert.equal(soon.deletedLocal, 0);
  state['a.md'].missingSince = Date.now() - 5 * 60 * 1000 - 1;
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(v.trashed, ['a.md']);
});

test('a note that comes back in Drive during the wait is kept, and its wait starts over next time', async () => {
  const { v, d, state, s } = await synced();
  const saved = d.files.get('Notes/a.md')!;
  d.files.delete('Notes/a.md');
  await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.ok(state['a.md'].missingSince);
  d.files.set('Notes/a.md', saved); // e.g. its folder was restored from Drive's trash
  await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.equal(state['a.md'].missingSince, undefined);
  assert.equal(v.text('a.md'), 'A');
});

test('"Wait before deleting here" set to Don\'t wait deletes on the first sync, and renames never wait', async () => {
  const now = await synced({ driveDeleteWaitMinutes: 0 });
  now.d.files.delete('Notes/a.md');
  await runSync(now.v.app as any, now.d.drive as any, now.s, now.state, hooks, scope);
  assert.deepEqual(now.v.trashed, ['a.md']);
  const ren = await synced();
  ren.d.move('Notes/b.md', 'Notes/bee.md');
  const r = await runSync(ren.v.app as any, ren.d.drive as any, ren.s, ren.state, hooks, scope);
  assert.equal(ren.v.text('b.md'), undefined);
  assert.equal(ren.v.text('bee.md'), 'B');
  assert.equal(r.deletedLocal, 1);
});

test('view-only folder: a note the listing left out is not deleted either', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'S/a.md': 'A', 'S/b.md': 'B' });
  const ro = { localPrefix: 'Work', remotePath: 'S', otherPrefixes: [], readOnly: true };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, ro);
  d.hidden.add(d.files.get('S/a.md')!.id);
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, ro);
  assert.equal(v.text('Work/a.md'), 'A');
  assert.match(r.errors.join('\n'), /left it out/);
  d.hidden.clear();
  d.files.delete('S/b.md');
  await runSync(v.app as any, d.drive as any, settings, state, hooks, ro);
  assert.equal(v.text('Work/b.md'), 'B', 'waits before deleting here too');
  state['Work/b.md'].missingSince = Date.now() - 6 * 60 * 1000;
  const r2 = await runSync(v.app as any, d.drive as any, settings, state, hooks, ro);
  assert.deepEqual(v.trashed, ['Work/b.md'], 'a real deletion still goes through');
  assert.deepEqual(r2.errors, []);
});

// ---- before trashing a Drive file --------------------------------------------

test('a file changed in Drive since the listing is downloaded, not trashed', async () => {
  const { v, d, state, s } = await synced();
  v.data.delete('a.md');
  d.stale.set('Notes/a.md', d.meta('Notes/a.md')); // the listing still shows the old version
  d.edit('Notes/a.md', 'edited on another device');
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(d.calls.trashed, []);
  assert.equal(v.text('a.md'), 'edited on another device');
  assert.equal(r.downloaded, 1);
});

test('a file on disk that Obsidian has not listed yet is not trashed in Drive', async () => {
  const { v, d, state, s } = await synced();
  v.unlisted.add('a.md');
  const r = await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.deepEqual(d.calls.trashed, []);
  assert.match(r.errors.join('\n'), /a\.md: Obsidian hasn't listed this file yet/);
});

// ---- missing Drive folder ----------------------------------------------------

test('a folder that synced before is looked up without creating it; a new one may be created', async () => {
  const { v, d, state, s } = await synced();
  assert.equal(d.calls.ensure[0].create, true, 'first sync may create the folder');
  await runSync(v.app as any, d.drive as any, s, state, hooks, scope);
  assert.equal(d.calls.ensure[1].create, false, 'later syncs must not');
});

test('a missing Drive folder stops the sync without creating anything', async () => {
  const drive = new DriveClient(async () => 'token');
  const posts: string[] = [];
  (drive as unknown as { req: (u: string, o?: { method?: string }) => Promise<unknown> }).req = async (u, o) => {
    if (o?.method === 'POST') { posts.push(u); return { json: { id: 'new' } }; }
    const qy = new URL(u).searchParams.get('q') ?? '';
    if (qy.includes("name = 'Obsidian'")) return { json: { files: [{ id: 'obs', mimeType: FOLDER_MIME }] } };
    return { json: { files: [] } }; // "Obsidian/Vault" was deleted
  };
  await assert.rejects(drive.ensureFolderPath('Obsidian/Vault', { create: false }),
    (e: Error) => e instanceof MissingFolderError && /"Obsidian\/Vault" is missing.*changed nothing/.test(e.message));
  assert.deepEqual(posts, []);
  assert.equal(await drive.ensureFolderPath('Obsidian/Vault'), 'new', 'a first sync still creates it');
});

test('with two Drive folders of the same name, the oldest is used every time', async () => {
  const drive = new DriveClient(async () => 'token');
  const orders: (string | null)[] = [];
  (drive as unknown as { req: (u: string) => Promise<unknown> }).req = async (u) => {
    orders.push(new URL(u).searchParams.get('orderBy'));
    return { json: { files: [{ id: 'older', mimeType: FOLDER_MIME }, { id: 'newer', mimeType: FOLDER_MIME }] } };
  };
  assert.equal(await drive.ensureFolderPath('Obsidian'), 'older');
  assert.deepEqual(orders, ['createdTime']);
});

// ---- Drive listings ----------------------------------------------------------

function listingDrive(children: Record<string, { files?: unknown[]; incompleteSearch?: boolean; error?: number }>) {
  const drive = new DriveClient(async () => 'token');
  (drive as unknown as { req: (u: string) => Promise<unknown> }).req = async (u) => {
    const qy = new URL(u).searchParams.get('q') ?? '';
    const parent = /'([^']+)' in parents/.exec(qy)![1];
    const page = children[parent] ?? { files: [] };
    if (page.error) throw new DriveApiError(page.error, 'boom');
    return { json: page };
  };
  return drive;
}

test('two Drive folders with the same path are both listed, so their files do not look deleted', async () => {
  const drive = listingDrive({
    root: { files: [{ id: 'A1', name: 'Daily', mimeType: FOLDER_MIME }, { id: 'A2', name: 'Daily', mimeType: FOLDER_MIME }] },
    A1: { files: [{ id: 'x', name: 'one.md', mimeType: 'text/markdown', modifiedTime: '' }] },
    A2: { files: [{ id: 'y', name: 'two.md', mimeType: 'text/markdown', modifiedTime: '' }] },
  });
  const tree = await drive.listTree('root');
  assert.deepEqual([...tree.files.keys()].sort(), ['Daily/one.md', 'Daily/two.md']);
  assert.equal(tree.folders.get('Daily'), 'A1', 'new files go to the first folder');
  assert.match(tree.warnings.join('\n'), /Two Drive folders have the same path; GSync reads both: Daily/);
});

test('an incomplete or malformed Drive listing stops the sync instead of looking like deletions', async () => {
  await assert.rejects(listingDrive({ root: { files: [], incompleteSearch: true } }).listTree('root'), /incomplete folder listing/);
  await assert.rejects(listingDrive({ root: {} }).listTree('root'), /without a file list/);
});

test('duplicate Drive files at one path: the one synced last time keeps being used', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Notes/a.md': 'first' });
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  const mine = d.meta('Notes/a.md');
  const other = { ...mine, id: 'other', md5Checksum: 'different' };
  d.drive.listTree = async () => ({
    files: new Map([['a.md', other]]), folders: new Map([['', 'Notes']]), warnings: [], duplicates: new Map([['a.md', [mine]]]),
  }) as any;
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.equal(r.downloaded, 0, 'the other copy does not replace the local file');
  assert.equal(state['a.md'].remoteId, mine.id);
});

test('fileStatus treats 404 as gone and passes other errors on', async () => {
  const drive = new DriveClient(async () => 'token');
  let status = 404;
  (drive as unknown as { req: () => Promise<unknown> }).req = async () => { throw new DriveApiError(status, 'x'); };
  assert.deepEqual(await drive.fileStatus('id1'), { exists: false, trashed: false, parents: [] });
  status = 500;
  await assert.rejects(drive.fileStatus('id1'), /Drive API 500/);
  (drive as unknown as { req: () => Promise<unknown> }).req = async () => ({ json: { trashed: true, parents: ['p'] } });
  assert.deepEqual(await drive.fileStatus('id1'), { exists: true, trashed: true, parents: ['p'] });
});
