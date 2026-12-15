import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of every top-level rule whose selector list holds `selector` exactly, joined. */
function declarations(selector: string): string {
  return [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, head]) => head.split(',').some((s) => s.trim().replace(/\s+/g, ' ') === selector))
    .map(([, , body]) => body.replace(/\s+/g, ' '))
    .join(' ');
}

const HIDDEN = ':root[data-title-bar="hidden"]';
const FOLDED = `${HIDDEN} .astryx-app-shell:has(.shell-heading > :only-child)`;

describe('the Quail app with its title bar hidden, beside the folded rail', () => {
  it("keeps the rail's logo, on the top row after the window buttons", () => {
    const logo = declarations(`${HIDDEN} .shell-heading:has(> :only-child)`);
    expect(logo).not.toContain('visibility');
    expect(logo).toContain('position: fixed;');
    expect(logo).toContain('inset-inline-start: var(--quail-window-buttons-clear);');
    // Only as wide as the logo: stretched, the link would cover the top row, which then wouldn't move the window.
    expect(logo).toContain('inline-size: max-content;');
  });

  it("starts the rail under the top row: its header in the main area's colour, its line below the header", () => {
    const header = declarations(`${HIDDEN} .astryx-side-nav:has(.shell-heading > :only-child) > :first-child`);
    expect(header).toContain('background-color: var(--color-background-surface);');
    // As tall as the wide sidebar's header, so the rows under it stay put when the sidebar folds.
    expect(header).toContain('min-block-size: calc(var(--quail-title-line) + var(--spacing-4));');
    expect(declarations(`${HIDDEN} .astryx-app-shell-sidenav:has(.shell-heading > :only-child)`)).toContain(
      'border-inline-end: none;',
    );
    expect(declarations(`${HIDDEN} .astryx-side-nav:has(.shell-heading > :only-child) > :not(:first-child)`)).toContain(
      'box-shadow: inset -1px 0 var(--color-border);',
    );
  });

  it("starts a conversation's title and a page on one line, after the logo", () => {
    const start = 'calc(var(--quail-rail-row-start) - var(--spacing-12) - var(--spacing-2) - var(--spacing-4))';
    expect(declarations(`${FOLDED} .chat-corner`)).toContain(`padding-inline-start: ${start};`);
    expect(declarations(`${FOLDED} .page-frame`)).toContain(`margin-inline-start: ${start};`);
  });
});
