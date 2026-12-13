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

  it('answers 404 for a missing file with an extension', () => {
    expect(resolveStatic(root, '/missing.js')).toMatchObject({ ok: false, status: 404 });
  });
});
