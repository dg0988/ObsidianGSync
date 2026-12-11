import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isExcluded } from '../src/sync';
import { DriveClient, FOLDER_MIME } from '../src/drive';
import { SyncProgress } from '../src/progress';

(globalThis as any).window ??= globalThis;

test('exclude rules: names match at any depth, slashes anchor to the top', () => {
  const rules = ['node_modules/', '.venv', 'build', '/Templates/', 'Projects/out/', '*.tmp', 'desktop.ini'];
  const ex = (p: string) => isExcluded(p, rules, '.obsidian');
  for (const p of ['node_modules', 'node_modules/a.js', 'Code/app/node_modules', 'Code/app/node_modules/x/y.js', 'Code/build/out.bin',
    'Templates', 'Templates/Daily.md', 'Projects/out', 'Projects/out/a.md', 'Notes/a.tmp', 'Photos/desktop.ini', '.obsidian/app.json', 'a/.git/HEAD'])
    assert.ok(ex(p), `${p} should be excluded`);
  for (const p of ['Notes/Templates/Weekly.md', 'Code/Projects/out/a.md', 'Projects/output/a.md', 'node_modules_notes.md', 'builds/a.md', 'Notes/tmp.md'])
    assert.ok(!ex(p), `${p} should be synced`);
});

/** A DriveClient whose folder listings come from a map of folder id -> children. */
function treeDrive(tree: Record<string, [string, boolean][]>) {
  const drive = new DriveClient(async () => 'token');
  const listed: string[] = [];
  let active = 0, maxActive = 0;
  (drive as any).req = async (u: string) => {
    const id = /'([^']+)' in parents/.exec(new URL(u).searchParams.get('q') ?? '')![1];
    listed.push(id);
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    const files = (tree[id] ?? []).map(([name, folder]) => ({ id: `${id}/${name}`, name, mimeType: folder ? FOLDER_MIME : 'text/plain', modifiedTime: '' }));
    return { json: { files } };
  };
  return { drive, listed, maxActive: () => maxActive };
}

test('listTree skips excluded folders without listing them, and reports progress', async () => {
  const { drive, listed } = treeDrive({
    root: [['Notes', true], ['Code', true], ['node_modules', true], ['a.md', false]],
    'root/Notes': [['b.md', false]],
    'root/Code': [['app', true]],
    'root/Code/app': [['node_modules', true], ['main.ts', false]],
    'root/Code/app/node_modules': [['dep', true]],
    'root/node_modules': [['dep', true]],
  });
  const seen: [number, number][] = [];
  const rules = ['node_modules/'];
  const t = await drive.listTree('root', { skip: (p) => isExcluded(p, rules, '.obsidian'), progress: (f, i) => seen.push([f, i]) });
  assert.deepEqual([...t.files.keys()].sort(), ['Code/app/main.ts', 'Notes/b.md', 'a.md']);
  assert.ok(!listed.some((id) => id.includes('node_modules')), `listed: ${listed.join(', ')}`);
  assert.deepEqual([...t.folders.keys()].sort(), ['', 'Code', 'Code/app', 'Notes']);
  assert.deepEqual(seen.at(-1), [4, 8]);
});

test('listTree lists several folders at a time and still finds everything', async () => {
  const tree: Record<string, [string, boolean][]> = { root: [] };
  for (let i = 0; i < 12; i++) {
    tree.root.push([`F${i}`, true]);
    tree[`root/F${i}`] = [[`n${i}.md`, false], ['sub', true]];
    tree[`root/F${i}/sub`] = [[`deep${i}.md`, false]];
  }
  const { drive, maxActive } = treeDrive(tree);
  const t = await drive.listTree('root');
  assert.equal(t.files.size, 24);
  assert.ok(maxActive() > 1 && maxActive() <= 4, `max parallel listings: ${maxActive()}`);
});

test('progress shows the Drive scan before files are counted', () => {
  const p = new SyncProgress(() => 0);
  assert.equal(p.text(), 'GSync: preparing sync…');
  p.scan(3, 120);
  assert.equal(p.text(), 'GSync: scanning Drive… 3 folders, 120 items');
  p.files(0, 50);
  assert.equal(p.text(), 'GSync: 0/50 files checked');
  p.scan(1, 1);
  assert.equal(p.text(), 'GSync: scanning Drive… 1 folder, 1 item');
});
