#!/usr/bin/env node
// Draws the iPhone app's pictures from the quail sprite (src/art/sprite.ts) into ios/Quail/Assets.xcassets: the app
// icon and the quail on the app's own screens. Run `node scripts/ios-icon.mjs` after changing the sprite; the PNGs
// are committed, so building the app needs only Xcode. test/ios-icon.test.ts fails when they fall behind.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { FJORD } from '../src/art/palette.ts';
import { FEATHERS_DARK, FEATHERS_LIGHT, SPRITE, SPRITE_W } from '../src/art/sprite.ts';

/** The one size Xcode asks for; it scales the rest. */
const ICON_SIZE = 1024;

/** Pixels per sprite pixel: the quail fills about 70% of the icon, clear of the corners iOS rounds off. */
const ICON_CELL = 36;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The pictures to write, as `{ file, png }` with `file` inside the asset catalog. The quail for the screens is one
 * PNG pixel per sprite pixel (SwiftUI enlarges it without smoothing), once for each appearance.
 */
export function iosPictures() {
  return [
    { file: 'AppIcon.appiconset/icon-1024.png', png: appIcon() },
    { file: 'Quail.imageset/quail-light.png', png: spritePicture(FEATHERS_LIGHT) },
    { file: 'Quail.imageset/quail-dark.png', png: spritePicture(FEATHERS_DARK) },
  ];
}

/** The quail in the middle of an opaque square of the dark page's ground. Apple refuses an icon with alpha. */
function appIcon() {
  const left = Math.floor((ICON_SIZE - SPRITE_W * ICON_CELL) / 2);
  const top = Math.floor((ICON_SIZE - SPRITE.length * ICON_CELL) / 2);
  const ground = rgb(FJORD.dark.page);
  return encodePng(ICON_SIZE, ICON_SIZE, 3, (x, y) => {
    const feather = SPRITE[Math.floor((y - top) / ICON_CELL)]?.[Math.floor((x - left) / ICON_CELL)] ?? '.';
    return feather === '.' ? ground : rgb(FEATHERS_DARK[feather]);
  });
}

/** The sprite alone on a clear background, in one theme's feathers. */
function spritePicture(feathers) {
  return encodePng(SPRITE_W, SPRITE.length, 4, (x, y) => {
    const feather = SPRITE[y][x];
    return feather === '.' ? [0, 0, 0, 0] : [...rgb(feathers[feather]), 255];
  });
}

const rgb = (hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

/** An 8-bit PNG of `channels` samples a pixel (3 for RGB, 4 with alpha), each pixel from `pixel(x, y)`. */
function encodePng(width, height, channels, pixel) {
  const stride = 1 + width * channels;
  // Each row starts with its filter type, left at 0: none.
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(pixel(x, y), y * stride + 1 + x * channels);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 4 ? 6 : 2], 8); // bit depth, colour type
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A PNG chunk: its length, its type and data, and the checksum of those two. */
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const catalog = join(fileURLToPath(import.meta.url), '..', '..', 'ios', 'Quail', 'Assets.xcassets');
  for (const { file, png } of iosPictures()) writeFileSync(join(catalog, file), png);
}
