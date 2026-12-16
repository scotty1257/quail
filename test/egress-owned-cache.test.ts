import * as fs from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EgressGuard } from '../src/agent/egress';
import { realTempDir } from './helpers';
// The built-in tools register their traits as their modules load; these tests name them only.
import '../src/modes';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readSync: vi.fn(actual.readSync) };
});

/**
 * Every command's taint check asks whether the conversation owns the files it reads. Re-reading and hashing each owned
 * file on every check cost a full read per call; an unchanged file (same inode, size, mtime and ctime) is now
 * answered from what the last check saw.
 */
let out: string;
beforeEach(() => {
  out = realTempDir('owned-cache');
  vi.mocked(fs.readSync).mockClear();
});

function owned(content: string) {
  const g = new EgressGuard();
  const path = join(out, 'check.mjs');
  fs.writeFileSync(path, content);
  g.wrote('write_file', { path, content }, out);
  return { g, path };
}

describe('EgressGuard.owns caching', () => {
  it('answers an unchanged file without reading it again', () => {
    const { g, path } = owned('console.log(1)\n');
    const reads = vi.mocked(fs.readSync).mock.calls.length;
    for (let i = 0; i < 5; i++) expect(g.owns(path)).toBe(true);
    expect(vi.mocked(fs.readSync).mock.calls.length).toBe(reads);
  });

  it('reads again once the file changed, even with the same size and modification time put back', () => {
    const { g, path } = owned('console.log(1)\n');
    const before = fs.statSync(path);
    fs.writeFileSync(path, 'console.log(2)\n');
    fs.utimesSync(path, before.atime, before.mtime);
    expect(g.owns(path)).toBe(false);
  });

  it('still owns a file rewritten with the same content, and caches the new state', () => {
    const { g, path } = owned('console.log(1)\n');
    fs.writeFileSync(path, 'console.log(1)\n');
    expect(g.owns(path)).toBe(true);
    const reads = vi.mocked(fs.readSync).mock.calls.length;
    expect(g.owns(path)).toBe(true);
    expect(vi.mocked(fs.readSync).mock.calls.length).toBe(reads);
  });
});
