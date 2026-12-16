import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveKey, storedKey } from '../src/config/credentials';
import { writePrivateFile } from '../src/privatefs';

const mode = (p: string) => statSync(p).mode & 0o777;
const dir = () => mkdtempSync(join(tmpdir(), 'quail-atomic-'));

let umask: number;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});

describe('writePrivateFile', () => {
  it('replaces the file in one step instead of truncating it in place', () => {
    const d = dir();
    const p = join(d, 'f.json');
    writeFileSync(p, 'old', { mode: 0o600 });
    const before = statSync(p).ino;
    writePrivateFile(p, 'new');
    expect(readFileSync(p, 'utf8')).toBe('new');
    expect(statSync(p).ino).not.toBe(before);
    expect(readdirSync(d)).toEqual(['f.json']);
  });

  it('creates new files 0600 and keeps the mode of an existing one', () => {
    const d = dir();
    writePrivateFile(join(d, 'new'), 'x');
    expect(mode(join(d, 'new'))).toBe(0o600);
    writeFileSync(join(d, 'script'), 'x');
    chmodSync(join(d, 'script'), 0o700);
    writePrivateFile(join(d, 'script'), 'y');
    expect(mode(join(d, 'script'))).toBe(0o700);
  });

  it('never makes the new contents readable by others when the old file was', () => {
    const d = dir();
    writeFileSync(join(d, 'loose'), 'x');
    chmodSync(join(d, 'loose'), 0o644);
    writePrivateFile(join(d, 'loose'), 'secret');
    expect(mode(join(d, 'loose'))).toBe(0o600);
  });

  it('writes through a symlink and leaves the link in place', () => {
    const d = dir();
    writeFileSync(join(d, 'real.toml'), 'a', { mode: 0o600 });
    symlinkSync(join(d, 'real.toml'), join(d, 'link.toml'));
    writePrivateFile(join(d, 'link.toml'), 'b');
    expect(lstatSync(join(d, 'link.toml')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(d, 'real.toml'), 'utf8')).toBe('b');
  });
});

describe('saveKey', () => {
  it('refuses to overwrite a credentials file that is not valid JSON', () => {
    const p = join(dir(), 'credentials.json');
    writeFileSync(p, '{"openrouter": "sk-1",', { mode: 0o600 });
    expect(() => saveKey('nvidia', 'nv-2', p)).toThrow(`credentials.json isn't valid JSON; fix or delete ${p}`);
    expect(readFileSync(p, 'utf8')).toBe('{"openrouter": "sk-1",');
  });

  it('keeps the other keys when saving one', () => {
    const p = join(dir(), 'credentials.json');
    saveKey('openrouter', 'sk-1', p);
    saveKey('nvidia', 'nv-2', p);
    expect(storedKey('openrouter', p)).toBe('sk-1');
    expect(mode(p)).toBe(0o600);
  });
});
