import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLightPalette, theme } from '../src/style';
import { ToolLine } from '../src/ui/components';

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
const backgrounds = () => [theme.card1, theme.panel, theme.panel2, theme.bar];

describe('hint text is readable', () => {
  it('faint and muted text reach 3:1 on every dark background', () => {
    for (const bg of backgrounds()) {
      expect(contrast(theme.faint, bg), `faint on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(theme.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('and on every light background', () => {
    applyLightPalette();
    for (const bg of [...backgrounds(), '#ffffff']) {
      expect(contrast(theme.faint, bg), `faint on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(theme.muted, bg), `muted on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });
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
