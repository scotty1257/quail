import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocumentGrants } from '../electron/documents';

/*
 * A document that was deleted while it was open, saved while another program makes a file in its place. The other
 * program acts here at the one moment that matters: the save has found no file and is about to make one.
 */

const during = vi.hoisted(() => ({ save: undefined as (() => void) | undefined }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      if (args[1] === 'wx') during.save?.();
      during.save = undefined;
      return fs.openSync(...args);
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
});

it('asks about a file made there during the save', () => {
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

// Such a link has the name, but no file and no time that could be asked about.
it('answers when a link that leads nowhere is made there during the save', () => {
  grants.read(1, file);
  unlinkSync(file);
  during.save = () => symlinkSync(join(dir, 'missing', 'plan.md'), file);
  const save = () => grants.save(1, { path: file, text: 'mine\n', overReadOnly: false });
  expect(save()).toMatchObject({ ok: false, error: 'plan.md changed on disk since you opened it.' });
  expect(save()).toMatchObject({ ok: true });
  expect(readFileSync(file, 'utf8')).toBe('mine\n');
  expect(lstatSync(file).isSymbolicLink()).toBe(false);
});

it('brings the document back when nothing took its place', () => {
  grants.read(1, file);
  unlinkSync(file);
  expect(grants.save(1, { path: file, text: 'mine\n', overReadOnly: false })).toMatchObject({ ok: true });
  expect(readFileSync(file, 'utf8')).toBe('mine\n');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(['plan.md']);
  expect(existsSync(file)).toBe(true);
});
