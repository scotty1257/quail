import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { drawMacIcon, ICON_SOURCE } from '../scripts/mac-icon.mjs';
import { FJORD } from '../src/art/palette';
import {
  LOGO,
  LOGO_BASELINE,
  LOGO_HEIGHT,
  LOGO_WIDTH,
  LOGO_WORD,
  logoIconSvg,
  logoPaths,
  WORDMARK_Q_SCALE,
  WORDMARK_WIDTH,
  wordmarkWidth,
} from '../web/src/logo';
import { Logo } from '../web/src/views/Logo';

const ROOT = join(__dirname, '..');
const ICON_PATH = join(ROOT, 'web', 'icon.svg');
const ASTRYX = readFileSync(join(ROOT, 'web', 'src', 'astryx.css'), 'utf8');

/** A token's dark value, from its light-dark() pair in astryx.css. */
const darkValue = (token: string) => ASTRYX.match(new RegExp(`--${token}:\\s*light-dark\\(#\\w+,\\s*(#\\w+)\\)`))?.[1];

/** The favicon's tile and ink: the dark page's background and text, in the browser's palette. */
const ICON_TILE = FJORD.dark.page;
const ICON_INK = FJORD.dark.ink;

/** `npm run icon` sets UPDATE_ICON=1 to rewrite web/icon.svg from logo.ts before the comparison. */
if (process.env.UPDATE_ICON === '1') writeFileSync(ICON_PATH, logoIconSvg(ICON_INK, ICON_TILE));

describe('the logo', () => {
  it('is drawn in the colour of the text around it and hidden from screen readers, every part in its frame', () => {
    const html = renderToStaticMarkup(createElement(Logo, { size: 'md' }));
    expect(html).toMatch(
      new RegExp(
        `^<svg class="logo logo-md" viewBox="0 0 ${LOGO_WIDTH} ${LOGO_HEIGHT}" fill="currentColor" ` +
          'aria-hidden="true" focusable="false">',
      ),
    );
    expect([...html.matchAll(/ d="([^"]+)"/g)].map((m) => m[1])).toEqual(logoPaths());
    // No part brings a colour of its own, so the theme's text colour draws all of it.
    expect(html).not.toMatch(/<path[^>]*fill=/);
  });

  it('marks the topknot, and nods it only while working', () => {
    const still = renderToStaticMarkup(createElement(Logo, { size: 'sm' }));
    expect(still).toContain(`<path class="logo-plume" d="${LOGO.plume}">`);
    expect(still).toContain('class="logo logo-sm"');
    expect(renderToStaticMarkup(createElement(Logo, { size: 'sm', working: true }))).toContain(
      'class="logo logo-sm logo-working"',
    );
  });

  it('spells the name with the rest of the word beside the letter, every point in the wider frame', () => {
    const html = renderToStaticMarkup(createElement(Logo, { size: 'md', word: true }));
    expect(html).toMatch(
      new RegExp(
        `^<svg class="logo logo-md logo-word" viewBox="0 0 ${wordmarkWidth()} ${LOGO_HEIGHT}" fill="currentColor"`,
      ),
    );
    expect([...html.matchAll(/ d="([^"]+)"/g)].map((m) => m[1])).toEqual([...logoPaths(), LOGO_WORD]);
    expect(html).not.toMatch(/<path[^>]*fill=/);
    // The word is outlines in the commands the logo's other parts use, so it needs no font to draw.
    expect(LOGO_WORD).toMatch(/^M[\d .MLQCZ-]+$/);
    const xs = [...LOGO_WORD.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[1]));
    const ys = [...LOGO_WORD.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[2]));
    // It starts right of the letter's bowl and its last letter ends at the frame's edge.
    expect(Math.min(...xs)).toBeGreaterThan(LOGO_WIDTH * 0.9);
    expect(WORDMARK_WIDTH - Math.max(...xs)).toBeLessThan(1);
    expect(Math.max(...xs)).toBeLessThanOrEqual(WORDMARK_WIDTH);
    // It has no descenders, so it ends above the letter's tail.
    expect(Math.min(...ys)).toBeGreaterThan(0);
    expect(Math.max(...ys)).toBeLessThan(LOGO_BASELINE);
  });

  it("shrinks the Q in the word form, standing on the word's baseline, and closes the gap it leaves", () => {
    expect(WORDMARK_Q_SCALE).toBeGreaterThan(0.5);
    expect(WORDMARK_Q_SCALE).toBeLessThan(1);
    const word = renderToStaticMarkup(createElement(Logo, { size: 'md', word: true }));
    // Scaled about the letter's left edge on its baseline, so the baseline the word stands on does not move.
    const letter = word.match(/<g transform="translate\(0 ([\d.]+)\) scale\(([\d.]+)\)">/);
    expect(Number(letter?.[2])).toBeCloseTo(WORDMARK_Q_SCALE, 6);
    expect(Number(letter?.[1])).toBeCloseTo(LOGO_BASELINE * (1 - WORDMARK_Q_SCALE), 2);
    // The word moves left by what the Q gave up, and the frame is that much narrower.
    const shift = LOGO_WIDTH * (1 - WORDMARK_Q_SCALE);
    expect(Number(word.match(/<g transform="translate\(-([\d.]+) 0\)">/)?.[1])).toBeCloseTo(shift, 2);
    expect(wordmarkWidth()).toBeCloseTo(WORDMARK_WIDTH - shift, 6);
    expect(word).toContain(`viewBox="0 0 ${wordmarkWidth()} ${LOGO_HEIGHT}"`);
    // The letter alone is not scaled.
    expect(renderToStaticMarkup(createElement(Logo, { size: 'sm' }))).not.toContain('transform=');
  });

  it('draws the letter alone without the word', () => {
    const html = renderToStaticMarkup(createElement(Logo, { size: 'sm' }));
    expect(html).not.toContain('logo-word');
    expect(html).not.toContain(LOGO_WORD);
  });

  it("puts the letter's baseline 40px down a 48px logo (the ratio the heading's margins are worked from)", () => {
    expect((48 * LOGO_BASELINE) / LOGO_HEIGHT).toBeCloseTo(40, 1);
    // The letter's tail hangs below the baseline; the topknot and the letter's top are above it.
    expect(LOGO_BASELINE).toBeLessThan(LOGO_HEIGHT);
  });
});

describe('the favicon', () => {
  it("is the logo in the dark page's text colour on its background, as the manifest's colours are", () => {
    expect(readFileSync(ICON_PATH, 'utf8')).toBe(logoIconSvg(ICON_INK, ICON_TILE));
    expect(darkValue('color-background-body')).toBe(ICON_TILE);
    expect(darkValue('color-text-primary')).toBe(ICON_INK);
    const manifest = JSON.parse(readFileSync(join(ROOT, 'web', 'manifest.webmanifest'), 'utf8'));
    expect(manifest.theme_color).toBe(ICON_TILE);
    expect(manifest.background_color).toBe(ICON_TILE);
    expect(manifest.icons).toEqual([{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }]);
  });

  it('carries the logo in absolute M, L, Q, C and Z alone, the commands the Mac icon script reads', () => {
    const paths = [...readFileSync(join(ROOT, ICON_SOURCE), 'utf8').matchAll(/<path[^>]*\sd="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(paths).toEqual(logoPaths());
    for (const d of paths) expect(d).toMatch(/^M[\d .MLQCZ-]+$/);
  });
});

describe('the Mac app icon', () => {
  // swift and iconutil come with macOS; the Linux CI runner has neither.
  it.runIf(process.platform === 'darwin')(
    'is drawn from the favicon into an .icns',
    () => {
      const out = join(mkdtempSync(join(tmpdir(), 'quail-icon-')), 'Quail.icns');
      drawMacIcon(ROOT, out);
      expect(readFileSync(out).subarray(0, 4).toString('latin1')).toBe('icns');
    },
    60_000,
  );
});
