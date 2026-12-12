// Builds bench/bench.ts with the Obsidian stand-in and runs it. Options are passed through.
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = await mkdtemp(join(tmpdir(), 'gsync-bench-build-'));
try {
  const out = join(dir, 'bench.cjs');
  await build({ entryPoints: ['bench/bench.ts'], outfile: out, bundle: true, platform: 'node', format: 'cjs', target: 'node20', alias: { obsidian: resolve('bench/obsidian-shim.ts') }, logLevel: 'warning' });
  const r = spawnSync(process.execPath, [out, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} finally { await rm(dir, { recursive: true, force: true }); }
