import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDir } from '../paths';
import { QUAIL_VERSION } from '../version';

/**
 * The street map under the page's map: OpenStreetMap raster tiles that the engine fetches and the page asks for at
 * /tiles/{z}/{x}/{y}.png, from quail web's server and the desktop app's quail:// scheme alike. The page asks only the
 * engine, so its Content-Security-Policy stays `img-src 'self'` and no tile server learns the browser's address.
 *
 * The OpenStreetMap tile policy (issue #198) sets the rest: an identifying User-Agent, tiles kept at least seven days,
 * no bulk download or prefetch, and the server is best effort. So a tile is fetched only when a page asks for it, at
 * most two at a time, and kept on disk keyed only by z/x/y. Everything that could go wrong upstream (an error, a
 * redirect, a body that is not a PNG or is too large, no answer in time) is a 502 with no body, never a partial tile.
 */

/** The OpenStreetMap Foundation's tile server. */
export const TILE_UPSTREAM = 'https://tile.openstreetmap.org';
/** The deepest zoom the tile server renders, and the page's own MAX_ZOOM. */
export const MAX_TILE_ZOOM = 19;
/** How long a tile on disk is used without asking again: the seven days the tile policy asks for at least. */
export const TILE_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** The largest tile accepted. A busy city tile is 30 to 60 KiB; anything near this is not a tile. */
export const MAX_TILE_BYTES = 256 * 1024;
/** The most tile requests in flight at once: the tile policies ask for two connections at most. */
export const MAX_UPSTREAM = 2;
const DEFAULT_TIMEOUT_MS = 10_000;
/** The first eight bytes of every PNG file. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A tile's address in the standard web map numbering. */
export interface TileAddress {
  z: number;
  x: number;
  y: number;
}

/** A tile's bytes, or the 502 that stands for every upstream failure. */
export type TileResult = { ok: true; body: Uint8Array } | { ok: false; status: 502 };

/** What the tile server is told about who is asking, as its policy requires: the app, its version and where it lives. */
export const tileUserAgent = () => `quail/${QUAIL_VERSION} (+https://github.com/scotty1257/quail)`;

/** Where tiles are kept: the tiles folder in quail's data directory, read when called. */
export const tileCacheDir = () => join(dataDir(), 'tiles');

/** A whole number written in plain decimal with no sign or leading zero, at most seven digits (2^19 has six). */
const PLAIN_NUMBER = /^(0|[1-9][0-9]{0,6})$/;

/**
 * The tile a request path asks for, or undefined for anything else. Only `/tiles/{z}/{x}/{y}.png` is accepted, with z
 * from 0 to 19 and x and y on the world at that zoom, each in plain decimal digits: no sign, leading zero, encoding,
 * query or extra segment is tidied into a tile, so a cache file name can only ever be built from three small numbers.
 */
export function parseTilePath(path: string): TileAddress | undefined {
  const parts = path.split('/');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'tiles' || !parts[4].endsWith('.png')) return undefined;
  const digits = [parts[2], parts[3], parts[4].slice(0, -'.png'.length)];
  if (!digits.every((d) => PLAIN_NUMBER.test(d))) return undefined;
  const [z, x, y] = digits.map(Number);
  if (z > MAX_TILE_ZOOM) return undefined;
  const side = 2 ** z;
  if (x >= side || y >= side) return undefined;
  return { z, x, y };
}

export interface TileSourceOptions {
  /** The fetch to ask the tile server with; tests pass a fake, so no test reaches the real server. */
  fetch?: typeof globalThis.fetch;
  /** The clock, in milliseconds, that decides whether a tile on disk is still fresh. */
  now?: () => number;
  /** The folder tiles are kept in, read on each request. */
  dir?: () => string;
  timeoutMs?: number;
}

/**
 * Fetches tiles from TILE_UPSTREAM and keeps them on disk. A fresh tile on disk is served without asking; a stale or
 * missing one is fetched, and a stale one is still served when the server cannot answer. Two requests for one tile
 * share a fetch, and at most MAX_UPSTREAM fetches run at once; the rest wait their turn.
 */
export class TileSource {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly dir: () => string;
  private readonly timeoutMs: number;
  private readonly inFlight = new Map<string, Promise<TileResult>>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(o: TileSourceOptions = {}) {
    this.fetch = o.fetch ?? globalThis.fetch;
    this.now = o.now ?? Date.now;
    this.dir = o.dir ?? tileCacheDir;
    this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The tile's bytes, from disk when fresh, else from the tile server. */
  get(tile: TileAddress): Promise<TileResult> {
    const key = `${tile.z}/${tile.x}/${tile.y}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const work = this.load(tile).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }

  private async load(tile: TileAddress): Promise<TileResult> {
    const file = join(this.dir(), String(tile.z), String(tile.x), `${tile.y}.png`);
    const cached = readCached(file);
    if (cached && this.now() - cached.savedAt < TILE_FRESH_MS) return { ok: true, body: cached.body };
    const fetched = await this.turn(() => fetchTile(this.fetch, tile, this.timeoutMs));
    if (!fetched) return cached ? { ok: true, body: cached.body } : { ok: false, status: 502 };
    saveTile(file, fetched);
    return { ok: true, body: fetched };
  }

  /** Runs `job` once fewer than MAX_UPSTREAM others are running. */
  private async turn<T>(job: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_UPSTREAM) await new Promise<void>((go) => this.waiting.push(go));
    this.running++;
    try {
      return await job();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

/** A tile on disk and when it was saved, or undefined when there is none or it cannot be read. */
function readCached(file: string): { body: Uint8Array; savedAt: number } | undefined {
  try {
    const savedAt = statSync(file).mtimeMs;
    const body = readFileSync(file);
    return isPng(body) ? { body, savedAt } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes a tile through a temporary file, so a reader never sees half of one. A failed write only costs the cache. */
function saveTile(file: string, body: Uint8Array): void {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, body);
    renameSync(temp, file);
  } catch {
    // The tile is still served from memory this once; the next request fetches it again.
  }
}

const isPng = (body: Uint8Array) => body.length > PNG_SIGNATURE.length && PNG_SIGNATURE.equals(body.subarray(0, 8));

/**
 * One tile from the tile server, or undefined for anything but a whole PNG under MAX_TILE_BYTES: an error status, a
 * redirect, another content type, a body that does not start as a PNG, one too long, or no answer in time. It sends
 * no cookie and no referrer (Node's fetch keeps no cookie jar; the options say so for any other).
 */
async function fetchTile(
  fetch: typeof globalThis.fetch,
  tile: TileAddress,
  timeoutMs: number,
): Promise<Uint8Array | undefined> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(`${TILE_UPSTREAM}/${tile.z}/${tile.x}/${tile.y}.png`, {
      headers: { 'User-Agent': tileUserAgent(), Accept: 'image/png' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal,
    });
    if (res.status !== 200 || res.headers.get('content-type')?.split(';')[0].trim() !== 'image/png') {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const body = await readCapped(res, MAX_TILE_BYTES);
    return body && isPng(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/** The whole body, or undefined once it passes `max` bytes (the rest is not read). */
async function readCapped(res: Response, max: number): Promise<Uint8Array | undefined> {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The headers a served tile carries: a PNG the browser may keep privately for a week, as the engine does. */
export const TILE_HEADERS: Record<string, string> = {
  'Content-Type': 'image/png',
  'Cache-Control': `private, max-age=${TILE_FRESH_MS / 1000}`,
};
