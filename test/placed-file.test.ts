import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPlacedFile } from '../src/util/plainfile';
import { realTempDir } from './helpers';

/** What happens on the disk as quail looks up where a path leads: before the look, and right after it. */
const during = vi.hoisted(() => ({ before: () => {}, after: () => {} }));
vi.mock('../src/pathutil', async (original) => {
  const real = await original<typeof import('../src/pathutil')>();
  return {
    ...real,
    realTarget: (path: string) => {
      during.before();
      const found = real.realTarget(path);
      during.after();
      return found;
    },
  };
});

describe('where a file that was read really is', () => {
  let project = '';
  let outside = '';
  beforeEach(() => {
    [project, outside] = [realTempDir('placed-project'), realTempDir('placed-outside')];
    writeFileSync(join(project, 'own.png'), 'own');
    writeFileSync(join(outside, 'private.png'), 'private');
  });
  afterEach(() => {
    during.before = () => {};
    during.after = () => {};
  });
  const read = async (path: string) => {
    const { bytes, place } = await readPlacedFile(path);
    return { text: bytes.toString(), place };
  };

  it('is its real path, with the links on the way followed, and how many names it has', async () => {
    const own = join(project, 'own.png');
    expect(await read(own)).toEqual({ text: 'own', place: { real: own, links: 1 } });
    symlinkSync(outside, join(project, 'pictures'));
    const secret = join(outside, 'private.png');
    const byLink = join(project, 'pictures', 'private.png');
    expect(await read(byLink)).toEqual({ text: 'private', place: { real: secret, links: 1 } });
    linkSync(secret, join(project, 'second.png'));
    expect((await read(join(project, 'second.png'))).place).toEqual({ real: join(project, 'second.png'), links: 2 });
  });

  it('is never the place of another file that a link was turned to after the read began', async () => {
    const link = join(project, 'link.png');
    symlinkSync(join(outside, 'private.png'), link);
    during.before = () => {
      rmSync(link);
      symlinkSync(join(project, 'own.png'), link);
    };
    const { text, place } = await read(link);
    expect(text).toBe('private');
    expect(place?.real).not.toBe(join(project, 'own.png'));
  });

  it('nor one in a folder that became a link to the file’s own right after the look', async () => {
    const [folder, link] = [join(project, 'pictures'), join(project, 'link.png')];
    mkdirSync(folder);
    writeFileSync(join(folder, 'private.png'), 'own');
    symlinkSync(join(outside, 'private.png'), link);
    during.before = () => {
      rmSync(link);
      symlinkSync(join(folder, 'private.png'), link);
    };
    during.after = () => {
      renameSync(folder, `${folder}-before`);
      symlinkSync(outside, folder);
    };
    const { text, place } = await read(link);
    expect(text).toBe('private');
    expect(place?.real).not.toBe(join(folder, 'private.png'));
  });
});
