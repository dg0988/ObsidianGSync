import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, TFile } from 'obsidian';
import { runSync, SyncState } from '../src/sync';
import { configCategory, DEFAULT_CONFIG_SYNC, mergePluginLists, localPlugins, notSyncedReason, runConfigSync } from '../src/config-sync';
import { reportSections, settingsNeedAttention, settingsSummary } from '../src/sync-report';
import { isSharedDrivePath, withAllDrives } from '../src/drive';
import { SyncProgress } from '../src/progress';
import { md5 } from '@noble/hashes/legacy.js';

// These tests cover the desktop/iOS code path; Android transfers are covered in transfer.test.ts.
(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);

/** In-memory vault with a config folder. */
function fakeVault(initial: Record<string, string>) {
  let clock = 1000;
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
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
    read: async (p: string) => dec(data.get(p)!.bytes),
    writeBinary: async (p: string, b: ArrayBuffer) => { put(p, new Uint8Array(b.slice(0))); },
    remove: async (p: string) => { data.delete(p); },
    mkdir: async () => {},
    list: async (dir: string) => {
      const files = new Set<string>(), folders = new Set<string>();
      for (const k of data.keys()) {
        if (!k.startsWith(dir + '/')) continue;
        const rest = k.slice(dir.length + 1).split('/');
        if (rest.length === 1) files.add(k);
        else folders.add(`${dir}/${rest[0]}`);
      }
      return { files: [...files], folders: [...folders] };
    },
  };
  const vault = {
    configDir: '.obsidian',
    adapter,
    getFiles: () => [...data.keys()].filter((k) => !k.startsWith('.obsidian/')).map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : isFolder(p) ? {} : null),
    readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => adapter.writeBinary(f.path, b),
    createBinary: async (p: string, b: ArrayBuffer) => adapter.writeBinary(p, b),
    createFolder: async () => {},
  };
  const app = { vault, fileManager: { trashFile: async (f: { path: string }) => { data.delete(f.path); } } };
  const text = (p: string) => (data.has(p) ? dec(data.get(p)!.bytes) : undefined);
  return { app, data, text, put: (p: string, s: string) => put(p, enc(s)) };
}

/** In-memory Drive. Folder ids are their full paths; files live at full paths. */
function fakeDrive(initial: Record<string, string>) {
  let n = 0;
  const files = new Map<string, { id: string; bytes: Uint8Array; v: number }>();
  for (const [k, v] of Object.entries(initial)) files.set(k, { id: `f${++n}`, bytes: enc(v), v: 1 });
  const calls = { uploads: [] as string[], trashed: [] as string[], downloads: [] as string[] };
  const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, '0')).join('');
  const meta = (path: string) => {
    const f = files.get(path)!;
    return { id: f.id, name: path.split('/').pop()!, mimeType: 'text/plain', md5Checksum: md5Hex(f.bytes), modifiedTime: '', size: String(f.bytes.length) };
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id)!;
  const drive = {
    resetCache: () => {},
    ensureFolderPath: async (p: string) => p,
    ensureChildFolder: async (parent: string, name: string) => `${parent}/${name}`,
    createFolder: async (name: string, parent: string) => `${parent}/${name}`,
    folderAccess: async () => ({ canEdit: true, inSharedDrive: false, canShare: true }),
    skipped: [] as string[],
    listTree: async (root: string, opts: { skip?: (path: string, isFolder: boolean) => boolean } = {}) => {
      const out = new Map<string, ReturnType<typeof meta>>();
      const folders = new Map<string, string>([['', root]]);
      for (const path of files.keys()) {
        if (!path.startsWith(root + '/')) continue;
        const rel = path.slice(root.length + 1);
        if (rel.split('/').some((s) => s.startsWith('.'))) continue; // like the real client
        const parts0 = rel.split('/');
        const skippedAt = parts0.findIndex((_, i) => opts.skip?.(parts0.slice(0, i + 1).join('/'), i < parts0.length - 1));
        if (skippedAt >= 0) { drive.skipped.push(parts0.slice(0, skippedAt + 1).join('/')); continue; }
        out.set(rel, meta(path));
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.set(parts.slice(0, i).join('/'), `${root}/${parts.slice(0, i).join('/')}`);
      }
      return { files: out, folders, warnings: [] };
    },
    download: async (id: string) => { const [path, f] = byId(id); calls.downloads.push(path); return f.bytes.slice().buffer; },
    getFile: async (id: string) => meta(byId(id)[0]),
    fileStatus: async (id: string) => ({ exists: [...files.values()].some((f) => f.id === id), trashed: false, parents: [] as string[] }),
    createFile: async (name: string, parent: string, data: ArrayBuffer) => {
      const path = `${parent}/${name}`;
      files.set(path, { id: `f${++n}`, bytes: new Uint8Array(data.slice(0)), v: 1 });
      calls.uploads.push(path);
      return meta(path);
    },
    updateFile: async (id: string, data: ArrayBuffer) => {
      const [path, f] = byId(id);
      f.bytes = new Uint8Array(data.slice(0));
      f.v++;
      calls.uploads.push(path);
      return meta(path);
    },
    trash: async (id: string) => {
      const [path] = byId(id);
      files.delete(path);
      calls.trashed.push(path);
    },
  };
  const text = (p: string) => (files.has(p) ? dec(files.get(p)!.bytes) : undefined);
  const edit = (p: string, s: string) => { const f = files.get(p)!; f.bytes = enc(s); f.v++; };
  return { drive, files, calls, text, edit };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };

// ---- folder pairs ----------------------------------------------------------

test('whole-vault folder leaves other pairs\' vault folders alone, in both directions', async () => {
  const v = fakeVault({ 'a.md': 'A', 'Work/w.md': 'W' });
  const d = fakeDrive({ 'Notes/b.md': 'B', 'Notes/Work/stray.md': 'S' });
  const state: SyncState = {};
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: '', remotePath: 'Notes', otherPrefixes: ['Work'], readOnly: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads, ['Notes/a.md']);
  assert.equal(v.text('b.md'), 'B');
  assert.equal(v.text('Work/stray.md'), undefined, 'main pair must not write into another pair\'s folder');
  assert.deepEqual(Object.keys(state).sort(), ['a.md', 'b.md']);
});

test('an extra pair maps a vault folder to its own Drive folder', async () => {
  const v = fakeVault({ 'a.md': 'A', 'Work/w.md': 'W', 'Work/sub/x.md': 'X' });
  const d = fakeDrive({ 'Company/Shared/team.md': 'T' });
  const state: SyncState = {};
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: 'Work', remotePath: 'Company/Shared', otherPrefixes: [], readOnly: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads.sort(), ['Company/Shared/sub/x.md', 'Company/Shared/w.md']);
  assert.equal(v.text('Work/team.md'), 'T');
  assert.ok(!d.files.has('Company/Shared/a.md'), 'files outside the pair are not uploaded');
  assert.deepEqual(Object.keys(state).sort(), ['Work/sub/x.md', 'Work/team.md', 'Work/w.md']);
});

// ---- view-only folders -----------------------------------------------------

test('view-only folder: Drive wins, local edits are kept as copies, nothing is uploaded or trashed', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Company/Shared/team.md': 'v1', 'Company/Shared/gone.md': 'G' });
  const scope = { localPrefix: 'Work', remotePath: 'Company/Shared', otherPrefixes: [], readOnly: true };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.equal(v.text('Work/team.md'), 'v1');

  v.put('Work/team.md', 'my edit');          // edit a view-only file
  v.put('Work/new.md', 'mine');               // add a file
  v.data.delete('Work/gone.md');              // delete a file
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads, []);
  assert.deepEqual(d.calls.trashed, []);
  assert.equal(v.text('Work/team.md'), 'v1', 'Drive version restored');
  const copy = [...v.data.keys()].find((k) => k.includes('(local edit'));
  assert.ok(copy && v.text(copy) === 'my edit', 'local edit kept as a copy');
  assert.equal(v.text('Work/gone.md'), 'G', 'deleted file restored from Drive');
  assert.equal(v.text('Work/new.md'), 'mine', 'new local file left alone');
  assert.ok(r.readOnlyKept.includes('Work/new.md') && r.readOnlyKept.includes(copy!));
});

test('view-only folder still downloads Drive changes', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'S/t.md': 'v1' });
  const scope = { localPrefix: 'Work', remotePath: 'S', otherPrefixes: [], readOnly: true };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  d.edit('S/t.md', 'v2');
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.equal(r.downloaded, 1);
  assert.equal(v.text('Work/t.md'), 'v2');
  assert.deepEqual(r.readOnlyKept, []);
});

// ---- settings sync ---------------------------------------------------------

test('config categories: never GSync, window layout, hidden or unknown files', () => {
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, excludedPlugins: 'obsidian-git\n# comment\nplugins/excalidraw/' };
  assert.equal(configCategory('app.json', cfg), 'core');
  assert.equal(configCategory('hotkeys.json', cfg), 'core');
  assert.equal(configCategory('appearance.json', cfg), 'appearance');
  assert.equal(configCategory('themes/Minimal/theme.css', cfg), 'appearance');
  assert.equal(configCategory('snippets/my.css', cfg), 'appearance');
  assert.equal(configCategory('community-plugins.json', cfg), 'pluginList');
  assert.equal(configCategory('plugins/dataview/main.js', cfg), 'plugins');
  for (const never of ['plugins/gsync/data.json', 'plugins/gsync/transfers/x/data', 'plugins/gdrive-vault-sync/data.json',
    'workspace.json', 'workspace-mobile.json', 'plugins/obsidian-git/data.json', 'plugins/excalidraw/main.js',
    'plugins/x/.git/HEAD', 'plugins/x/node_modules/a.js', 'notes.txt', 'plugins/manifest.json']) {
    assert.equal(configCategory(never, cfg), null, never);
  }
  assert.equal(configCategory('app.json', { ...cfg, core: false }), null);
  assert.equal(configCategory('plugins/dataview/main.js', { ...cfg, plugins: false }), null);
});

test('plugin list merge keeps locally-kept plugins per device', () => {
  const keep = localPlugins({ ...DEFAULT_CONFIG_SYNC, excludedPlugins: 'obsidian-git' });
  assert.deepEqual(mergePluginLists(['dataview', 'obsidian-git'], ['gsync', 'calendar'], keep).sort(), ['dataview', 'gsync']);
  assert.deepEqual(mergePluginLists(['dataview'], ['obsidian-git'], keep).sort(), ['dataview', 'obsidian-git']);
});

test('settings sync: a new device adopts Drive\'s setup without leaking GSync\'s own data', async () => {
  const v = fakeVault({
    '.obsidian/app.json': '{"a":1}',
    '.obsidian/community-plugins.json': '["gsync","calendar"]',
    '.obsidian/plugins/gsync/data.json': '{"refreshToken":"SECRET"}',
    '.obsidian/plugins/calendar/main.js': 'cal',
    '.obsidian/workspace-mobile.json': 'phone layout',
  });
  const d = fakeDrive({
    'Notes/.obsidian/app.json': '{"a":2}',
    'Notes/.obsidian/community-plugins.json': '["dataview","obsidian-git"]',
    'Notes/.obsidian/plugins/dataview/main.js': 'dv',
    'Notes/.obsidian/workspace.json': 'pc layout',
  });
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, excludedPlugins: 'obsidian-git' };
  const state: SyncState = {};
  const r = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r.errors, []);
  assert.ok(r.needsRestart);
  assert.equal(v.text('.obsidian/app.json'), '{"a":2}', 'first run adopts Drive\'s settings');
  assert.deepEqual(JSON.parse(v.text('.obsidian/community-plugins.json')!).sort(), ['dataview', 'gsync'], 'GSync stays on; excluded plugin keeps local state');
  assert.equal(v.text('.obsidian/plugins/dataview/main.js'), 'dv');
  assert.equal(v.text('.obsidian/workspace-mobile.json'), 'phone layout');
  assert.equal(d.text('Notes/.obsidian/workspace.json'), 'pc layout');
  assert.ok(![...d.files.keys()].some((k) => k.includes('plugins/gsync')), 'GSync data never uploaded');
  assert.deepEqual(JSON.parse(d.text('Notes/.obsidian/community-plugins.json')!).sort(), ['dataview', 'obsidian-git'], 'Drive list untouched');
  assert.equal(d.text('Notes/.obsidian/plugins/calendar/main.js'), 'cal', 'device-only plugin files are shared (but stay off)');

  // Turn on a plugin on this device: Drive's list gets it, but never "gsync".
  v.put('.obsidian/community-plugins.json', '["dataview","gsync","templater"]');
  const r2 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r2.errors, []);
  assert.deepEqual(JSON.parse(d.text('Notes/.obsidian/community-plugins.json')!).sort(), ['dataview', 'obsidian-git', 'templater']);

  // Another device changes a setting: it arrives here.
  d.edit('Notes/.obsidian/app.json', '{"a":3}');
  const r3 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.equal(r3.downloaded, 1);
  assert.equal(v.text('.obsidian/app.json'), '{"a":3}');

  // Nothing changed: nothing moves.
  const before = d.calls.uploads.length;
  const r4 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.equal(r4.uploaded + r4.downloaded + r4.deleted, 0);
  assert.equal(d.calls.uploads.length, before);
  assert.equal(r4.needsRestart, false);
});

test('settings sync: first run compares by MD5, so files that already match are not downloaded', async () => {
  const v = fakeVault({
    '.obsidian/app.json': '{"a":1}',
    '.obsidian/themes/Minimal/theme.css': 'same theme',
    '.obsidian/snippets/wide.css': 'same snippet',
  });
  const d = fakeDrive({
    'Notes/.obsidian/app.json': '{"a":2}',
    'Notes/.obsidian/themes/Minimal/theme.css': 'same theme',
    'Notes/.obsidian/snippets/wide.css': 'same snippet',
  });
  const state: SyncState = {};
  const r = await runConfigSync(v.app as any, d.drive as any, { ...DEFAULT_CONFIG_SYNC, enabled: true }, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r.errors, []);
  assert.equal(r.downloaded, 1);
  assert.deepEqual(d.calls.downloads, ['Notes/.obsidian/app.json'], 'only the file that differs is fetched');
  assert.equal(v.text('.obsidian/app.json'), '{"a":2}');
  assert.ok(state['themes/Minimal/theme.css'] && state['snippets/wide.css'], 'matching files are recorded');
});

test('settings sync reports progress, saves state as it goes, and lists files over the size limit', async () => {
  const initial: Record<string, string> = { 'Notes/.obsidian/plugins/big/main.js': 'x'.repeat(50) };
  for (let i = 0; i < 25; i++) initial[`Notes/.obsidian/snippets/s${String(i).padStart(2, '0')}.css`] = `snippet ${i}`;
  const v = fakeVault({});
  const d = fakeDrive(initial);
  const state: SyncState = {};
  const seen: [number, number][] = [];
  const transfers: string[] = [];
  const saved: number[] = [];
  const r = await runConfigSync(v.app as any, d.drive as any, { ...DEFAULT_CONFIG_SYNC, enabled: true }, 'Notes', state, { propagateDeletes: true, maxBytes: 40 }, {
    progress: (done, total) => seen.push([done, total]),
    transfer: (p) => transfers.push(`${p.phase} ${p.path}`),
    checkpoint: async () => { saved.push(Object.keys(state).length); },
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.downloaded, 25);
  assert.deepEqual(r.skipped, ['.obsidian/plugins/big/main.js'], 'a skipped file is reported, with its path');
  assert.deepEqual(r.items.find((i) => i.outcome === 'skipped'), { path: '.obsidian/plugins/big/main.js', outcome: 'skipped', reason: '0.0 MB, over the 0 MB file size limit' });
  assert.equal(r.checked, 26);
  assert.deepEqual(seen[0], [0, 26]);
  assert.deepEqual(seen[seen.length - 1], [26, 26], 'progress ends with everything checked');
  assert.ok(transfers.includes('download .obsidian/snippets/s00.css'));
  assert.ok(saved.length >= 2 && saved[0] >= 10, 'state is saved during the run, not only at the end');
});

test('themes, snippets and every plugin are in scope; only GSync, the separate list and turned-off options leave things out', () => {
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true };
  for (const rel of ['themes/Minimal/theme.css', 'themes/Minimal/manifest.json', 'snippets/wide.css', 'plugins/hearth/main.js', 'plugins/hearth/styles.css', 'plugins/hearth/data.json'])
    assert.ok(configCategory(rel, cfg), rel);
  assert.equal(notSyncedReason('plugins/hearth/main.js', cfg), null);
  assert.deepEqual(notSyncedReason('plugins/gsync/data.json', cfg), { key: 'plugins/gsync', reason: "GSync's own sign-in data stays on each device" });
  assert.deepEqual(notSyncedReason('plugins/obsidian-git/main.js', { ...cfg, excludedPlugins: 'obsidian-git' }), { key: 'plugins/obsidian-git', reason: 'listed in "Keep these plugins separate"' });
  assert.deepEqual(notSyncedReason('snippets/wide.css', { ...cfg, appearance: false }), { key: 'snippets', reason: '"Appearance" is turned off in GSync\'s settings sync options' });
  assert.deepEqual(notSyncedReason('workspace.json', cfg), { key: 'workspace.json', reason: 'window layout stays on each device' });
  assert.equal(notSyncedReason('plugins/x/.git/HEAD', cfg), null, 'hidden files are not worth reporting');
});

test('settings sync report: what synced, what was skipped and why, what failed, and what the settings leave out', async () => {
  const v = fakeVault({ '.obsidian/plugins/gsync/data.json': '{}', '.obsidian/workspace.json': 'layout' });
  const d = fakeDrive({
    'Notes/.obsidian/themes/Minimal/theme.css': 'theme',
    'Notes/.obsidian/plugins/hearth/main.js': 'x'.repeat(60),
    'Notes/.obsidian/plugins/obsidian-git/main.js': 'git',
    'Notes/.obsidian/snippets/broken.css': 'snip',
  });
  const realDownload = d.drive.download;
  d.drive.download = async (id: string) => {
    if ([...d.files.entries()].find(([, f]) => f.id === id)![0].endsWith('broken.css')) throw new Error('HTTP 500');
    return realDownload(id);
  };
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, excludedPlugins: 'obsidian-git' };
  const r = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', {}, { propagateDeletes: true, maxBytes: 50 });
  assert.deepEqual(r.items, [
    { path: '.obsidian/plugins/gsync', outcome: 'not synced', reason: "GSync's own sign-in data stays on each device" },
    { path: '.obsidian/plugins/obsidian-git', outcome: 'not synced', reason: 'listed in "Keep these plugins separate"' },
    { path: '.obsidian/workspace.json', outcome: 'not synced', reason: 'window layout stays on each device' },
    { path: '.obsidian/plugins/hearth/main.js', outcome: 'skipped', reason: '0.0 MB, over the 0 MB file size limit' },
    { path: '.obsidian/snippets/broken.css', outcome: 'failed', reason: 'HTTP 500' },
    { path: '.obsidian/themes/Minimal/theme.css', outcome: 'downloaded' },
  ]);
  assert.equal(settingsSummary(r), 'GSync: settings and plugins finished. 3 files checked, ↓1, 1 skipped, 1 failed.');
  assert.ok(settingsNeedAttention(r));
  const sections = reportSections({ finishedAt: new Date(0), notes: { skipped: [], errors: [] }, settings: r });
  assert.deepEqual(sections.map((x) => x.title), [
    'Settings and plugins: failed',
    'Settings and plugins: skipped',
    'Settings and plugins: synced',
    'Settings and plugins: not synced by your settings',
  ]);
  assert.deepEqual(sections[2].lines, ['downloaded: .obsidian/themes/Minimal/theme.css']);
});

test('sync report says when settings sync did not run, and when it found nothing to do', () => {
  const notRun = reportSections({ finishedAt: new Date(0), notes: { skipped: ['big.mp4'], errors: [] }, settings: null, settingsNotRun: "Didn't run: the whole-vault Drive folder is view-only for you." });
  assert.deepEqual(notRun, [
    { title: 'Settings and plugins', lines: ["Didn't run: the whole-vault Drive folder is view-only for you."] },
    { title: 'Notes: skipped (over the file size limit)', lines: ['big.mp4'] },
  ]);
  const quiet = { uploaded: 0, downloaded: 0, deleted: 0, errors: [], skipped: [], items: [], checked: 12, needsRestart: false };
  assert.deepEqual(reportSections({ finishedAt: new Date(0), notes: { skipped: [], errors: [] }, settings: quiet }), [
    { title: 'Settings and plugins', lines: ['Up to date. 12 files checked.'] },
  ]);
  assert.equal(settingsSummary(quiet), 'GSync: settings and plugins finished. 12 files checked.');
  assert.equal(settingsNeedAttention(quiet), false);
});

test('progress text names settings sync separately from note sync', () => {
  const p = new SyncProgress(() => 0);
  p.files(120, 120);
  assert.equal(p.text(), 'GSync: 120/120 files checked');
  p.settings(0, 0);
  assert.equal(p.text(), 'GSync: checking settings and plugins…');
  p.settings(3, 40);
  p.transfer({ phase: 'download', path: '.obsidian/themes/Minimal/theme.css' });
  assert.equal(p.text(), 'GSync: settings and plugins 3/40 files checked\n↓ Downloading: .obsidian/themes/Minimal/theme.css');
});

// ---- Shared Drives ---------------------------------------------------------

test('Shared Drive support is added to Drive file calls only', () => {
  assert.equal(withAllDrives('https://www.googleapis.com/drive/v3/files/abc?alt=media'), 'https://www.googleapis.com/drive/v3/files/abc?alt=media&supportsAllDrives=true');
  assert.equal(withAllDrives('https://www.googleapis.com/drive/v3/files'), 'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true');
  assert.equal(withAllDrives('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable'), 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true');
  const session = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=XYZ';
  assert.equal(withAllDrives(session), session, 'resumable session URLs are used as given');
  assert.equal(withAllDrives('https://www.googleapis.com/drive/v3/drives?q=x'), 'https://www.googleapis.com/drive/v3/drives?q=x');
  const already = 'https://www.googleapis.com/drive/v3/files/a/permissions?supportsAllDrives=true';
  assert.equal(withAllDrives(already), already);
  assert.ok(isSharedDrivePath('Shared drives/Company/Notes'));
  assert.ok(isSharedDrivePath('shared drives\\Company'));
  assert.ok(!isSharedDrivePath('Obsidian/Shared drives'));
});

test('Shared Drive folders work only when the Teams add-on supplies a resolver', async () => {
  const { DriveClient } = await import('../src/drive');
  const drive = new DriveClient(async () => 'token');
  await assert.rejects(drive.ensureFolderPath('Shared drives/Acme'), /GSync Teams add-on/);
  const asked: string[] = [];
  drive.sharedDriveResolver = async (name) => { asked.push(name); return 'drive-123'; };
  assert.equal(await drive.ensureFolderPath('Shared drives/Acme'), 'drive-123');
  assert.deepEqual(asked, ['Acme']);
  assert.equal(await drive.ensureFolderPath('Shared drives/Acme'), 'drive-123');
  assert.deepEqual(asked, ['Acme'], 'resolved once per sync');
});

// ---- Folder by ID / shortcuts ----------------------------------------------

test('folder IDs and folder links are recognised, plain paths are not', async () => {
  const { folderIdFromSpec } = await import('../src/drive');
  assert.equal(folderIdFromSpec('id:1AbCdEfGhIjKlMnOp'), '1AbCdEfGhIjKlMnOp');
  assert.equal(folderIdFromSpec('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing'), '1AbCdEfGhIjKlMnOp');
  assert.equal(folderIdFromSpec('https:/drive.google.com/drive/u/1/folders/1AbCdEfGhIjKlMnOp'), '1AbCdEfGhIjKlMnOp', 'survives cleanPath');
  assert.equal(folderIdFromSpec('Obsidian/Notes'), null);
  assert.equal(folderIdFromSpec('Obsidian/id:notes'), null);
});

test('a folder given by ID is used directly, following shortcuts, without walking My Drive', async () => {
  const { DriveClient, FOLDER_MIME, SHORTCUT_MIME } = await import('../src/drive');
  const items: Record<string, unknown> = {
    shortcut0001: { id: 'shortcut0001', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: 'sharedfolder01', targetMimeType: FOLDER_MIME } },
    sharedfolder01: { id: 'sharedfolder01', mimeType: FOLDER_MIME },
    notafolder001: { id: 'notafolder001', mimeType: 'text/markdown' },
    teamfolder001: { id: 'teamfolder001', mimeType: FOLDER_MIME, driveId: 'drive-1' },
  };
  const make = () => {
    const drive = new DriveClient(async () => 'token');
    const urls: string[] = [];
    (drive as unknown as { req: (u: string) => Promise<unknown> }).req = async (u: string) => {
      urls.push(u);
      assert.ok(u.includes('/files/'), 'no folder listing or creation: ' + u);
      return { json: items[decodeURIComponent(u.split('/files/')[1].split('?')[0])] };
    };
    return { drive, urls };
  };
  const { drive, urls } = make();
  assert.equal(await drive.ensureFolderPath('id:sharedfolder01'), 'sharedfolder01');
  assert.equal(await drive.ensureFolderPath('id:sharedfolder01'), 'sharedfolder01');
  assert.equal(urls.length, 1, 'resolved once, then cached');
  assert.equal(await make().drive.ensureFolderPath('https:/drive.google.com/drive/folders/sharedfolder01'), 'sharedfolder01');
  assert.equal(await make().drive.ensureFolderPath('id:shortcut0001'), 'sharedfolder01');
  await assert.rejects(make().drive.ensureFolderPath('id:notafolder001'), /not a folder/);
  await assert.rejects(make().drive.ensureFolderPath('id:teamfolder001'), /GSync Teams add-on/);
});

test('a shortcut to a shared folder in a My Drive path resolves to the shared folder', async () => {
  const { DriveClient, FOLDER_MIME, SHORTCUT_MIME } = await import('../src/drive');
  const drive = new DriveClient(async () => 'token');
  const created: string[] = [];
  (drive as unknown as { req: (u: string, o?: { method?: string }) => Promise<unknown> }).req = async (u, o) => {
    if (o?.method === 'POST') {
      created.push(u);
      return { json: { id: 'new' } };
    }
    if (u.includes('/files?')) {
      const qy = new URL(u).searchParams.get('q') ?? '';
      if (qy.includes("'root' in parents") && qy.includes("name = 'Obsidian'")) return { json: { files: [{ id: 'obs01', mimeType: FOLDER_MIME }] } };
      if (qy.includes("'obs01' in parents") && qy.includes("name = 'Team'"))
        return { json: { files: [{ id: 'sc', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: 'teamshared', targetMimeType: FOLDER_MIME } }] } };
      return { json: { files: [] } };
    }
    return { json: { id: 'teamshared', mimeType: FOLDER_MIME } };
  };
  assert.equal(await drive.ensureFolderPath('Obsidian/Team'), 'teamshared');
  assert.deepEqual(created, [], 'no duplicate folder is created');
});

test('excluded folders are skipped in the Drive listing, using vault paths for folder pairs', async () => {
  const v = fakeVault({ 'Work/a.md': 'A' });
  const d = fakeDrive({ 'Team/Work/b.md': 'B', 'Team/Work/app/node_modules/x.js': 'X', 'Team/Work/Templates/t.md': 'T' });
  const state: SyncState = {};
  const r = await runSync(v.app as any, d.drive as any, { ...settings, excludes: 'node_modules/\n/Work/Templates/' }, state, hooks,
    { localPrefix: 'Work', remotePath: 'Team/Work', otherPrefixes: [], readOnly: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.drive.skipped.sort(), ['Templates', 'app/node_modules']);
  assert.equal(v.text('Work/b.md'), 'B');
  assert.equal(v.text('Work/app/node_modules/x.js'), undefined);
  assert.equal(v.text('Work/Templates/t.md'), undefined);
  assert.deepEqual(d.calls.trashed, [], 'excluded Drive files are left alone');
});

test('issue 20: "Only sync these plugins" limits installed plugin folders and leaves the rest alone', async () => {
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, onlyPlugins: 'dataview\ntemplater-obsidian\n', excludedPlugins: 'templater-obsidian' };
  assert.equal(configCategory('plugins/dataview/main.js', cfg), 'plugins');
  assert.equal(configCategory('plugins/calendar/main.js', cfg), null, 'not listed');
  assert.equal(configCategory('plugins/templater-obsidian/main.js', cfg), null, 'kept separate wins');
  assert.equal(configCategory('community-plugins.json', cfg), 'pluginList', 'the enabled list is not limited');
  assert.equal(configCategory('app.json', cfg), 'core');
  assert.equal(configCategory('plugins/dataview/main.js', { ...cfg, plugins: false }), null, 'the toggle still turns plugin folders off');
  assert.equal(configCategory('plugins/calendar/main.js', { ...cfg, onlyPlugins: '' }), 'plugins', 'empty list syncs every plugin');
  assert.deepEqual(notSyncedReason('plugins/calendar/main.js', cfg), { key: 'plugins/calendar', reason: 'not listed in "Only sync these plugins"' });
  assert.equal(notSyncedReason('plugins/dataview/main.js', cfg), null);
  assert.match(notSyncedReason('plugins/calendar/main.js', { ...cfg, plugins: false })!.reason, /turned off/);

  const v = fakeVault({ '.obsidian/plugins/calendar/main.js': 'local cal', '.obsidian/plugins/dataview/main.js': 'old dv' });
  const d = fakeDrive({ 'Notes/.obsidian/plugins/calendar/main.js': 'drive cal', 'Notes/.obsidian/plugins/dataview/main.js': 'new dv', 'Notes/.obsidian/plugins/excalidraw/main.js': 'ex' });
  const r = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', {}, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r.errors, []);
  assert.equal(v.text('.obsidian/plugins/dataview/main.js'), 'new dv');
  assert.equal(v.text('.obsidian/plugins/calendar/main.js'), 'local cal', 'unlisted plugin untouched here');
  assert.equal(v.text('.obsidian/plugins/excalidraw/main.js'), undefined, 'unlisted plugin not downloaded');
  assert.equal(r.deleted, 0);
});
