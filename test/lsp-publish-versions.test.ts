import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LspClient, QUIET_MS } from '../src/lsp/client';

const fixture = fileURLToPath(new URL('./fixtures/fake-lsp-publish.mjs', import.meta.url));

/** A client for the fake server in `mode`, and a folder with x.ts holding `text`. */
function start(mode: string, text: string) {
  const root = mkdtempSync(join(tmpdir(), 'quail-lsp-publish-'));
  const file = join(root, 'x.ts');
  writeFileSync(file, text);
  const client = new LspClient({ id: 'fake', command: [process.execPath, fixture, mode] }, root);
  return { client, file };
}

describe('diagnostics after an edit', () => {
  const clients: LspClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.kill();
  });
  const open = (mode: string, text: string) => {
    const s = start(mode, text);
    clients.push(s.client);
    return s;
  };

  it('never returns the errors from an earlier version when the fixed version is not published in time', async () => {
    const { client, file } = open('slow', 'const BAD = 1;\n');
    await client.initialize();
    expect((await client.diagnostics(file, 1000))?.map((d) => d.message)).toEqual(['error in v1']);
    writeFileSync(file, 'const GOOD = 1;\n');
    expect(await client.diagnostics(file, 1000)).toBeUndefined();
  });

  it('returns a clean result for a quiet file well before the full deadline', async () => {
    const { client, file } = open('quiet', 'const BAD = 1;\n');
    await client.initialize();
    expect((await client.diagnostics(file))?.map((d) => d.message)).toEqual(['error in v1']);
    writeFileSync(file, 'const GOOD = 1;\n');
    const started = Date.now();
    expect(await client.diagnostics(file, 6000, QUIET_MS)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2500);
  }, 10_000);
  it('without quietMs, a quiet file is "not checked", never called clean', async () => {
    const { client, file } = open('quiet', 'const BAD = 1;\n');
    await client.initialize();
    await client.diagnostics(file);
    writeFileSync(file, 'const GOOD = 1;\n');
    expect(await client.diagnostics(file, 2000)).toBeUndefined();
  }, 10_000);

  it('returns the publish for the edited version', async () => {
    const { client, file } = open('normal', 'const GOOD = 1;\n');
    await client.initialize();
    expect(await client.diagnostics(file)).toEqual([]);
    writeFileSync(file, 'const BAD = 1;\n');
    expect((await client.diagnostics(file))?.map((d) => d.message)).toEqual(['error in v2']);
  });
});
