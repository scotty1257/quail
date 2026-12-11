import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSmallFile } from '../src/util/smallfile';

describe('readSmallFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-smallfile-'));

  it('reads a file at the cap and refuses one byte more', () => {
    const at = join(dir, 'at.md');
    const over = join(dir, 'over.md');
    writeFileSync(at, 'x'.repeat(16));
    writeFileSync(over, 'x'.repeat(17));
    expect(readSmallFile(at, 16)).toEqual({ text: 'x'.repeat(16) });
    expect(readSmallFile(over, 16)).toEqual({ problem: "it's over 0 KB", size: 17 });
  });

  it('names an unreadable file by error code, not by its path, so the trust hash is the same in every checkout', () => {
    const locked = join(dir, 'locked.md');
    writeFileSync(locked, 'secret');
    chmodSync(locked, 0o000);
    const r = readSmallFile(locked, 1024);
    chmodSync(locked, 0o600);
    expect(r).toEqual({ problem: "couldn't read it (EACCES)", size: 0 });
  });

  it('is undefined for a missing file', () => {
    expect(readSmallFile(join(dir, 'missing.md'), 1024)).toBeUndefined();
  });
});
