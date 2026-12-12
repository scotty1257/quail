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

/** Every rule as its selectors and declarations, innermost blocks only, in file order. */
function parseRules(css: string): { selectors: string[]; body: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel
      .replace(/^[\s\S]*\{/, '')
      .split(',')
      .map((x) => x.trim()),
    body,
  }));
}

/** The text of each @media block whose query matches. */
function mediaBlocks(query: RegExp): string[] {
  return [...CSS.matchAll(/@media([^{]*)\{([\s\S]*?)\n\}/g)].filter(([, q]) => query.test(q)).map(([, , b]) => b);
}

/**
 * The value a plain button with these classes and states gets for a property from the control layer: highest
 * specificity wins, then the later rule. Only `button.class:state` selectors, which is all the layer uses.
 */
function buttonValue(classes: string[], states: string[], property: string): string | undefined {
  const layer = CSS.match(/@layer base \{([\s\S]*?)\n\}/)?.[1] ?? '';
  let best: { weight: number; value: string } | undefined;
  for (const rule of parseRules(layer)) {
    const value = rule.body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`))?.[1].trim();
    if (!value) continue;
    for (const selector of rule.selectors) {
      const m = selector.match(/^button((?:\.[\w-]+)*)((?::[\w-]+)*)$/);
      if (!m) continue;
      const need = { cls: m[1].split('.').filter(Boolean), pseudo: m[2].split(':').filter(Boolean) };
      if (!need.cls.every((c) => classes.includes(c)) || !need.pseudo.every((p) => states.includes(p))) continue;
      const weight = need.cls.length + need.pseudo.length;
      if (!best || weight >= best.weight) best = { weight, value };
    }
  }
  return best?.value;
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
  // A token that isn't a plain #rrggbb would give NaN, and NaN < floor is false: check the shape first.
  for (const name of [...fgs, ...bgs]) expect(t[name], `--${name}`).toMatch(/^#[0-9a-f]{6}$/i);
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
    expect(tokens()['text-md']).toBe('1rem');
    expect(rules).toMatch(/body \{[^}]*font-size: var\(--text-md\);/);
    for (const block of mediaBlocks(/./)) {
      for (const rule of parseRules(block)) {
        const page = rule.selectors.some((x) => ['html', ':root', 'body'].includes(x));
        if (page) expect(rule.body, rule.selectors.join(', ')).not.toMatch(/font-size|--text-/);
      }
    }
  });

  it('has exactly three radii', () => {
    expect(Object.keys(tokens()).filter((k) => k.startsWith('radius-'))).toEqual([
      'radius-control',
      'radius-container',
      'radius-pill',
    ]);
  });

  it('stops every animation and transition under reduced motion', () => {
    const reduced = mediaBlocks(/prefers-reduced-motion: reduce/).join('\n');
    expect(reduced).toMatch(/--duration-fast:\s*0ms/);
    const stopped = new Set(
      parseRules(reduced)
        .filter((r) => /animation:\s*none/.test(r.body))
        .flatMap((r) => r.selectors),
    );
    const animated = parseRules(CSS)
      .filter((r) => /\banimation:\s*(?!none)/.test(r.body))
      .flatMap((r) => r.selectors);
    expect(animated.length).toBeGreaterThan(0);
    expect(animated.filter((x) => !stopped.has(x))).toEqual([]);
    expect(rules).not.toMatch(/transition:\s*all/);
  });

  it('never fades a control on hover or press, and draws no gradient text', () => {
    const fading = parseRules(rules).filter(
      (r) => r.selectors.some((x) => /:(hover|active)/.test(x)) && /\bopacity:/.test(r.body),
    );
    expect(fading.map((r) => r.selectors.join(', '))).toEqual([]);
    expect(CSS).not.toMatch(/background-clip:\s*text/);
  });

  it('rings the composer for its textarea only, not again around Send or Stop', () => {
    expect(CSS).not.toMatch(/\.composer:focus-within/);
    const ring = parseRules(rules).find((r) => r.selectors.includes('.composer:has(textarea:focus)'));
    expect(ring?.body).toMatch(/outline: var\(--ring\) solid var\(--accent\)/);
  });

  it('shows a quiet destructive button in danger text, borderless until hovered', () => {
    const quietDanger = ['quiet', 'danger'];
    expect(buttonValue(quietDanger, ['enabled'], 'color')).toBe('var(--danger)');
    expect(buttonValue(quietDanger, ['enabled'], 'border-color')).toBe('transparent');
    for (const states of [
      ['enabled', 'hover'],
      ['enabled', 'hover', 'active'],
    ]) {
      expect(buttonValue(quietDanger, states, 'color'), states.join(':')).toBe('var(--danger-text)');
      expect(buttonValue(quietDanger, states, 'background'), states.join(':')).toBe('var(--danger-surface)');
    }
    expect(buttonValue(quietDanger, ['disabled'], 'color')).toBe('var(--disabled-text)');
    expect(buttonValue(['quiet'], ['enabled'], 'color')).toBe('var(--text-muted)');
  });

  it('has a description and a theme colour that matches the background', () => {
    expect(HTML).toMatch(/<meta name="description" content="[^"]+"/);
    expect(HTML).toContain(`<meta name="theme-color" content="${tokens().bg}"`);
  });
});
