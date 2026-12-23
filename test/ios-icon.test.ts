import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { iosPictures } from '../scripts/ios-icon.mjs';
import { FJORD } from '../src/art/palette';

const CATALOG = join(__dirname, '..', 'ios', 'Quail', 'Assets.xcassets');

/** The header fields and raw rows of a PNG that scripts/ios-icon.mjs wrote: one IHDR, one IDAT, one IEND. */
function readPng(png: Buffer) {
  const data = png.subarray(41, 41 + png.readUInt32BE(33));
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    colourType: png[25],
    rows: inflateSync(data),
  };
}

/** A colour set's `#rrggbb` for light and dark, in the catalog's order. */
function colours(name: string): string[] {
  const { colors } = JSON.parse(readFileSync(join(CATALOG, `${name}.colorset`, 'Contents.json'), 'utf8'));
  return colors.map(({ color }: { color: { components: Record<string, string> } }) => {
    const { red, green, blue } = color.components;
    return `#${[red, green, blue].map((part) => part.replace('0x', '')).join('')}`.toLowerCase();
  });
}

describe("the iPhone app's pictures", () => {
  // Compared as pixels: another zlib may pack the same picture into different bytes.
  it('are the sprite as it is drawn today (run `node scripts/ios-icon.mjs`)', () => {
    for (const { file, png } of iosPictures() as { file: string; png: Buffer }[]) {
      const drawn = readPng(png);
      const committed = readPng(readFileSync(join(CATALOG, file)));
      expect({ ...committed, rows: committed.rows.equals(drawn.rows) }, file).toEqual({ ...drawn, rows: true });
    }
  });

  it('include a 1024 px icon with no alpha channel, which iOS would refuse', () => {
    const icon = readPng(readFileSync(join(CATALOG, 'AppIcon.appiconset', 'icon-1024.png')));
    expect(icon).toMatchObject({ width: 1024, height: 1024, colourType: 2 });
  });

  it("stand on the page's own ground and accent, so nothing flashes when the page loads", () => {
    expect(colours('Ground')).toEqual([FJORD.light.page, FJORD.dark.page]);
    expect(colours('AccentColor')).toEqual([FJORD.light.accent, FJORD.dark.accent]);
    expect(colours('OnAccent')).toEqual([FJORD.light.onAccent, FJORD.dark.onAccent]);
  });
});
