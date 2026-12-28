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

  /** `change` as it happens once, under the first look. */
  const once = (change: () => void) => {
    let isDone = false;
    return () => {
      if (!isDone) change();
      isDone = true;
    };
  };
  const turned = (link: string, to: string) => {
    rmSync(link);
    symlinkSync(to, link);
  };

  it('is that of the new file, read anew, when a save put it in the old one’s place just then', async () => {
    const own = join(project, 'own.png');
    during.before = once(() => {
      writeFileSync(join(project, 'saving'), 'newer');
      renameSync(join(project, 'saving'), own);
    });
    expect(await read(own)).toEqual({ text: 'newer', place: { real: own, links: 1 } });
  });

  it('is never the place of another file than the one that was read, when a link was turned to it', async () => {
    const [own, secret, link] = [join(project, 'own.png'), join(outside, 'private.png'), join(project, 'link.png')];
    symlinkSync(secret, link);
    during.before = once(() => turned(link, own));
    expect(await read(link)).toEqual({ text: 'own', place: { real: own, links: 1 } });
    // Turned again under the second look: quail can't tell, and tries no more.
    let leadsTo = own;
    let looks = 0;
    during.before = () => {
      looks++;
      leadsTo = leadsTo === own ? secret : own;
      turned(link, leadsTo);
    };
    expect(await read(link)).toEqual({ text: 'private', place: undefined });
    expect(looks).toBe(2);
  });

  it('nor one in a folder that became a link to the file’s own right after the look', async () => {
    const [folder, link] = [join(project, 'pictures'), join(project, 'link.png')];
    const secret = join(outside, 'private.png');
    mkdirSync(folder);
    writeFileSync(join(folder, 'private.png'), 'own');
    symlinkSync(secret, link);
    during.before = once(() => turned(link, join(folder, 'private.png')));
    during.after = once(() => {
      renameSync(folder, `${folder}-before`);
      symlinkSync(outside, folder);
    });
    expect(await read(link)).toEqual({ text: 'private', place: { real: secret, links: 1 } });
  });
});
