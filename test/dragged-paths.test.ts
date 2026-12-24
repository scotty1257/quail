import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandMentions, extractImages, namedPaths, readImageMentions } from '../src/attachments';
import type { Rules } from '../src/settings';
import { convertPicture } from '../src/util/convertpicture';
import { realTempDir } from './helpers';

/**
 * A file dragged into the terminal arrives as a path with a backslash before every character a shell would read
 * (#375): spaces, parentheses, apostrophes, ampersands.
 */
const rules: Rules = { allow: [], deny: [], ask: [] };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const onMac = process.platform === 'darwin';

/** A folder holding a PNG under each name. */
function folder(...names: string[]): string {
  const dir = realTempDir('dragged');
  for (const name of names) writeFileSync(join(dir, name), PNG);
  return dir;
}

/** A 2 × 1 px bitmap: a red pixel and a blue one. */
const BMP = Buffer.concat([
  Buffer.from('BM'),
  Buffer.from(Uint32Array.of(62, 0, 54, 40, 2, 1).buffer),
  Buffer.from(Uint16Array.of(1, 24).buffer),
  Buffer.from(Uint32Array.of(0, 8, 2835, 2835, 0, 0).buffer),
  Buffer.from([0, 0, 255, 255, 0, 0, 0, 0]),
]);

describe('an image dragged into the terminal', () => {
  it.each([
    ['photo (1).png', 'photo\\ \\(1\\).png'],
    ["Al's cat.png", "Al\\'s\\ cat.png"],
    ['a&b.png', 'a\\&b.png'],
    ['50% [new] $5.png', '50%\\ \\[new\\]\\ \\$5.png'],
    ['plain name.png', 'plain\\ name.png'],
  ])('is attached when it is called %s', (name, dragged) => {
    const dir = folder(name);
    const r = extractImages(`what is in ${dir}/${dragged}?`, dir, rules);
    expect(r).toEqual({
      text: `what is in [image: ${name}]?`,
      images: [PNG.toString('base64')],
      names: [name],
      skipped: [],
    });
    expect(namedPaths(dragged)).toContain(name);
    // The same with an @ in front, from a page.
    expect(readImageMentions(`see @${dragged}.`, dir, rules).text).toBe(`see [image: ${name}].`);
  });

  it('is attached once when it is named twice, and each place it is named says so', () => {
    const dir = folder('shot.png', 'other.png');
    const named = extractImages('compare shot.png with ./shot.png, then other.png', dir, rules);
    expect(named.text).toBe('compare [image: shot.png] with [image: shot.png], then [image: other.png]');
    expect(named.names).toEqual(['shot.png', 'other.png']);
    expect(named.images).toHaveLength(2);
    const mentioned = readImageMentions('is @shot.png like @shot.png?', dir, rules);
    expect(mentioned.text).toBe('is [image: shot.png] like [image: shot.png]?');
    expect(mentioned.images).toHaveLength(1);
  });

  it('leaves the words around it as they are, whatever its name holds', () => {
    const dir = folder('price $& up.png');
    const r = extractImages(`"price $& up.png" and 'price $& up.png'`, dir, rules);
    expect(r.text).toBe('[image: price $& up.png] and [image: price $& up.png]');
  });
});

describe('a mention of a name that ends in a parenthesis', () => {
  const dir = realTempDir('dragged');
  writeFileSync(join(dir, 'Notes (old)'), 'old notes');
  mkdirSync(join(dir, 'Invoices (2024)'));
  writeFileSync(join(dir, 'Makefile'), 'all:');

  it.each([
    ['@Notes\\ (old)', 'Notes (old)'],
    ['@Notes\\ \\(old\\)', 'Notes (old)'],
    ['compare @Notes\\ (old), please', 'Notes (old)'],
    ['(the old ones: @Notes\\ (old)).', 'Notes (old)'],
    ['@Invoices\\ (2024)', 'Invoices (2024)'],
    ['(see @Makefile).', 'Makefile'],
  ])('%s attaches %s', (text, name) => {
    expect(expandMentions(text, dir, rules).files).toEqual([name]);
    expect(namedPaths(text)).toContain(name);
  });

  it('that is not there is noted, since an escaped name is a path and not a person', () => {
    expect(expandMentions('@Notes\\ (new)', dir, rules).blocks).toEqual([
      '<skipped path="Notes (new)">not found in the project</skipped>',
    ]);
    expect(expandMentions('thanks @alice)', dir, rules).blocks).toEqual([]);
  });

  it('is read in linear time, however many parentheses follow it', () => {
    const started = performance.now();
    expandMentions(`@${')'.repeat(400_000)}`, dir, rules);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('a picture named by its path, of a type models do not read', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.runIf(onMac)('is converted on a Mac: a BMP goes as a PNG', () => {
    const dir = realTempDir('dragged');
    writeFileSync(join(dir, 'x.bmp'), BMP);
    for (const r of [extractImages('look at x.bmp', dir, rules), readImageMentions('look at @x.bmp', dir, rules)]) {
      expect(r).toMatchObject({ text: 'look at [image: x.bmp]', names: ['x.bmp'], skipped: [] });
      expect(Buffer.from(r.images[0], 'base64').subarray(0, 8)).toEqual(PNG);
    }
  });

  it.runIf(onMac)('is turned upright, as the camera says it was held', () => {
    // A 2 × 1 px TIFF whose orientation tag (274) is 6: turn it a quarter to the right.
    const tags = [
      [256, 2],
      [257, 1],
      [258, 8],
      [259, 1],
      [262, 1],
      [273, 8],
      [274, 6],
      [277, 1],
      [278, 1],
      [279, 2],
    ];
    const directory = tags.map(([tag, value]) => Buffer.from(Uint16Array.of(tag, 3, 1, 0, value, 0).buffer));
    const tiff = Buffer.concat([
      Buffer.from([0x49, 0x49, 42, 0, 10, 0, 0, 0, 0, 255, tags.length, 0]),
      ...directory,
      Buffer.alloc(4),
    ]);
    const jpeg = convertPicture(tiff);
    // The frame header holds the height, then the width.
    const frame = jpeg?.indexOf(Buffer.from([0xff, 0xc0])) ?? -1;
    expect([jpeg?.readUInt16BE(frame + 5), jpeg?.readUInt16BE(frame + 7)]).toEqual([2, 1]);
  });

  it('is left out with a note where it cannot be converted, and the path stays in the message', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    const dir = realTempDir('dragged');
    writeFileSync(join(dir, 'IMG_1.heic'), Buffer.from('\0\0\0\x18ftypheic'));
    const note = {
      path: 'IMG_1.heic',
      why: "models read PNG, JPEG, GIF and WebP images, and quail couldn't convert this one",
    };
    const dragged = extractImages('look at IMG_1.heic', dir, rules);
    expect(dragged).toEqual({ text: 'look at IMG_1.heic', images: [], names: [], skipped: [note] });
    const mentioned = readImageMentions('look at @IMG_1.heic', dir, rules);
    expect(mentioned).toEqual({ text: 'look at @IMG_1.heic', images: [], names: [], skipped: [note] });
  });

  it('is told by its bytes: a JPEG called .png goes as it is', () => {
    const dir = realTempDir('dragged');
    const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
    writeFileSync(join(dir, 'photo.png'), jpeg);
    expect(extractImages('photo.png', dir, rules).images).toEqual([jpeg.toString('base64')]);
  });
});
