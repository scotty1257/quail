import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestHash, shortHash } from '../src/util/hash';

afterEach(() => vi.unstubAllEnvs());

const install = () => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-install-'));
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  return dir;
};

describe('the request hash in telemetry', () => {
  it('is keyed per install, so the same prompt hashes differently on two installs', () => {
    install();
    const a = requestHash('system prompt + secret file contents');
    expect(requestHash('system prompt + secret file contents')).toBe(a);
    install();
    expect(requestHash('system prompt + secret file contents')).not.toBe(a);
  });

  it('is not the plain sha256 a guess could be checked against', () => {
    install();
    expect(requestHash('hello')).not.toBe(shortHash('hello'));
  });

  it('keeps its key in a private file in the data folder', () => {
    const dir = install();
    requestHash('x');
    expect(statSync(join(dir, 'telemetry.key')).mode & 0o777).toBe(0o600);
  });
});
