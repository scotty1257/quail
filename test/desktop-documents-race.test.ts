import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocumentGrants } from '../electron/documents';

/*
 * A document that was deleted while it was open, saved while another program makes a file in its place. The other
 * program acts here at the one moment that matters: the new text is written and is about to take the document's name.
 */

const during = vi.hoisted(() => ({ save: undefined as (() => void) | undefined, hardLinks: true }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fs.writeFileSync(...args);
      if (!String(args[0]).endsWith('.tmp')) return;
      during.save?.();
      during.save = undefined;
    },
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      if (!during.hardLinks) throw Object.assign(new Error('ENOTSUP: operation not supported'), { code: 'ENOTSUP' });
      fs.linkSync(...args);
    },
  };
});

let dir: string;
let file: string;
let grants: DocumentGrants;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-docs-race-')));
  file = join(dir, 'plan.md');
  writeFileSync(file, 'old\n');
  chmodSync(file, 0o600);
  grants = new DocumentGrants();
  grants.grant(1, file);
});
afterEach(() => {
  grants.closed(1);
  during.save = undefined;
  during.hardLinks = true;
});

// A volume without hard links, such as a USB stick formatted as exFAT, keeps the same promise.
it.each([true, false])('asks about a file made there during the save (hard links: %s)', (hardLinks) => {
  during.hardLinks = hardLinks;
  const { mtimeMs } = grants.read(1, file) as { mtimeMs: number };
  unlinkSync(file);
  during.save = () => {
    writeFileSync(file, 'theirs\n');
    chmodSync(file, 0o644);
  };
  const save = (from: number) => grants.save(1, { path: file, text: 'mine\n', mtimeMs: from, overReadOnly: false });
  const asked = save(mtimeMs);
  expect(asked).toEqual({
    ok: false,
    ask: { kind: 'changed', mtimeMs: statSync(file).mtimeMs },
    error: 'plan.md changed on disk since you opened it.',
  });
  expect(readFileSync(file, 'utf8')).toBe('theirs\n');
  expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(readdirSync(dir)).toEqual(['plan.md']);
  // A yes replaces the version that was asked about.
  expect(save(statSync(file).mtimeMs)).toMatchObject({ ok: true });
  expect(readFileSync(file, 'utf8')).toBe('mine\n');
});

it.each([true, false])('brings the document back when nothing took its place (hard links: %s)', (hardLinks) => {
  during.hardLinks = hardLinks;
  grants.read(1, file);
  unlinkSync(file);
  expect(grants.save(1, { path: file, text: 'mine\n', overReadOnly: false })).toMatchObject({ ok: true });
  expect(readFileSync(file, 'utf8')).toBe('mine\n');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(['plan.md']);
  expect(existsSync(file)).toBe(true);
});
