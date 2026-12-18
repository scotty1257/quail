import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imageMime, MAX_TOOL_IMAGE_BYTES, saveToolImage } from '../src/tools/toolimages';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);

describe('imageMime', () => {
  it('recognises png, jpeg, webp and gif by their first bytes', () => {
    expect(imageMime(PNG)).toBe('image/png');
    expect(imageMime(JPEG)).toBe('image/jpeg');
    expect(imageMime(WEBP)).toBe('image/webp');
    expect(imageMime(GIF)).toBe('image/gif');
  });

  it('does not recognise text, a RIFF file that is not webp, or nothing', () => {
    expect(imageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(imageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WAVEfmt ')]))).toBe(
      undefined,
    );
    expect(imageMime(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('saveToolImage', () => {
  it('writes the picture under the folder as date-hex.ext and returns its absolute path', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    const shown = saveToolImage(cwd, PNG);
    expect(shown.mime).toBe('image/png');
    expect(shown.path.startsWith(join(cwd, '.quail', 'images'))).toBe(true);
    expect(shown.path).toMatch(/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.png$/);
    expect(existsSync(shown.path)).toBe(true);
    expect(readFileSync(shown.path).equals(PNG)).toBe(true);
  });

  it('refuses bytes that are not a supported image, saying so', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    expect(() => saveToolImage(cwd, Buffer.from('not a picture'))).toThrow(/png, jpeg, webp or gif/);
    expect(existsSync(join(cwd, '.quail'))).toBe(false);
  });

  it('refuses a picture over 20 MB', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_TOOL_IMAGE_BYTES + 1 - PNG.length)]);
    expect(big.length).toBe(MAX_TOOL_IMAGE_BYTES + 1);
    expect(() => saveToolImage(cwd, big)).toThrow(/20 MB/);
    expect(existsSync(join(cwd, '.quail'))).toBe(false);
  });

  it('refuses a symlinked images folder and writes nothing outside', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    const outside = mkdtempSync(join(tmpdir(), 'quail-out-'));
    mkdirSync(join(cwd, '.quail'));
    symlinkSync(outside, join(cwd, '.quail', 'images'));
    expect(() => saveToolImage(cwd, PNG)).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a symlinked .quail folder and writes nothing outside', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    const outside = mkdtempSync(join(tmpdir(), 'quail-out-'));
    symlinkSync(outside, join(cwd, '.quail'));
    expect(() => saveToolImage(cwd, PNG)).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
