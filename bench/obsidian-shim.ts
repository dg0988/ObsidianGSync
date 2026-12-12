// Stands in for the "obsidian" module when GSync's sync code runs under Node for the benchmark.
// requestUrl goes to the real Google Drive API through Node's fetch, with an optional simulated
// network link (round trip + upload/download bandwidth) added on top.
export const Platform = { isAndroidApp: false };
export class TFile {
  path = '';
  stat = { mtime: 0, ctime: 0, size: 0 };
}

export interface NetProfile { rttMs: number; upMbit: number; downMbit: number }
export const NET_PROFILES: Record<string, NetProfile | null> = {
  none: null,
  // Same link as Coffer's published benchmark: 120 ms round trip, 5 Mbit/s up, 20 Mbit/s down.
  mobile: { rttMs: 120, upMbit: 5, downMbit: 20 },
};

let net: NetProfile | null = null;
let upFreeAt = 0;
let downFreeAt = 0;
export const stats = { requests: 0, bytesUp: 0, bytesDown: 0 };
export function setNet(p: NetProfile | null): void { net = p; }

type FakeHandler = (url: string, method: string, headers: Record<string, string>, body: Buffer) => { status: number; headers: Record<string, string>; body: Buffer };
let fake: FakeHandler | null = null;
/** Send Drive requests to an in-memory fake instead of Google (bench --fake-drive). */
export function useFakeDrive(h: FakeHandler): void { fake = h; }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One shared link per direction: transfers queue behind each other, like a real connection. */
async function throttle(bytes: number, mbit: number, dir: 'up' | 'down'): Promise<void> {
  if (!net || bytes <= 0) return;
  const ms = (bytes * 8) / (mbit * 1e6) * 1000;
  const now = Date.now();
  const start = Math.max(now, dir === 'up' ? upFreeAt : downFreeAt);
  const end = start + ms;
  if (dir === 'up') upFreeAt = end; else downFreeAt = end;
  await sleep(end - now);
}

interface Req { url: string; method?: string; body?: string | ArrayBuffer; contentType?: string; headers?: Record<string, string>; throw?: boolean }

export async function requestUrl(o: Req) {
  stats.requests++;
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.contentType) headers['Content-Type'] = o.contentType;
  const upBytes = o.body === undefined ? 0 : typeof o.body === 'string' ? Buffer.byteLength(o.body) : o.body.byteLength;
  stats.bytesUp += upBytes;
  if (net) await sleep(net.rttMs / 2);
  await throttle(upBytes, net?.upMbit ?? 1, 'up');
  let status: number, buf: ArrayBuffer;
  const hdrs: Record<string, string> = {};
  if (fake) {
    const body = o.body === undefined ? Buffer.alloc(0) : typeof o.body === 'string' ? Buffer.from(o.body) : Buffer.from(o.body);
    const r = fake(o.url, o.method ?? 'GET', headers, body);
    status = r.status;
    buf = r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength) as ArrayBuffer;
    for (const [k, v] of Object.entries(r.headers)) hdrs[k.toLowerCase()] = v;
  } else {
    const res = await fetch(o.url, { method: o.method ?? 'GET', headers, body: o.body as BodyInit | undefined });
    status = res.status;
    buf = await res.arrayBuffer();
    res.headers.forEach((v, k) => { hdrs[k] = v; });
  }
  stats.bytesDown += buf.byteLength;
  if (net) await sleep(net.rttMs / 2);
  await throttle(buf.byteLength, net?.downMbit ?? 1, 'down');
  if (o.throw !== false && status >= 400) throw new Error(`HTTP ${status}`);
  return {
    status,
    headers: hdrs,
    arrayBuffer: buf,
    get text() { return new TextDecoder().decode(buf); },
    get json() { return JSON.parse(new TextDecoder().decode(buf)); },
  };
}

// Settings UI classes that GSync's settings module refers to at load time; never used here.
export class Notice { constructor(_m?: string) {} }
export class PluginSettingTab { constructor(..._a: unknown[]) {} }
export class Setting { constructor(..._a: unknown[]) {} }
