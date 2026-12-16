import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupProvider } from '../src/cli/setupprovider';
import { credentialsPath } from '../src/config/credentials';

afterEach(() => vi.restoreAllMocks());

describe('quail setup <provider>', () => {
  it('says a damaged credentials.json must be fixed, instead of crashing, and leaves it alone', async () => {
    const path = credentialsPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ not json');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await setupProvider('openrouter', true)).toBe(1);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/isn't valid JSON; fix or delete/);
    expect(readFileSync(path, 'utf8')).toBe('{ not json');
  });
});
