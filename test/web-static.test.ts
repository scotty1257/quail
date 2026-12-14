import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { resolveStatic } from '../src/web/static';

let root: string;

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'quail-static-')));
  root = join(base, 'root');
  mkdirSync(root);
  writeFileSync(join(root, 'index.html'), '<html></html>');
  writeFileSync(join(root, 'app.js'), 'x');
  writeFileSync(join(root, 'theme.js'), 'x');
  mkdirSync(join(root, 'fonts'));
  writeFileSync(join(root, 'fonts', 'a.woff2'), 'wOF2');
  writeFileSync(join(root, 'fonts', 'OFL-a.txt'), 'licence');
  writeFileSync(join(root, 'stray.woff2'), 'wOF2');
  mkdirSync(join(root, 'fonts', 'deep'));
  writeFileSync(join(root, 'fonts', 'deep', 'b.woff2'), 'wOF2');
  writeFileSync(join(base, 'secret.txt'), 'secret');
  symlinkSync(join(base, 'secret.txt'), join(root, 'leak.txt'));
});

describe('resolveStatic', () => {
  it.each(['/../secret.txt', '/%2e%2e/secret.txt', '/a\\b', '/a%00b', '/%E0%A4%A'])('refuses %s with 400', (p) => {
    const t = resolveStatic(root, p);
    expect(t.ok).toBe(false);
    if (!t.ok) expect(t.status).toBe(400);
  });

  it('refuses a symlink that leaves the root', () => {
    const t = resolveStatic(root, '/leak.txt');
    expect(t).toMatchObject({ ok: false, status: 400 });
  });

  it('gives index.html with no-cache for a path without an extension', () => {
    expect(resolveStatic(root, '/c/abc')).toEqual({
      ok: true,
      file: join(root, 'index.html'),
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'no-cache',
    });
  });

  it('gives a file its content type and a short cache', () => {
    expect(resolveStatic(root, '/app.js')).toEqual({
      ok: true,
      file: join(root, 'app.js'),
      contentType: 'text/javascript; charset=utf-8',
      cacheControl: 'public, max-age=300',
    });
  });

  it('lets a browser keep a font for a day, since its unhashed name can change but its bytes rarely do', () => {
    expect(resolveStatic(root, '/fonts/a.woff2')).toEqual({
      ok: true,
      file: join(root, 'fonts', 'a.woff2'),
      contentType: 'font/woff2',
      cacheControl: 'public, max-age=86400',
    });
  });

  it('keeps every other file on its own header: the page, the theme script, a licence, a font elsewhere', () => {
    const cache = (path: string) => {
      const t = resolveStatic(root, path);
      return t.ok ? t.cacheControl : t.status;
    };
    expect(cache('/index.html')).toBe('no-cache');
    expect(cache('/')).toBe('no-cache');
    expect(cache('/fonts')).toBe('no-cache');
    expect(cache('/theme.js')).toBe('public, max-age=300');
    expect(cache('/app.js')).toBe('public, max-age=300');
    expect(cache('/fonts/OFL-a.txt')).toBe('public, max-age=300');
    expect(cache('/stray.woff2')).toBe('public, max-age=300');
    expect(cache('/fonts/deep/b.woff2')).toBe('public, max-age=300');
    expect(cache('/fonts/missing.woff2')).toBe(404);
    expect(cache('/fonts/../a.woff2')).toBe(400);
  });

  it('shows a licence as plain text', () => {
    expect(resolveStatic(root, '/fonts/OFL-a.txt')).toMatchObject({
      ok: true,
      contentType: 'text/plain; charset=utf-8',
    });
  });

  it('answers 404 for a missing file with an extension', () => {
    expect(resolveStatic(root, '/missing.js')).toMatchObject({ ok: false, status: 404 });
  });
});
