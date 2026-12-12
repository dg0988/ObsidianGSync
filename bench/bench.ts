// GSync sync benchmark. Runs the same steps as Coffer's published benchmark against GSync's real
// sync engine and the real Google Drive API, on a generated vault, optionally over a simulated link.
// Usage: see bench/README.md. Writes only to a new, dated folder in the test account's Drive
// (moved to Drive's trash at the end unless --keep) and to a temp folder on this computer.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, cpus, platform, release } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DriveClient } from '../src/drive';
import { refreshAccessToken } from '../src/auth';
import { runSync, SyncState, SyncResult } from '../src/sync';
import { DEFAULT_SETTINGS, GSyncSettings } from '../src/settings';
import { setNet, NET_PROFILES, stats, useFakeDrive } from './obsidian-shim';
import { fakeDrive } from './fake-drive';
import { diskVault, installLocalFetch } from './disk-vault';

type Args = { data: string; notes: number; net: string; runs: number; keep: boolean; out: string; fake: boolean };
function parseArgs(): Args {
  const a: Args = { data: '', notes: 10000, net: 'mobile', runs: 3, keep: false, out: '', fake: false };
  for (const arg of process.argv.slice(2)) {
    const [k, v = ''] = arg.replace(/^--/, '').split('=');
    if (k === 'data') a.data = v;
    else if (k === 'notes') a.notes = Number(v);
    else if (k === 'net') a.net = v;
    else if (k === 'runs') a.runs = Number(v);
    else if (k === 'keep') a.keep = true;
    else if (k === 'out') a.out = v;
    else if (k === 'fake-drive') a.fake = true;
    else throw new Error(`Unknown option --${k}`);
  }
  if (!a.data && !a.fake) throw new Error('Pass --data=<path to the test vault\'s .obsidian/plugins/gsync/data.json>');
  if (!(a.net in NET_PROFILES)) throw new Error(`--net must be one of: ${Object.keys(NET_PROFILES).join(', ')}`);
  if (!(a.notes >= 3500)) throw new Error('--notes must be at least 3500 (the move step needs a 3,006-file folder)');
  return a;
}

const MOVE_FOLDER_FILES = 3006;
const IMAGES = 208;
const VIDEO = 'Attachments/video.mp4';

function note(i: number): string {
  const words = randomBytes(900).toString('base64').replace(/[+/=]/g, ' ');
  return `# Note ${i}\n\nLinks: [[Note ${(i * 7) % 1000}]] [[Note ${(i * 13) % 1000}]]\n\n${words}\n`;
}

/** 10,000 notes in folders (one holds 3,006 notes), 208 images, one 20 MB video, like Coffer's vault. */
async function generate(v: ReturnType<typeof diskVault>, notes: number): Promise<{ notePaths: string[] }> {
  const notePaths: string[] = [];
  for (let i = 0; i < notes; i++) {
    const p = i < MOVE_FOLDER_FILES ? `Archive/Note ${i}.md` : `Notes/${Math.floor(i / 500)}/Note ${i}.md`;
    await v.write(p, note(i));
    notePaths.push(p);
  }
  for (let i = 0; i < IMAGES; i++) await v.write(`Attachments/image-${i}.png`, randomBytes(256 * 1024 + (i % 7) * 10 * 1024));
  await v.write(VIDEO, randomBytes(20 * 1024 * 1024));
  return { notePaths };
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const fmt = (ms: number) => (ms >= 10000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

async function main() {
  const args = parseArgs();
  let getToken: () => Promise<string>;
  if (args.fake) {
    useFakeDrive(fakeDrive);
    getToken = async () => 'fake-token';
  } else {
    const saved = JSON.parse(await readFile(args.data, 'utf8')) as Partial<GSyncSettings>;
    if (!saved.clientId || !saved.clientSecret || !saved.refreshToken) throw new Error('That data.json has no Google sign-in. Sign in to GSync in the test vault first.');
    let token = '', expires = 0;
    getToken = async () => {
      if (token && Date.now() < expires - 60_000) return token;
      const t = await refreshAccessToken(saved.clientId!, saved.clientSecret!, saved.refreshToken!);
      token = t.accessToken; expires = t.expiresAt;
      return token;
    };
  }
  const drive = new DriveClient(getToken);
  installLocalFetch();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const remote = `GSync benchmark ${stamp}`;
  const settings: GSyncSettings = { ...DEFAULT_SETTINGS, remoteFolder: remote, maxFileSizeMB: 0, excludes: '', propagateDeletes: true };
  const tmp = await mkdtemp(join(tmpdir(), 'gsync-bench-'));
  const a = diskVault(join(tmp, 'device-a'));
  const b = diskVault(join(tmp, 'device-b'));
  const stateA: SyncState = {}, stateB: SyncState = {};
  const hooks = { checkpoint: async () => {}, progress: () => {} };

  const sync = async (dev: typeof a, state: SyncState): Promise<{ ms: number; r: SyncResult }> => {
    drive.resetCache();
    const t0 = performance.now();
    const r = await runSync(dev.app as never, drive, settings, state, hooks);
    const ms = performance.now() - t0;
    if (r.errors.length) throw new Error(`Sync reported errors: ${r.errors.slice(0, 3).join('; ')}`);
    return { ms, r };
  };
  /** A sync whose time is recorded in `into`; the counts of its last run are shown next to the step. */
  const timed = async (into: number[], dev: typeof a, state: SyncState): Promise<SyncResult> => {
    const before = stats.requests;
    const { ms, r } = await sync(dev, state);
    requestsOf.set(into, stats.requests - before);
    into.push(ms);
    lastOf.set(into, r);
    return r;
  };
  const lastOf = new Map<number[], SyncResult>();
  const requestsOf = new Map<number[], number>();
  const results: { step: string; ms: number[]; moved: string }[] = [];
  const record = (step: string, ms: number[]) => {
    const last = lastOf.get(ms);
    const moved = last ? `${requestsOf.get(ms)} Drive requests, up ${last.uploaded}, down ${last.downloaded}, deleted in Drive ${last.deletedRemote}, deleted here ${last.deletedLocal}` : '';
    results.push({ step, ms, moved });
    console.log(`  ${step.padEnd(36)} ${fmt(median(ms)).padStart(8)}   (runs: ${ms.map(fmt).join(', ')}; last run ${moved})`);
  };

  try {
    console.log(`Generating ${args.notes} notes, ${IMAGES} images and a 20 MB video in ${tmp} ...`);
    const { notePaths } = await generate(a, args.notes);
    let bytes = 0; for (const f of a.files) bytes += a.readSync(f).byteLength;
    console.log(`Vault: ${a.files.size} files, ${(bytes / 1048576).toFixed(1)} MB. ${args.fake ? 'Fake in-memory Drive' : `Drive folder: "${remote}"`}. Network: ${args.net}.`);
    setNet(NET_PROFILES[args.net]);
    await drive.ensureFolderPath(remote);

    console.log('\nFull-vault steps run once (they take a while):');
    const upMs: number[] = [], downMs: number[] = [];
    const up = await timed(upMs, a, stateA);
    record('First device uploads full vault', upMs);
    if (up.uploaded !== a.files.size) throw new Error(`Expected ${a.files.size} uploads, GSync made ${up.uploaded}`);
    const down = await timed(downMs, b, stateB);
    record('New device downloads full vault', downMs);
    if (down.downloaded !== a.files.size) throw new Error(`Expected ${a.files.size} downloads, GSync made ${down.downloaded}`);
    await sync(a, stateA); // settle

    console.log(`\nSmall steps, ${args.runs} runs each (median shown):`);
    // Edited notes come from outside the folder that gets moved, so the steps don't overlap.
    const pick = (k: number) => MOVE_FOLDER_FILES + (k % (args.notes - MOVE_FOLDER_FILES));
    const runs = (n: number) => Array.from({ length: n }, (_, i) => i);
    const noChange: number[] = [];
    for (const _ of runs(args.runs)) await timed(noChange, a, stateA);
    record('Sync with no changes', noChange);

    const send1: number[] = [], recv1: number[] = [];
    for (const i of runs(args.runs)) {
      const n = pick(i);
      await a.write(notePaths[n], note(n) + `\nEdit ${i}\n`);
      await timed(send1, a, stateA);
      await timed(recv1, b, stateB);
    }
    record('Edit 1 note, send', send1);
    record('Edit 1 note, receive', recv1);

    const send100: number[] = [];
    for (const i of runs(args.runs)) {
      for (let k = 0; k < 100; k++) { const n = pick(args.runs + i * 100 + k); await a.write(notePaths[n], note(n) + `\nBulk edit ${i}\n`); }
      await timed(send100, a, stateA);
      await sync(b, stateB);
    }
    record('Edit 100 notes, send', send100);


    const append: number[] = [];
    for (const i of runs(args.runs)) {
      const cur = a.readSync(VIDEO);
      await a.write(VIDEO, Buffer.concat([cur, randomBytes(100)]));
      await timed(append, a, stateA);
      void i;
    }
    record('Add 100 bytes to a 20 MB file, send', append);

    const photo: number[] = [];
    for (const i of runs(args.runs)) {
      await a.write(`Attachments/photo-${i}.jpg`, randomBytes(2 * 1024 * 1024));
      await timed(photo, a, stateA);
    }
    record('Add a 2 MB photo, send', photo);

    // Run once: GSync sends a moved folder as new uploads plus deletions, so on real Drive one run
    // is thousands of requests.
    console.log('\nWhole-folder step, run once:');
    const move: number[] = [];
    for (const f of [...a.files].filter((p) => p.startsWith('Archive/'))) await a.rename(f, 'Moved' + f.slice('Archive'.length));
    await timed(move, a, stateA);
    record(`Move a folder of ${MOVE_FOLDER_FILES} files, send`, move);


    // Check the result: after one more sync the second device must hold exactly the same files.
    await sync(b, stateB);
    const missing = [...a.files].filter((f) => !b.files.has(f) || !a.readSync(f).equals(b.readSync(f)));
    const extra = [...b.files].filter((f) => !a.files.has(f));
    if (missing.length || extra.length) throw new Error(`Devices differ after sync: ${missing.length} missing or different, ${extra.length} extra (e.g. ${[...missing, ...extra].slice(0, 3).join(', ')})`);
    console.log(`\nChecked: both devices hold the same ${a.files.size} files.`);


    const report = {
      tool: 'GSync', drive: args.fake ? 'fake (in memory)' : 'Google Drive', date: new Date().toISOString(), network: args.net, profile: NET_PROFILES[args.net],
      vault: { files: a.files.size, megabytes: +(bytes / 1048576).toFixed(1), notes: args.notes },
      machine: { platform: platform(), release: release(), cpu: cpus()[0]?.model, node: process.version },
      requests: stats.requests, results: results.map((r) => ({ step: r.step, medianMs: Math.round(median(r.ms)), runsMs: r.ms.map(Math.round), lastRun: r.moved })),
    };
    const out = args.out || `gsync-bench-${stamp}.json`;
    await writeFile(out, JSON.stringify(report, null, 2));
    console.log(`\nSaved results to ${out}`);
  } finally {
    setNet(null);
    if (!args.keep) {
      try { await drive.trash(await drive.ensureFolderPath(remote)); console.log(`Moved "${remote}" to Drive's trash.`); }
      catch (e) { console.log(`Could not trash "${remote}" in Drive: ${(e as Error).message}`); }
    }
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(`\nBenchmark stopped: ${(e as Error).message}`); process.exitCode = 1; });
