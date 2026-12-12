// A vault on disk that offers the parts of Obsidian's App/Vault/DataAdapter that runSync uses.
import { promises as fs, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TFile } from './obsidian-shim';

export const LOCAL_SCHEME = 'gsync-bench-local:';

export function diskVault(root: string) {
  const files = new Set<string>();
  const folders = new Set<string>();
  const abs = (p: string) => join(root, ...p.split('/'));
  const addFolders = (p: string) => {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  };
  const stat = (p: string) => {
    if (folders.has(p)) return { type: 'folder' as const, mtime: 0, ctime: 0, size: 0 };
    if (!files.has(p)) return null;
    const s = statSync(abs(p));
    return { type: 'file' as const, mtime: Math.floor(s.mtimeMs), ctime: Math.floor(s.ctimeMs), size: s.size };
  };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const write = async (p: string, data: ArrayBuffer | Uint8Array | string) => {
    await fs.mkdir(dirname(abs(p)), { recursive: true });
    await fs.writeFile(abs(p), typeof data === 'string' ? data : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data)));
    files.add(p);
    addFolders(p);
  };
  const remove = async (p: string) => { await fs.rm(abs(p), { force: true }); files.delete(p); };
  const readBuf = async (p: string) => { const b = await fs.readFile(abs(p)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; };

  const adapter = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => files.has(p) || folders.has(p),
    copy: async (a: string, b: string) => write(b, await readBuf(a)),
    readBinary: readBuf,
    read: async (p: string) => fs.readFile(abs(p), 'utf8'),
    write: async (p: string, s: string) => write(p, s),
    writeBinary: async (p: string, b: ArrayBuffer) => write(p, b),
    remove,
    mkdir: async (p: string) => { await fs.mkdir(abs(p), { recursive: true }); folders.add(p); addFolders(p + '/x'); },
    getResourcePath: (p: string) => LOCAL_SCHEME + encodeURIComponent(abs(p)),
    list: async (dir: string) => {
      const out = { files: [] as string[], folders: [] as string[] };
      for (const f of files) if (dirname(f).replace(/\\/g, '/') === dir) out.files.push(f);
      for (const f of folders) if (f.startsWith(dir + '/') && !f.slice(dir.length + 1).includes('/')) out.folders.push(f);
      return out;
    },
  };
  const vault = {
    configDir: '.obsidian',
    adapter,
    getFiles: () => [...files].filter((p) => !p.startsWith('.obsidian/')).map(tfile),
    getAbstractFileByPath: (p: string) => (files.has(p) ? tfile(p) : folders.has(p) ? {} : null),
    readBinary: async (f: { path: string }) => readBuf(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => write(f.path, b),
    createBinary: async (p: string, b: ArrayBuffer) => write(p, b),
    createFolder: async (p: string) => adapter.mkdir(p),
  };
  const app = { vault, fileManager: { trashFile: async (f: { path: string }) => remove(f.path) } };
  return {
    app, root, files,
    write, remove,
    readSync: (p: string) => readFileSync(abs(p)),
    rename: async (from: string, to: string) => {
      await fs.mkdir(dirname(abs(to)), { recursive: true });
      await fs.rename(abs(from), abs(to));
      files.delete(from); files.add(to); addFolders(to);
    },
  };
}

/** runSync streams local files through fetch(getResourcePath()); serve those reads from disk. */
export function installLocalFetch(): void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(LOCAL_SCHEME)) return real(input, init);
    try {
      return new Response(new Uint8Array(await fs.readFile(decodeURIComponent(url.slice(LOCAL_SCHEME.length)))));
    } catch {
      return new Response(null, { status: 404 });
    }
  }) as typeof fetch;
}
