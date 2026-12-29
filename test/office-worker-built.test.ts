import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { WORKERS } from '../scripts/workers.mjs';
import { tempDir } from './helpers';
import { docx, para } from './office-files';

it('a built quail finds the thread that reads Office files beside itself', { timeout: 60_000 }, async () => {
  const dist = tempDir('dist');
  const shared = { bundle: true, platform: 'node', format: 'esm', logLevel: 'warning' } as const;
  // As scripts/build.mjs builds the app and scripts/desktop-build.mjs the desktop app's engine.
  for (const { entry, file } of WORKERS)
    await build({ ...shared, entryPoints: [entry], outfile: join(dist, file), packages: 'external' });
  await build({
    ...shared,
    entryPoints: ['src/documents/index.ts'],
    outfile: join(dist, 'app.mjs'),
    packages: 'external',
  });
  const { openDocument } = await import(pathToFileURL(join(dist, 'app.mjs')).href);
  const path = join(dist, 'letter');
  const bytes = docx(para('Dear Ann'));
  writeFileSync(path, bytes);
  const signal = new AbortController().signal;
  expect(await openDocument(path, { name: 'letter', size: bytes.length, signal })).toEqual({
    what: 'a Word document',
    lines: ['Dear Ann'],
  });
});
