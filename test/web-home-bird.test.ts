import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CHIRPS } from '../web/src/chirp';
import { SUGGESTIONS, Suggestions, suggestionIcon, WORK_SUGGESTIONS } from '../web/src/views/Brand';
import { type BirdState, birdNext, HomeBird, QUIET_BIRD } from '../web/src/views/HomeBird';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const CSS = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The last declaration of `property` in rules whose selector list names `selector` as written. */
const declared = (selector: string, property: string): string | undefined =>
  [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
    .flatMap((m) => [...m[2].matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].filter((d) => d[1] === property))
    .map((d) => d[2].trim())
    .at(-1);

describe("home's bird", () => {
  it('says a chirp when greeted, another one each time, and goes quiet when dismissed', () => {
    expect(QUIET_BIRD).toEqual({ hops: 0 });
    let state: BirdState = QUIET_BIRD;
    const said: string[] = [];
    for (let seed = 0; seed < 60; seed++) {
      const before = state;
      state = birdNext(state, { type: 'greet', seed: seed * 977 });
      expect(CHIRPS).toContain(state.text);
      expect(state.text).not.toBe(before.text);
      expect(state.last).toBe(CHIRPS.indexOf(state.text ?? ''));
      expect(state.last).not.toBe(before.last);
      expect(state.hops).toBe(before.hops + 1);
      said.push(state.text ?? '');
      // Every other time the pointer leaves in between: the next chirp still is not the one just said.
      if (seed % 2) {
        const quiet = birdNext(state, { type: 'dismiss' });
        expect(quiet).toEqual({ last: state.last, hops: state.hops });
        state = quiet;
      }
    }
    expect(new Set(said).size).toBeGreaterThan(6);
    // Dismissing a quiet bird changes nothing, so a stray blur or Escape does not re-render the page.
    expect(birdNext(QUIET_BIRD, { type: 'dismiss' })).toBe(QUIET_BIRD);
  });

  it('is a button with a name, holding the large quail, beside a polite live region that starts empty', () => {
    const out = html(createElement(HomeBird));
    expect(out).toMatch(/^<div class="home-bird">/);
    expect(out).toMatch(/<button type="button" class="home-bird-button" aria-label="Say hello to the quail">/);
    expect(out.match(/<button\b/g)).toHaveLength(1);
    expect(out).toMatch(/<button[^>]*>.*<svg class="pixel-art pixel-quail quail-lg".*<\/svg>.*<\/button>/);
    // The bubble is in the page before it has words, so a screen reader hears them when they arrive.
    expect(out).toMatch(/<p class="chirp" role="status"><\/p><\/div>$/);
    expect(out).not.toContain('chirp-shown');
    // The small sprite is not here: this is the bird drawn for this size.
    expect(out).not.toContain('pixel-sprite');
  });

  it('hops by whole art pixels with a transform, and stands still under reduced motion', () => {
    const frames = CSS.match(/@keyframes quail-hop\s*\{([\s\S]*?\})\s*\}/)?.[1] ?? '';
    expect(frames).toMatch(/transform:\s*translateY\(calc\(var\(--quail-pixel\) \* -2\)\)/);
    // Only the transform moves: nothing in the layout shifts under the greeting.
    expect(frames.replace(/transform:[^;]+;/g, '')).not.toMatch(/[\w-]+:\s*[^;{}]+;/);
    expect(declared('.home-bird-hop .pixel-quail', 'animation')).toMatch(/^quail-hop var\(--duration-/);
    const still = [...CSS.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?\n)\}/g)]
      .map((m) => m[1])
      .join('');
    expect(still).toMatch(/\.home-bird-hop \.pixel-quail[^{]*\{[^}]*animation:\s*none/);
    // The nest's egg does not lift either.
    expect(still).toMatch(/\.nest-button:hover \.nest-egg\s*\{[^}]*translate:\s*0 0/);
  });

  it('shows the bubble beside the bird only while it has words, and lets clicks through it', () => {
    expect(declared('.chirp', 'position')).toBe('absolute');
    expect(declared('.chirp', 'opacity')).toBe('0');
    expect(declared('.chirp', 'pointer-events')).toBe('none');
    expect(declared('.chirp-shown', 'opacity')).toBe('1');
    expect(declared('.home-bird', 'position')).toBe('relative');
    // A focus ring for the keyboard, since Astryx's reset leaves a button bare.
    expect(CSS).toMatch(/\.home-bird-button:focus-visible\s*\{[^}]*outline:\s*var\(--focus-outline-width\)/);
  });
});

describe("the suggested prompts' icons", () => {
  it('gives every prompt of both modes an icon, and a slash command the same one', () => {
    for (const text of [...SUGGESTIONS, ...WORK_SUGGESTIONS]) expect(suggestionIcon(text), text).toBeTruthy();
    expect(suggestionIcon('/resume')).toBe(suggestionIcon('/anything'));
    // Different prompts read as different rows: the general four have four icons.
    expect(new Set(SUGGESTIONS.map(suggestionIcon)).size).toBe(SUGGESTIONS.length);
    expect(new Set(WORK_SUGGESTIONS.map(suggestionIcon)).size).toBe(WORK_SUGGESTIONS.length);
    // A prompt written later still gets one.
    expect(suggestionIcon('something new')).toBeTruthy();
  });

  it('draws one muted icon before each row, hidden from readers, so the row is still named by its words', () => {
    for (const mode of [undefined, 'work']) {
      const out = html(createElement(Suggestions, { mode, onPick: () => {} }));
      const rows = out.match(/<li\b.*?<\/li>/g) ?? [];
      expect(rows).toHaveLength(4);
      for (const row of rows) {
        expect(row.match(/<svg\b/g), row).toHaveLength(1);
        expect(row).toMatch(/<svg[^>]*class="[^"]*\bsuggestion-icon\b[^"]*"[^>]*aria-hidden="true"/);
        expect(row.indexOf('<svg')).toBeLessThan(row.search(/<span[^>]*>[^<]+<\/span>/));
      }
    }
    expect(declared('.suggestion-icon', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.suggestion-icon', 'width')).toBe('var(--spacing-4)');
    expect(declared('.suggestion-icon', 'height')).toBe('var(--spacing-4)');
  });
});

describe("the chat corner's egg", () => {
  it('hangs from the top of its row on home, not centred on a row with no height', () => {
    // Centred on home's zero-height row, the 32px egg rose 16px above it, to the very top of the window.
    expect(declared('.chat-corner-over', 'block-size')).toBe('0');
    expect(declared('.chat-corner-over', 'min-block-size')).toBe('0');
    expect(declared('.chat-corner-over', 'align-items')).toBe('flex-start');
    // Nothing lifts or drops it from there: it starts at the main area's own padding, as in a conversation.
    for (const property of ['translate', 'transform', 'margin-block-start', 'padding-block-start']) {
      expect(declared('.chat-corner-over', property), property).toBeUndefined();
      expect(declared('.chat-corner', property), property).toBeUndefined();
    }
  });

  it("in a conversation its row ends on the title line, the line the sidebar's name and the page titles stand on", () => {
    expect(declared('.chat-corner', 'min-block-size')).toBe('calc(var(--quail-title-line) - var(--spacing-4))');
    expect(declared('.chat-corner', 'align-items')).toBe('center');
  });
});
