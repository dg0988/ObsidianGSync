import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { applyChanges, CacheStore, DriveChange, FULL_LISTING_EVERY_MS, listRemote, RemoteCache } from '../src/remote-cache';
import { DriveApiError, FOLDER_MIME, RemoteFile } from '../src/drive';
import { runSync, SyncState } from '../src/sync';

(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const file = (id: string, name: string, parent: string, extra: Partial<RemoteFile> & { trashed?: boolean } = {}) =>
  ({ id, name, mimeType: 'text/markdown', modifiedTime: 't', md5Checksum: `m-${id}`, size: '1', parents: [parent], ...extra });
const folder = (id: string, name: string, parent: string, extra: { trashed?: boolean } = {}) =>
  ({ id, name, mimeType: FOLDER_MIME, modifiedTime: 't', parents: [parent], ...extra });

function cache(): RemoteCache {
  return {
    version: 1, rootId: 'root', filterKey: 'k', token: 't1', fullAt: Date.now(),
    files: { 'a.md': file('a', 'a.md', 'root'), 'Daily/d.md': file('d', 'd.md', 'daily') } as any,
    folders: { '': 'root', Daily: 'daily' },
  };
}
const noSkip = () => false;

// ---- applying changes --------------------------------------------------------

test('changes update, add, remove and rename files in the cache', () => {
  const c = cache();
  const why = applyChanges(c, [
    { fileId: 'a', file: file('a', 'a.md', 'root', { md5Checksum: 'new' }) },
    { fileId: 'n', file: file('n', 'new.md', 'daily') },
    { fileId: 'd', file: file('d', 'renamed.md', 'daily') },
  ], noSkip);
  assert.equal(why, null);
  assert.equal(c.files['a.md'].md5Checksum, 'new');
  assert.equal(c.files['Daily/new.md'].id, 'n');
  assert.equal(c.files['Daily/d.md'], undefined);
  assert.equal(c.files['Daily/renamed.md'].id, 'd');
  assert.equal((c.files['a.md'] as any).parents, undefined, 'only RemoteFile fields are kept');
});

test('trashed, removed and moved-out files leave the cache', () => {
  for (const change of [
    { fileId: 'a', removed: true },
    { fileId: 'a', file: file('a', 'a.md', 'root', { trashed: true }) },
    { fileId: 'a', file: file('a', 'a.md', 'somewhere-else') },
  ] as DriveChange[]) {
    const c = cache();
    assert.equal(applyChanges(c, [change], noSkip), null);
    assert.equal(c.files['a.md'], undefined, JSON.stringify(change));
  }
});

test('folder changes and same-path files need a full listing', () => {
  const cases: [DriveChange, RegExp][] = [
    [{ fileId: 'daily', file: folder('daily', 'Journal', 'root') }, /renamed, moved or deleted/],
    [{ fileId: 'daily', file: folder('daily', 'Daily', 'root', { trashed: true }) }, /renamed, moved or deleted/],
    [{ fileId: 'daily', removed: true }, /renamed, moved or deleted/],
    [{ fileId: 'daily', file: folder('daily', 'Daily', 'other') }, /renamed, moved or deleted/],
    [{ fileId: 'nf', file: folder('nf', 'Projects', 'root') }, /folder was added/],
    [{ fileId: 'x', file: file('x', 'a.md', 'root') }, /same path: a\.md/],
  ];
  for (const [change, reason] of cases) assert.match(applyChanges(cache(), [change], noSkip) ?? '', reason);
});

test('changes that do not touch the synced files are ignored', () => {
  const c = cache();
  const before = JSON.stringify(c);
  const why = applyChanges(c, [
    { fileId: 'daily', file: folder('daily', 'Daily', 'root') },      // GSync made it, unchanged
    { fileId: 'root', file: folder('root', 'Vault', 'parent') },        // the synced folder itself
    { fileId: 'elsewhere', file: folder('elsewhere', 'Photos', 'mydrive') },
    { fileId: 'o', file: file('o', 'other.md', 'mydrive') },
    { fileId: 'g', file: { ...file('g', 'Doc', 'root'), mimeType: 'application/vnd.google-apps.document' } },
    { fileId: 'h', file: file('h', '.hidden.md', 'root') },
    { fileId: 'skip', file: file('skip', 'x.tmp', 'root') },
    { changeType: 'drive', fileId: undefined },
  ], (path) => path.endsWith('.tmp'));
  assert.equal(why, null);
  assert.equal(JSON.stringify(c), before);
});

// ---- choosing between changes and a full listing -----------------------------

function fakeClient(opts: { usable?: boolean; changes?: DriveChange[]; changesError?: number } = {}) {
  const calls: string[] = [];
  let token = 1;
  return {
    calls,
    client: {
      listTree: async () => {
        calls.push('listTree');
        return { files: new Map([['a.md', file('a', 'a.md', 'root') as RemoteFile]]), folders: new Map([['', 'root']]), warnings: [], duplicates: new Map() };
      },
      changesUsable: async () => ({ usable: opts.usable ?? true }),
      startPageToken: async () => { calls.push('startPageToken'); return `t${token++}`; },
      listChanges: async (t: string) => {
        calls.push(`listChanges:${t}`);
        if (opts.changesError) throw new DriveApiError(opts.changesError, 'x');
        return { changes: opts.changes ?? [], newStartPageToken: `t${token++}` };
      },
    },
  };
}

function memoryStore() {
  const saved = new Map<string, RemoteCache | null>();
  const store: CacheStore = { load: async (k) => saved.get(k) ?? null, save: async (k, c) => { saved.set(k, c ? structuredClone(c) : null); } };
  return { store, saved };
}

const base = { skip: noSkip, key: 'main', filterKey: 'k' };

test('the first sync lists everything, reading the changes position before the listing', async () => {
  const { client, calls } = fakeClient();
  const { store, saved } = memoryStore();
  const l = await listRemote(client, 'root', { ...base, store });
  assert.equal(l.incremental, false);
  assert.deepEqual(calls, ['startPageToken', 'listTree']);
  await l.commit(new Map([['', 'root'], ['New', 'new-id']]));
  assert.equal(saved.get('main')!.token, 't1');
  assert.deepEqual(saved.get('main')!.folders, { '': 'root', New: 'new-id' }, 'folders the sync made are kept');
});

test('later syncs read only the changes and save the new position', async () => {
  const { client, calls } = fakeClient({ changes: [{ fileId: 'b', file: file('b', 'b.md', 'root') }] });
  const { store, saved } = memoryStore();
  await (await listRemote(client, 'root', { ...base, store })).commit(new Map([['', 'root']]));
  calls.length = 0;
  const l = await listRemote(client, 'root', { ...base, store });
  assert.equal(l.incremental, true);
  assert.deepEqual(calls, ['listChanges:t1']);
  assert.deepEqual([...l.tree.files.keys()].sort(), ['a.md', 'b.md']);
  assert.equal(saved.get('main')!.token, 't1', 'nothing saved until the sync commits');
  await l.commit(new Map([['', 'root']]));
  assert.equal(saved.get('main')!.token, 't2');
});

test('a full listing again: daily, when asked, after a filter or folder change, and when Drive forgets the position', async () => {
  const run = async (opts: Parameters<typeof fakeClient>[0], tweak: (c: RemoteCache) => void, extra: object = {}) => {
    const { client, calls } = fakeClient(opts);
    const { store, saved } = memoryStore();
    await (await listRemote(client, 'root', { ...base, store })).commit(new Map([['', 'root']]));
    tweak(saved.get('main')!);
    calls.length = 0;
    const l = await listRemote(client, 'root', { ...base, store, ...extra });
    return { l, calls };
  };
  assert.match((await run({}, (c) => { c.fullAt -= FULL_LISTING_EVERY_MS + 1; })).l.fullReason!, /daily/);
  assert.match((await run({}, () => {}, { fullListing: true })).l.fullReason!, /asked for/);
  assert.match((await run({}, (c) => { c.filterKey = 'old'; })).l.fullReason!, /excludes or folder pairs/);
  assert.match((await run({}, (c) => { c.rootId = 'other'; })).l.fullReason!, /Drive folder changed/);
  assert.match((await run({ changesError: 410 }, () => {})).l.fullReason!, /no longer knows the saved position/);
  const folderChange = await run({ changes: [{ fileId: 'nf', file: folder('nf', 'X', 'root') }] }, () => {});
  assert.match(folderChange.l.fullReason!, /folder was added/);
  assert.ok(folderChange.calls.includes('listTree'));
});

test('a server error reading changes stops the sync instead of guessing', async () => {
  const { client } = fakeClient({ changesError: 500 });
  const { store } = memoryStore();
  await (await listRemote(client, 'root', { ...base, store })).commit(new Map([['', 'root']]));
  await assert.rejects(listRemote(client, 'root', { ...base, store }), /Drive API 500/);
});

test('folders shared with you are always listed in full, and no cache is kept for them', async () => {
  const { client, calls } = fakeClient({ usable: false });
  const { store, saved } = memoryStore();
  saved.set('main', { version: 1 } as any);
  const l = await listRemote(client, 'root', { ...base, store });
  assert.match(l.fullReason!, /isn't in My Drive or a Shared Drive/);
  assert.deepEqual(calls, ['listTree']);
  await l.commit(new Map());
  assert.equal(saved.get('main'), null);
});

// ---- whole sync --------------------------------------------------------------

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

test('a sync from changes downloads an edit made on another device, and an error keeps the old position', async () => {
  let clock = 1000;
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const stat = (p: string) => { const f = data.get(p); return f ? { type: 'file' as const, mtime: f.mtime, size: f.bytes.length, ctime: 0 } : null; };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const vault = {
    configDir: '.obsidian',
    adapter: { stat: async (p: string) => stat(p), exists: async (p: string) => data.has(p) },
    getFiles: () => [...data.keys()].map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : null),
    readBinary: async (f: { path: string }) => data.get(f.path)!.bytes.slice().buffer,
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => { data.set(f.path, { bytes: new Uint8Array(b), mtime: ++clock }); },
    createBinary: async (p: string, b: ArrayBuffer) => { data.set(p, { bytes: new Uint8Array(b), mtime: ++clock }); },
    createFolder: async () => {},
  };
  const app = { vault, fileManager: { trashFile: async () => {} } };

  let remote = { id: 'a', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't', md5Checksum: 'v1', size: '2' } as RemoteFile;
  let content = 'v1';
  const pending: DriveChange[] = [];
  let listed = 0, failDownload = false;
  const drive = {
    ensureFolderPath: async () => 'root',
    listTree: async () => { listed++; return { files: new Map([['a.md', remote]]), folders: new Map([['', 'root']]), warnings: [], duplicates: new Map() }; },
    changesUsable: async () => ({ usable: true }),
    startPageToken: async () => 'p0',
    listChanges: async (t: string) => ({ changes: pending.splice(0), newStartPageToken: `${t}+` }),
    download: async () => { if (failDownload) throw new Error('network down'); return enc(content).buffer; },
    getFile: async () => remote,
    fileStatus: async () => ({ exists: true, trashed: false, parents: ['root'] }),
  };
  const saved = new Map<string, RemoteCache | null>();
  const store: CacheStore = { load: async (k) => structuredClone(saved.get(k) ?? null), save: async (k, c) => { saved.set(k, structuredClone(c)); } };
  const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16 } as any;
  const hooks = { checkpoint: async () => {}, progress: () => {} };
  const scope = { localPrefix: '', remotePath: 'Notes', otherPrefixes: [], readOnly: false };
  const state: SyncState = {};
  const options = { remoteCache: store, cacheKey: 'main' };

  const first = await runSync(app as any, drive as any, settings, state, hooks, scope, options);
  assert.equal(first.listing, 'full');
  assert.equal(dec(data.get('a.md')!.bytes.slice().buffer), 'v1');
  assert.equal(saved.get('main')!.token, 'p0');

  // Another device edits a.md; the download fails this time.
  remote = { ...remote, md5Checksum: 'v2' };
  content = 'v2';
  pending.push({ fileId: 'a', file: { ...remote, parents: ['root'] } });
  failDownload = true;
  const second = await runSync(app as any, drive as any, settings, state, hooks, scope, options);
  assert.equal(second.listing, 'changes');
  assert.equal(second.errors.length, 1);
  assert.equal(saved.get('main')!.token, 'p0', 'position not moved after an error');

  // Next sync reads the same change again (from the old position) and succeeds.
  pending.push({ fileId: 'a', file: { ...remote, parents: ['root'] } });
  failDownload = false;
  const third = await runSync(app as any, drive as any, settings, state, hooks, scope, options);
  assert.equal(third.listing, 'changes');
  assert.deepEqual(third.errors, []);
  assert.equal(dec(data.get('a.md')!.bytes.slice().buffer), 'v2');
  assert.equal(listed, 1, 'Drive was listed in full only once');
  assert.equal(saved.get('main')!.token, 'p0+');
});
