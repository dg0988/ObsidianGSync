// An in-memory stand-in for the parts of the Google Drive API that GSync uses. With --fake-drive
// the benchmark runs against it instead of Google, so the harness can be checked without a Google
// account, and so GSync's own speed over the simulated link can be seen without Google's API time.
import { createHash } from 'node:crypto';

const FOLDER = 'application/vnd.google-apps.folder';
interface Item { id: string; name: string; mimeType: string; parent: string; trashed: boolean; data?: Buffer; modifiedTime: string; version: number }
export interface FakeResponse { status: number; headers: Record<string, string>; body: Buffer }

const items = new Map<string, Item>([['root', { id: 'root', name: 'My Drive', mimeType: FOLDER, parent: '', trashed: false, modifiedTime: new Date().toISOString(), version: 1 }]]);
const sessions = new Map<string, { target: { id?: string; name?: string; parent?: string }; size: number; got: Buffer[]; received: number }>();
let seq = 0;
const newId = () => `fake${(++seq).toString().padStart(8, '0')}`;
let clock = Date.now();
const now = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();

function meta(i: Item): Record<string, unknown> {
  const m: Record<string, unknown> = { id: i.id, name: i.name, mimeType: i.mimeType, modifiedTime: i.modifiedTime, version: String(i.version), trashed: i.trashed, capabilities: { canAddChildren: true, canEdit: true, canShare: true } };
  if (i.data) {
    m.size = String(i.data.length);
    m.md5Checksum = createHash('md5').update(i.data).digest('hex');
    m.sha256Checksum = createHash('sha256').update(i.data).digest('hex');
  }
  return m;
}
const json = (status: number, v: unknown, headers: Record<string, string> = {}): FakeResponse =>
  ({ status, headers: { 'content-type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify(v)) });
const notFound = () => json(404, { error: { code: 404, message: 'File not found' } });

function put(target: { id?: string; name?: string; parent?: string }, data: Buffer): Item {
  if (target.id) {
    const it = items.get(target.id);
    if (!it) throw new Error('missing');
    it.data = data; it.version++; it.modifiedTime = now();
    return it;
  }
  const it: Item = { id: newId(), name: target.name ?? 'untitled', mimeType: 'application/octet-stream', parent: target.parent ?? 'root', trashed: false, data, modifiedTime: now(), version: 1 };
  items.set(it.id, it);
  return it;
}

/** Parses the queries GSync sends: "'<id>' in parents and trashed = false [and name = '<n>' and (...)]". */
function list(q: string, pageToken: string): FakeResponse {
  const unq = (s: string) => s.replace(/\\(.)/g, '$1');
  const parent = /^'((?:[^'\\]|\\.)*)' in parents/.exec(q)?.[1];
  const name = / and name = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1];
  const foldersOnly = q.includes(`mimeType = '${FOLDER}'`);
  if (parent === undefined) return json(400, { error: { message: `fake drive cannot parse q: ${q}` } });
  const all = [...items.values()].filter((i) => i.parent === unq(parent) && !i.trashed && (name === undefined || i.name === unq(name)) && (!foldersOnly || i.mimeType === FOLDER));
  const start = Number(pageToken || 0);
  const page = all.slice(start, start + 1000);
  const next = start + 1000 < all.length ? String(start + 1000) : undefined;
  return json(200, { files: page.map(meta), ...(next ? { nextPageToken: next } : {}) });
}

export function fakeDrive(url: string, method: string, headers: Record<string, string>, body: Buffer): FakeResponse {
  const u = new URL(url);
  const h = (k: string) => Object.entries(headers).find(([n]) => n.toLowerCase() === k)?.[1];
  const upload = u.pathname.startsWith('/upload/');
  const idMatch = /\/files\/([^/]+)$/.exec(u.pathname);
  const id = idMatch ? decodeURIComponent(idMatch[1]) : undefined;
  const type = u.searchParams.get('uploadType');

  if (upload && u.searchParams.get('upload_id')) {
    const s = sessions.get(u.searchParams.get('upload_id')!);
    if (!s) return notFound();
    const range = h('content-range') ?? '';
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (m && Number(m[1]) === s.received) { s.got.push(body); s.received += body.length; }
    if (s.received === s.size && (m || range === 'bytes */0')) {
      sessions.delete(u.searchParams.get('upload_id')!);
      return json(200, meta(put(s.target, Buffer.concat(s.got))));
    }
    return { status: 308, headers: s.received ? { range: `bytes=0-${s.received - 1}` } : {}, body: Buffer.alloc(0) };
  }
  if (upload && type === 'resumable') {
    const sid = newId();
    const m = method === 'POST' ? JSON.parse(body.toString() || '{}') as { name?: string; parents?: string[] } : {};
    if (id && !items.has(id)) return notFound();
    sessions.set(sid, { target: id ? { id } : { name: m.name, parent: m.parents?.[0] }, size: Number(h('x-upload-content-length') ?? 0), got: [], received: 0 });
    return { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}` }, body: Buffer.alloc(0) };
  }
  if (upload && type === 'multipart' && method === 'POST') {
    const boundary = /boundary=([^;]+)/.exec(h('content-type') ?? '')?.[1];
    if (!boundary) return json(400, {});
    const text = body.toString('latin1');
    const parts = text.split(`--${boundary}`);
    const metaJson = JSON.parse(parts[1].split('\r\n\r\n')[1].trim()) as { name: string; parents: string[] };
    const p2 = parts[2];
    const dataStart = p2.indexOf('\r\n\r\n') + 4;
    const data = Buffer.from(p2.slice(dataStart, p2.length - 2), 'latin1');
    return json(200, meta(put({ name: metaJson.name, parent: metaJson.parents[0] }, data)));
  }
  if (upload && type === 'media' && id) {
    if (!items.has(id)) return notFound();
    return json(200, meta(put({ id }, body)));
  }
  if (!upload && !id && method === 'GET') return list(u.searchParams.get('q') ?? '', u.searchParams.get('pageToken') ?? '');
  if (!upload && !id && method === 'POST') {
    const m = JSON.parse(body.toString()) as { name: string; mimeType: string; parents: string[] };
    const it: Item = { id: newId(), name: m.name, mimeType: m.mimeType, parent: m.parents[0], trashed: false, modifiedTime: now(), version: 1 };
    items.set(it.id, it);
    return json(200, { id: it.id });
  }
  if (!upload && id) {
    const it = items.get(id);
    if (!it) return notFound();
    if (method === 'PATCH') {
      const m = JSON.parse(body.toString() || '{}') as { trashed?: boolean };
      if (m.trashed) { it.trashed = true; it.version++; }
      return json(200, meta(it));
    }
    if (u.searchParams.get('alt') === 'media') {
      const data = it.data ?? Buffer.alloc(0);
      const r = /^bytes=(\d+)-(\d+)$/.exec(h('range') ?? '');
      if (!r) return { status: 200, headers: {}, body: data };
      const start = Number(r[1]), end = Math.min(Number(r[2]), data.length - 1);
      return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${data.length}` }, body: data.subarray(start, end + 1) };
    }
    return json(200, meta(it));
  }
  return json(400, { error: { message: `fake drive has no handler for ${method} ${u.pathname}` } });
}
