import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bands } from '../src/art/colour';
import { DARK_PALETTE, LIGHT_PALETTE, twilightStops } from '../src/art/palette';
import { THEME_COLOR } from '../web/src/theme';

const ROOT = join(__dirname, '..');
const CSS = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');

/** The first :root block, which holds every token. */
const rootBlock = CSS.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
/** The light theme's block: it redefines the colour tokens and nothing else. */
const lightBlock = CSS.match(/:root\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] ?? '';
/** Everything after the first :root block: the rules that may use only tokens. */
const rules = CSS.slice(CSS.indexOf(rootBlock) + rootBlock.length);

type Theme = 'dark' | 'light';

/** The raw `--name: value` declarations of a block. */
function declarations(block: string): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(/--([\w-]+):\s*([^;]+);/g)) raw[name] = value.trim();
  return raw;
}

/** The tokens of a theme (the light block laid over the dark one), with var() references followed to their values. */
function tokens(theme: Theme = 'dark'): Record<string, string> {
  const raw = { ...declarations(rootBlock), ...(theme === 'light' ? declarations(lightBlock) : {}) };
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
function expectContrast(theme: Theme, fgs: string[], bgs: string[], floor: number): void {
  const t = tokens(theme);
  // A token that isn't a plain #rrggbb would give NaN, and NaN < floor is false: check the shape first.
  for (const name of [...fgs, ...bgs]) expect(t[name], `--${name}`).toMatch(/^#[0-9a-f]{6}$/i);
  const low = fgs.flatMap((fg) =>
    bgs.map((bg) => ({ pair: `${fg} on ${bg}`, ratio: contrast(t[fg], t[bg]) })).filter((p) => p.ratio < floor),
  );
  expect(low).toEqual([]);
}

const SURFACES = ['bg', 'surface-sunken', 'surface', 'surface-hover'];
const THEMES: Theme[] = ['dark', 'light'];
const PALETTES = { dark: DARK_PALETTE, light: LIGHT_PALETTE };

/** `fg` at `alpha` percent over an opaque `bg`, as #rrggbb. */
function composite(fg: string, alpha: number, bg: string): string {
  const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  const out = [1, 3, 5].map((i) => Math.round((channel(fg, i) * alpha) / 100 + (channel(bg, i) * (100 - alpha)) / 100));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

describe('the browser stylesheet', () => {
  it('uses only tokens outside :root: no raw colours, sizes or durations', () => {
    // Reduced motion may redefine tokens in its own :root, and the light theme has a block: both are token layers.
    const outside = rules.replace(/:root[^{]*\{[^}]*\}/g, '').replace(/@(media|supports)[^{]*\{/g, '');
    expect(outside.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
    expect(outside.match(/\b\d*\.?\d+(px|rem|em|ms|s|vh|vw|ch)\b/g) ?? []).toEqual([]);
  });

  describe.each(THEMES)('the %s theme', (theme) => {
    it('keeps every text colour at 4.5:1 on every surface it sits on', () => {
      expectContrast(
        theme,
        ['text', 'text-muted', 'text-faint', 'accent', 'ok', 'warn', 'danger', 'info'],
        SURFACES,
        4.5,
      );
      expectContrast(theme, ['on-accent'], ['accent', 'accent-hover', 'accent-active'], 4.5);
      expectContrast(theme, ['danger-text', 'danger'], ['danger-surface'], 4.5);
      expectContrast(theme, ['text'], ['surface-active'], 4.5);
    });

    it('reads text and muted text at 4.5:1 on all three header card colours', () => {
      expectContrast(theme, ['text', 'text-muted'], ['card-1', 'card-2', 'card-3'], 4.5);
    });

    it('draws control borders and the focus ring at 3:1 against the surfaces behind them', () => {
      expectContrast(theme, ['border', 'border-hover', 'accent'], ['bg', 'surface-sunken', 'surface'], 3);
      expectContrast(theme, ['disabled-text'], ['disabled-surface', 'bg', 'surface'], 3);
    });

    it('reads code at 4.5:1 and run state at 3:1', () => {
      expectContrast(theme, ['syn-keyword', 'syn-string', 'syn-number', 'syn-comment'], ['surface-sunken'], 4.5);
      expectContrast(theme, ['status-running', 'status-done', 'status-error'], ['bg', 'surface-sunken', 'surface'], 3);
    });

    it('keeps text at 4.5:1 on frosted glass over the page, a panel and an accent fill', () => {
      const t = tokens(theme);
      const alpha = Number.parseFloat(t['glass-alpha']);
      const low = ['bg', 'surface', 'accent'].flatMap((under) => {
        const glass = composite(t['glass-tint'], alpha, t[under]);
        return ['text', 'text-muted']
          .map((fg) => ({ pair: `${fg} on glass over ${under}`, ratio: contrast(t[fg], glass) }))
          .filter((p) => p.ratio < 4.5);
      });
      expect(low).toEqual([]);
    });

    it('takes its brand colours from src/art', () => {
      const t = tokens(theme);
      const palette = PALETTES[theme];
      const twilight = bands(twilightStops(palette), 10);
      for (let i = 0; i < 10; i++) expect(t[`tw-${i}`], `--tw-${i}`).toBe(twilight[i]);
      expect([t['card-1'], t['card-2'], t['card-3']]).toEqual([palette.card1, palette.card2, palette.card3]);
      expect(t.surface).toBe(palette.panel);
      expect(t['surface-sunken']).toBe(palette.panel2);
    });
  });

  it('keeps the dark accent the palette accent', () => {
    expect(tokens('dark').accent).toBe(DARK_PALETTE.accent);
  });

  it('has a light theme that redefines every colour token and invents none', () => {
    const dark = declarations(rootBlock);
    const light = declarations(lightBlock);
    const colours = Object.keys(dark).filter((k) => /#[0-9a-f]{6}\b/i.test(dark[k]));
    expect(colours.filter((k) => !(k in light))).toEqual([]);
    expect(Object.keys(light).filter((k) => !(k in dark))).toEqual([]);
    expect(lightBlock).toMatch(/color-scheme:\s*light/);
  });

  it('draws the twilight as exactly ten hard-edged bands, never a smooth blend', () => {
    for (const theme of THEMES) {
      const t = tokens(theme);
      const stops = [...t.twilight.matchAll(/(#[0-9a-f]{6})\s+(\d+)%\s+(\d+)%/gi)].map((m) => m.slice(1));
      expect(stops, theme).toEqual(
        Array.from({ length: 10 }, (_, i) => [t[`tw-${i}`], `${i * 10}`, `${(i + 1) * 10}`]),
      );
      expect(t.twilight.match(/#[0-9a-f]{6}/gi), theme).toHaveLength(10);
    }
  });

  it('steps the header card in five hard bands, never a smooth blend', () => {
    const bands = declarations(rootBlock)['card-bands'];
    const stops = [...bands.matchAll(/\)\s+(\d+)%?\s+(\d+)%/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(stops).toEqual([0, 20, 40, 60, 80].map((from) => [from, from + 20]));
  });

  it('colours each band and shimmer step from its token', () => {
    for (let i = 0; i < 10; i++) {
      const rule = parseRules(rules).find((r) => r.selectors.includes(`.tw-${i}`));
      expect(rule?.body, `.tw-${i}`).toMatch(new RegExp(`color:\\s*var\\(--tw-${i}\\)`));
    }
    for (let i = 0; i < 3; i++) {
      const rule = parseRules(rules).find((r) => r.selectors.includes(`.shim-${i}`));
      expect(rule?.body, `.shim-${i}`).toMatch(
        /color:\s*(var\(--shimmer-bright\)|color-mix\([^;]*var\(--shimmer-bright\))/,
      );
    }
  });

  it('gives .glass an opaque fallback without backdrop blur and under reduced transparency', () => {
    expect(CSS).toMatch(
      /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\)/,
    );
    expect(CSS).toMatch(/@media \(prefers-reduced-transparency: reduce\)/);
    const supports = CSS.match(/@supports not[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const reduced = mediaBlocks(/prefers-reduced-transparency: reduce/).join('\n');
    for (const block of [supports, reduced]) {
      const glass = parseRules(block).find((r) => r.selectors.includes('.glass'));
      expect(glass?.body).toMatch(/background-color:\s*var\(--surface\)/);
      expect(glass?.body).toMatch(/background-image:\s*none/);
    }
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
      'radius-pixel',
      'radius-control',
      'radius-container',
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

  it('keeps the primary button on a hard pixel shadow with no blur, and the plain button a ghost', () => {
    expect(buttonValue(['primary'], ['enabled', 'hover'], 'box-shadow')).toBe(
      'var(--pixel-shadow) var(--pixel-shadow) 0 var(--pixel-shadow-color)',
    );
    expect(buttonValue([], [], 'background')).toBe('transparent');
  });

  it('makes the command palette opaque inside the dock, where glass cannot blur the page', () => {
    const palette = parseRules(rules).find((r) => r.selectors.includes('.dock-panel .menu'));
    expect(palette?.body).toMatch(/background-color:\s*var\(--glass-tint\)/);
    expect(palette?.body).toMatch(/(?<!-webkit-)backdrop-filter:\s*none/);
  });

  it('keeps the composer placeholder on one line, clipped', () => {
    const placeholder = parseRules(rules).find((r) => r.selectors.includes('.composer textarea:placeholder-shown'));
    expect(placeholder?.body).toMatch(/white-space:\s*nowrap/);
    expect(placeholder?.body).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('hangs a wrapped plan step under its own text, not its checkbox', () => {
    const step = parseRules(rules).find((r) => r.selectors.includes('.step'));
    expect(step?.body).toMatch(/padding-left:/);
    const box = parseRules(rules).find((r) => r.selectors.includes('.step::before'));
    expect(box?.body).toMatch(/position:\s*absolute/);
  });

  it('centres the sign-in page in the window and lets it scroll when short', () => {
    const home = parseRules(rules).find((r) => r.selectors.includes('.home'));
    expect(home?.body).toMatch(/height:\s*var\(--viewport-height\)/);
    expect(home?.body).toMatch(/overflow-y:\s*auto/);
    expect(home?.body).not.toMatch(/flex:/);
  });

  it('stands the bird on the ground line: the card pads its bottom by exactly the strip height', () => {
    const strip = parseRules(rules).find((r) => r.selectors.includes('.brand-card > .step-gradient'));
    const height = strip?.body.match(/height:\s*([^;]+);/)?.[1].trim();
    const card = parseRules(rules).find((r) => r.selectors.includes('.brand-card'));
    const padding = card?.body.match(/padding:\s*([^;]+);/)?.[1].trim();
    expect(height).toBe('calc(var(--px) * var(--scale))');
    expect(padding?.endsWith(` ${height}`)).toBe(true);
  });

  it('ends the card ground line at peach by hiding the wrap band', () => {
    const last = parseRules(rules).find((r) => r.selectors.includes('.brand-card > .step-gradient > :last-child'));
    expect(last?.body).toMatch(/display:\s*none/);
  });

  it('has a description and a theme colour that matches the background', () => {
    expect(HTML).toMatch(/<meta name="description" content="[^"]+"/);
    expect(HTML).toContain(`<meta name="theme-color" content="${tokens().bg}"`);
    for (const theme of THEMES) expect(THEME_COLOR[theme], theme).toBe(tokens(theme).bg);
  });
});
