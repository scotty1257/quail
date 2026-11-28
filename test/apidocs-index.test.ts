import { closeSync, ftruncateSync, mkdtempSync, openSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { apiIndex } from '../src/apidocs';
import { ApiIndex } from '../src/apidocs/apiindex';
import type { ApiEntry } from '../src/apidocs/parse';
import { DEFAULTS } from '../src/config';

describe('apidocs', () => {
  it('indexes many entries with the same name quickly', () => {
    const entries: ApiEntry[] = Array.from({ length: 40_000 }, (_, i) => ({
      key: `T${i}.Run`,
      name: 'Run',
      type: 'T',
      kind: 'method',
      signature: 'Run()',
      summary: '',
      source: 's',
    }));
    const started = Date.now();
    const idx = new ApiIndex(entries);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(idx.members('T')).toHaveLength(40_000);
  });

  it('skips a doc file over 50 MB', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-apidocs-'));
    const file = join(cwd, 'huge.md');
    const fd = openSync(file, 'w');
    writeSync(fd, '## Big.Thing\nA thing.\n');
    ftruncateSync(fd, 60 * 1024 * 1024);
    closeSync(fd);
    const config = { ...DEFAULTS, apiDocs: { paths: [file], auto: true } };
    expect(apiIndex(config, cwd)).toBeUndefined();
  });
});
