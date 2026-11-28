import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { saveModelChoice, setTomlString } from '../src/configedit';

describe('setTomlString', () => {
  it('replaces an existing key and keeps comments around it', () => {
    const text =
      '# my config\nhost = "x"\n\n[models]\n# the coder\ncode = "old"   # was fast\nchat = "c"\n\n[ui]\nfullscreen = true\n';
    const out = setTomlString(text, 'models', 'code', 'openrouter/qwen/qwen3-coder');
    expect(out).toBe(
      '# my config\nhost = "x"\n\n[models]\n# the coder\ncode = "openrouter/qwen/qwen3-coder"   # was fast\nchat = "c"\n\n[ui]\nfullscreen = true\n',
    );
    expect(parse(out)).toMatchObject({
      models: { code: 'openrouter/qwen/qwen3-coder', chat: 'c' },
      ui: { fullscreen: true },
    });
  });
  it('adds the key at the end of the table, before the next one', () => {
    const out = setTomlString('[models]\nchat = "c"\n\n[ui]\nmouse = true\n', 'models', 'code', 'm');
    expect(out).toBe('[models]\nchat = "c"\ncode = "m"\n\n[ui]\nmouse = true\n');
  });
  it('ignores commented-out keys and keys in other tables', () => {
    const out = setTomlString('[models]\n# code = "x"\n[think]\ncode = true\n', 'models', 'code', 'm');
    expect(parse(out)).toEqual({ models: { code: 'm' }, think: { code: true } });
    expect(out).toContain('# code = "x"');
  });
  it('creates the table, or the file', () => {
    expect(setTomlString('host = "x"\n', 'models', 'chat', 'm')).toBe('host = "x"\n\n[models]\nchat = "m"\n');
    expect(setTomlString('', 'models', 'chat', 'm')).toBe('[models]\nchat = "m"\n');
  });
  it('quotes values safely', () => {
    expect(parse(setTomlString('', 'models', 'chat', 'a"b\\c'))).toEqual({ models: { chat: 'a"b\\c' } });
  });
});

describe('saveModelChoice', () => {
  it('creates config.toml 0600, and its directory, when neither exists', () => {
    const umask = process.umask(0o022);
    try {
      const p = join(mkdtempSync(join(tmpdir(), 'quail-configedit-')), 'quail', 'config.toml');
      saveModelChoice(p, 'code', 'ornith-1.5:9b');
      expect(readFileSync(p, 'utf8')).toBe('[models]\ncode = "ornith-1.5:9b"\n');
      expect(statSync(p).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });
});
