import { existsSync, mkdtempSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QUAIL_VERSION } from '../src/version';
import {
  MAX_TILE_BYTES,
  parseTilePath,
  TILE_FRESH_MS,
  TILE_UPSTREAM,
  TileSource,
  tileCacheDir,
  tileUserAgent,
} from '../src/web/tiles';

/** The eight bytes every PNG starts with, then a little body: enough to pass for a tile. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('tile-body')]);

/** A stand-in for the tile server: records what it was asked and answers with `reply`. */
function fakeUpstream(reply: () => Response | Promise<Response> = () => png()) {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), init });
    return reply();
  });
  return { asked, fetch: fetch as unknown as typeof globalThis.fetch };
}

const png = (body: Uint8Array = PNG, type = 'image/png') =>
  new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': type } });

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'quail-tiles-'));
});

describe('parseTilePath', () => {
  it('reads z, x and y from a tile path', () => {
    expect(parseTilePath('/tiles/0/0/0.png')).toEqual({ z: 0, x: 0, y: 0 });
    expect(parseTilePath('/tiles/15/5241/11720.png')).toEqual({ z: 15, x: 5241, y: 11720 });
    expect(parseTilePath('/tiles/19/524287/524287.png')).toEqual({ z: 19, x: 524287, y: 524287 });
  });

  it('refuses coordinates off the world at that zoom', () => {
    expect(parseTilePath('/tiles/0/1/0.png')).toBeUndefined();
    expect(parseTilePath('/tiles/1/0/2.png')).toBeUndefined();
    expect(parseTilePath('/tiles/20/0/0.png')).toBeUndefined();
    expect(parseTilePath('/tiles/19/524288/0.png')).toBeUndefined();
  });

  it('refuses anything that is not plain decimal digits in exactly that shape', () => {
    for (const bad of [
      '/tiles/01/0/0.png',
      '/tiles/1/00/0.png',
      '/tiles/-1/0/0.png',
      '/tiles/+1/0/0.png',
      '/tiles/1/0/0.jpg',
      '/tiles/1/0/0.png?x=1',
      '/tiles/1/0/0.png/',
      '/tiles/1/0/0/0.png',
      '/tiles/1/0.png',
      '/tiles/1/0/0',
      '/tiles/1/0x1/0.png',
      '/tiles/1/1e0/0.png',
      '/tiles/1/ 0/0.png',
      '/tiles/1/%30/0.png',
      '/tiles/1/../0.png',
      '//tiles/1/0/0.png',
      '/tiles/1//0.png',
      'tiles/1/0/0.png',
      '/tiles/１/0/0.png',
      '/tiles/99999999999999999999/0/0.png',
      '',
    ]) {
      expect(parseTilePath(bad), bad).toBeUndefined();
    }
  });
});

describe('TileSource', () => {
  const at = { z: 15, x: 5241, y: 11720 };
  const source = (fetch: typeof globalThis.fetch, now = () => 1_000_000_000_000) =>
    new TileSource({ fetch, now, dir: () => dir, timeoutMs: 1000 });

  it('asks the OpenStreetMap tile server once, says who it is, and sends no cookie or referrer', async () => {
    const up = fakeUpstream();
    const reply = await source(up.fetch).get(at);
    expect(reply).toMatchObject({ ok: true });
    expect(reply.ok && Buffer.from(reply.body).equals(PNG)).toBe(true);
    expect(up.asked).toHaveLength(1);
    expect(up.asked[0].url).toBe('https://tile.openstreetmap.org/15/5241/11720.png');
    expect(TILE_UPSTREAM).toBe('https://tile.openstreetmap.org');
    const init = up.asked[0].init ?? {};
    const headers = new Headers(init.headers);
    expect(headers.get('user-agent')).toBe(tileUserAgent());
    expect(tileUserAgent()).toBe(`quail/${QUAIL_VERSION} (+https://github.com/scotty1257/quail)`);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('referer')).toBe(false);
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps a tile on disk keyed by z/x/y and serves it from there for seven days', async () => {
    const up = fakeUpstream();
    let now = 1_000_000_000_000;
    const tiles = source(up.fetch, () => now);
    await tiles.get(at);
    const file = join(dir, '15', '5241', '11720.png');
    expect(readFileSync(file).equals(PNG)).toBe(true);
    utimesSync(file, now / 1000, now / 1000);
    now += TILE_FRESH_MS - 60_000;
    const again = await tiles.get(at);
    expect(again.ok && Buffer.from(again.body).equals(PNG)).toBe(true);
    expect(up.asked).toHaveLength(1);
    expect(TILE_FRESH_MS).toBeGreaterThanOrEqual(7 * 24 * 3600 * 1000);
  });

  it('fetches a stale tile again, and keeps the old one when the server cannot answer', async () => {
    let fail = false;
    const up = fakeUpstream(() => (fail ? new Response('busy', { status: 503 }) : png()));
    let now = 1_000_000_000_000;
    const tiles = source(up.fetch, () => now);
    await tiles.get(at);
    utimesSync(join(dir, '15', '5241', '11720.png'), now / 1000, now / 1000);
    now += TILE_FRESH_MS + 60_000;
    await tiles.get(at);
    expect(up.asked).toHaveLength(2);
    fail = true;
    utimesSync(join(dir, '15', '5241', '11720.png'), now / 1000 - TILE_FRESH_MS, now / 1000 - TILE_FRESH_MS);
    const stale = await tiles.get(at);
    expect(up.asked).toHaveLength(3);
    expect(stale.ok).toBe(true);
  });

  it('answers 502 and keeps nothing when the server fails, sends no PNG, or sends too much', async () => {
    const big = new Uint8Array(MAX_TILE_BYTES + 1);
    big.set(PNG.subarray(0, 8));
    for (const reply of [
      () => new Response('nope', { status: 404 }),
      () => png(PNG, 'text/html'),
      () => png(PNG, 'image/jpeg'),
      () => png(Buffer.from('<html>not a png</html>')),
      () => png(big),
      () => Promise.reject(new Error('offline')),
    ]) {
      const up = fakeUpstream(reply);
      const out = await source(up.fetch).get(at);
      expect(out).toEqual({ ok: false, status: 502 });
      expect(existsSync(join(dir, '15', '5241', '11720.png'))).toBe(false);
    }
  });

  it('gives up on a server that does not answer in time', async () => {
    const hang: typeof globalThis.fetch = (_url, init) =>
      new Promise((_ok, fail) => init?.signal?.addEventListener('abort', () => fail(new Error('aborted'))));
    const tiles = new TileSource({ fetch: hang, dir: () => dir, timeoutMs: 20 });
    expect(await tiles.get(at)).toEqual({ ok: false, status: 502 });
  });

  it('asks the server for at most two tiles at once, and for the same tile only once', async () => {
    let open = 0;
    let most = 0;
    const release: (() => void)[] = [];
    const fetch = vi.fn(async () => {
      open++;
      most = Math.max(most, open);
      await new Promise<void>((ok) => release.push(ok));
      open--;
      return png();
    });
    const tiles = new TileSource({
      fetch: fetch as unknown as typeof globalThis.fetch,
      dir: () => dir,
      timeoutMs: 5000,
    });
    const wanted = [0, 1, 2, 3].map((x) => tiles.get({ z: 2, x, y: 0 }));
    const twice = tiles.get({ z: 2, x: 0, y: 0 });
    for (let i = 0; i < 20 && fetch.mock.calls.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 5));
      release.splice(0).forEach((ok) => {
        ok();
      });
    }
    const all = await Promise.all([...wanted, twice]);
    expect(all.every((r) => r.ok)).toBe(true);
    expect(most).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps its cache in the data directory, read when called', () => {
    vi.stubEnv('QUAIL_DATA_DIR', '/somewhere/data');
    expect(tileCacheDir()).toBe(join('/somewhere/data', 'tiles'));
    vi.stubEnv('QUAIL_DATA_DIR', '/elsewhere');
    expect(tileCacheDir()).toBe(join('/elsewhere', 'tiles'));
  });
});
