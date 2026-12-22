import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { COVEY, FJORD, RISK } from '../src/art/palette';
import { applyLightPalette, theme } from '../src/style';
import { ToolLine } from '../src/ui/components';
import { type BarState, statusGroups } from '../src/ui/statusbar';

/** WCAG relative luminance contrast between two #rrggbb colours. */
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

const dark = { ...theme };
afterEach(() => Object.assign(theme, dark));

/** Every background quail draws hint text on. */
const backgrounds = (mode: 'light' | 'dark' = 'dark') => [
  theme.card1,
  theme.panel,
  theme.panel2,
  theme.bar,
  COVEY[mode].page,
];

describe('hint text is readable', () => {
  it('faint and muted text reach 3:1 on every dark background', () => {
    for (const bg of backgrounds()) {
      expect(contrast(theme.faint, bg), `faint on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(theme.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('and on every light background', () => {
    applyLightPalette();
    for (const bg of [...backgrounds('light'), '#ffffff']) {
      expect(contrast(theme.faint, bg), `faint on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(theme.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('the status bar is readable', () => {
  const state: BarState = {
    model: 'ornith-1.5:35b',
    think: false,
    ctxPct: 0,
    tokens: 0,
    jobs: 0,
    untrusted: false,
    netAsks: false,
    branch: { name: 'main', worktree: false },
  };
  /** The colour the bar gives the segment that starts with `text`. */
  const colourOf = (text: string) =>
    statusGroups(state)
      .flat()
      .flatMap((g) => g.segs)
      .find((s) => s.text.startsWith(text))?.color ?? '';

  it.each(['dark', 'light'] as const)('sets the model and the branch at 4.5:1 on the %s bar and page', (mode) => {
    if (mode === 'light') applyLightPalette();
    for (const text of ['ornith', '⎇ main']) {
      for (const bg of [theme.bar, COVEY[mode].page]) {
        expect(contrast(colourOf(text), bg), `${text} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('the status bar’s mode name', () => {
  const modes = ['chat', 'code', 'work'] as const;
  /** The colour the bar gives the mode's name, with auto on so the filled badge sits beside it. */
  const nameColour = (mode: (typeof modes)[number]) => {
    const state: BarState = {
      mode,
      badge: 'auto',
      model: 'm',
      think: false,
      ctxPct: 0,
      tokens: 0,
      jobs: 0,
      untrusted: false,
      netAsks: false,
    };
    const group = statusGroups(state)[0].find((g) => g.key === 'mode');
    return group?.segs.find((s) => s.text === mode)?.color ?? '';
  };

  it.each(['dark', 'light'] as const)('has a colour per mode, each 4.5:1 on the %s bar', (palette) => {
    if (palette === 'light') applyLightPalette();
    expect(modes.map(nameColour)).toEqual([theme.accent, theme.accent2Text, theme.okText]);
    expect(new Set(modes.map(nameColour)).size).toBe(modes.length);
    for (const mode of modes) {
      expect(contrast(nameColour(mode), theme.bar), `${mode} on ${theme.bar}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Covey reads at WCAG contrast', () => {
  it.each(['light', 'dark'] as const)('reads Covey text at 4.5:1 in the %s theme', (mode) => {
    const c = COVEY[mode];
    for (const bg of [c.page, c.side, c.surface, c.code, c.sel]) {
      expect(contrast(c.ink, bg), `ink on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const bg of [c.page, c.surface]) {
      expect(contrast(c.accent, bg), `accent on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c.danger, bg), `danger on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onDanger, c.danger)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onOk, c.ok)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onWarning, RISK[mode].write)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onToast, c.toast)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.ink, c.you)).toBeGreaterThanOrEqual(4.5);
    // The spec bars muted text from the dark theme's bubble (4.2:1 there).
    if (mode === 'light') expect(contrast(c.muted, c.you)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['light', 'dark'] as const)(
    'reads each risk colour at 4.5:1 on page and surface, and 3:1 on sel (%s)',
    (mode) => {
      const c = COVEY[mode];
      for (const [risk, colour] of Object.entries(RISK[mode])) {
        for (const bg of [c.page, c.surface]) {
          expect(contrast(colour, bg), `${risk} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(colour, c.sel), `${risk} on sel`).toBeGreaterThanOrEqual(3);
      }
    },
  );
});

describe('Fjord, the browser’s palette, reads at WCAG contrast', () => {
  it.each(['light', 'dark'] as const)('reads text at 4.5:1 on every fill, the owner’s bubble included (%s)', (mode) => {
    const c = FJORD[mode];
    for (const bg of [c.page, c.side, c.surface, c.code, c.fill, c.sel, c.you]) {
      expect(contrast(c.ink, bg), `ink on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const bg of [c.page, c.surface, c.code, c.fill]) {
      expect(contrast(c.accent, bg), `accent on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c.danger, bg), `danger on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c.ok, bg), `ok on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onDanger, c.danger)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onOk, c.ok)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onWarning, RISK[mode].write)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onToast, c.toast)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['light', 'dark'] as const)(
    'reads Covey’s risk colours at 4.5:1 on its page and surface, and 3:1 on sel (%s)',
    (mode) => {
      const c = FJORD[mode];
      for (const [risk, colour] of Object.entries(RISK[mode])) {
        for (const bg of [c.page, c.surface]) {
          expect(contrast(colour, bg), `${risk} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(colour, c.sel), `${risk} on sel`).toBeGreaterThanOrEqual(3);
      }
    },
  );
});

describe('signals that are not colour alone', () => {
  it('a failed tool row is marked ✗, not only red', () => {
    const row = (isError: boolean) =>
      stripVTControlCharacters(
        renderToString(
          createElement(ToolLine, {
            name: 'run_command',
            label: 'npm test',
            risk: 'exec',
            result: { output: 'x', summary: 'exit 1', isError },
            ms: 5,
          }),
          { columns: 80 },
        ),
      );
    expect(row(true)).toMatch(/^✗ /);
    expect(row(false)).toMatch(/^● /);
  });
});
