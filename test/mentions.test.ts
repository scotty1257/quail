import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandMentions } from '../src/attachments';

const isRoot = process.getuid?.() === 0;
const hasMkfifo = (() => {
  try {
    execFileSync('which', ['mkfifo'], { stdio: 'ignore' });
    return process.platform !== 'win32';
  } catch {
    return false;
  }
})();

describe('expandMentions skips what it cannot read', () => {
  let writer: ChildProcess | undefined;
  afterEach(() => {
    writer?.kill('SIGKILL');
    writer = undefined;
  });

  it.skipIf(isRoot)('skips an unreadable file with a note instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'secret.txt'), 'hidden');
    chmodSync(join(dir, 'secret.txt'), 0o000);
    const r = expandMentions('look at @secret.txt please', dir);
    expect(r.files).toEqual([]);
    expect(r.text).toContain('secret.txt');
    expect(r.text).toMatch(/couldn't read/i);
    expect(r.text).not.toContain('hidden');
  });

  it.skipIf(!hasMkfifo)('does not read from a named pipe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    // A writer that would hand the pipe's contents to a reader, so the old code returns instead of blocking.
    writer = spawn('sh', ['-c', `printf piped > "${fifo}"`], { stdio: 'ignore' });
    const r = expandMentions('@pipe', dir);
    expect(r.files).toEqual([]);
    expect(r.text).not.toContain('piped');
    expect(r.text).toMatch(/not a regular file/i);
  });

  it.skipIf(process.platform === 'win32')('does not read a device such as /dev/zero', () => {
    const r = expandMentions('@/dev/zero', tmpdir());
    expect(r.files).toEqual([]);
    expect(r.text).toMatch(/not a regular file/i);
  });

  it('still attaches regular files and directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'a.txt'), 'alpha');
    const r = expandMentions('@a.txt and @.', dir);
    expect(r.files).toEqual(['a.txt', '.']);
    expect(r.text).toContain('alpha');
  });
});
