import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const CSS = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');

/** The first :root block, which holds every token. */
const rootBlock = CSS.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
/** Everything after it: the rules that may use only tokens. */
const rules = CSS.slice(CSS.indexOf(rootBlock) + rootBlock.length);

/** The tokens, with var() references followed to their values. */
function tokens(): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [, name, value] of rootBlock.matchAll(/--([\w-]+):\s*([^;]+);/g)) raw[name] = value.trim();
  const resolve = (value: string): string => value.replace(/var\(--([\w-]+)\)/g, (_, n) => resolve(raw[n] ?? ''));
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, resolve(v)]));
}

/** WCAG contrast between two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** Fails with every pair below the floor, so one run names them all. */
function expectContrast(fgs: string[], bgs: string[], floor: number): void {
  const t = tokens();
  const low = fgs.flatMap((fg) =>
    bgs.map((bg) => ({ pair: `${fg} on ${bg}`, ratio: contrast(t[fg], t[bg]) })).filter((p) => p.ratio < floor),
  );
  expect(low).toEqual([]);
}

const SURFACES = ['bg', 'surface-sunken', 'surface', 'surface-hover'];

describe('the browser stylesheet', () => {
  it('uses only tokens outside :root: no raw colours, sizes or durations', () => {
    // Reduced motion may redefine tokens in its own :root; that is still the token layer.
    const outside = rules.replace(/:root\s*\{[^}]*\}/g, '').replace(/@media[^{]*\{/g, '');
    expect(outside.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
    expect(outside.match(/\b\d*\.?\d+(px|rem|em|ms|s|vh|vw|ch)\b/g) ?? []).toEqual([]);
  });

  it('keeps every text colour at 4.5:1 on every surface it sits on', () => {
    expectContrast(['text', 'text-muted', 'text-faint', 'accent', 'ok', 'warn', 'danger', 'info'], SURFACES, 4.5);
    expectContrast(['on-accent'], ['accent', 'accent-hover', 'accent-active'], 4.5);
    expectContrast(['danger-text', 'danger'], ['danger-surface'], 4.5);
    expectContrast(['text'], ['surface-active'], 4.5);
  });

  it('draws control borders and the focus ring at 3:1 against the surfaces behind them', () => {
    expectContrast(['border', 'border-hover', 'accent'], ['bg', 'surface-sunken', 'surface'], 3);
    expectContrast(['disabled-text'], ['disabled-surface', 'bg', 'surface'], 3);
  });

  it('has one type scale: at most six sizes, none under 12px, and three weights', () => {
    const t = tokens();
    const sizes = Object.keys(t).filter((k) => /^text-(xs|sm|md|lg|xl|2xl|3xl)$/.test(k));
    expect(sizes.length).toBeLessThanOrEqual(6);
    for (const k of sizes) expect(Number.parseFloat(t[k]), k).toBeGreaterThanOrEqual(0.75);
    const weights = new Set(Object.keys(t).filter((k) => k.startsWith('weight-')));
    expect(weights.size).toBeLessThanOrEqual(3);
    for (const [, value] of rules.matchAll(/font-size:\s*([^;]+);/g)) expect(value).toMatch(/^var\(--text-/);
    for (const [, value] of rules.matchAll(/font-weight:\s*([^;]+);/g)) expect(value).toMatch(/^var\(--weight-/);
  });

  it('keeps body text at 16px on every viewport', () => {
    for (const [, block] of CSS.matchAll(/@media[^{]*\{([\s\S]*?)\n\}/g)) expect(block).not.toMatch(/\bbody\s*\{/);
  });

  it('has exactly three radii', () => {
    expect(Object.keys(tokens()).filter((k) => k.startsWith('radius-'))).toEqual([
      'radius-control',
      'radius-container',
      'radius-pill',
    ]);
  });

  it('stops every animation and transition under reduced motion', () => {
    const reduced = CSS.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(reduced).toMatch(/--duration-fast:\s*0ms/);
    for (const [, name] of CSS.matchAll(/^([^\n{]+)\{[^}]*\banimation:/gm)) {
      expect(reduced, `${name.trim()} keeps animating`).toContain(name.trim().split(',').pop()?.trim());
    }
    expect(rules).not.toMatch(/transition:\s*all/);
  });

  it('has a description and a theme colour that matches the background', () => {
    expect(HTML).toMatch(/<meta name="description" content="[^"]+"/);
    expect(HTML).toContain(`<meta name="theme-color" content="${tokens().bg}"`);
  });
});
