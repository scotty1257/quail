import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CHIRPS } from '../web/src/chirp';
import { ChatBubble } from '../web/src/icons';
import {
  CODE_SUGGESTIONS,
  SUGGESTIONS,
  SuggestionChips,
  suggestionIcon,
  suggestionsFor,
  WORK_SUGGESTIONS,
} from '../web/src/views/Brand';
import { type BirdState, birdNext, HomeBird, QUIET_BIRD } from '../web/src/views/HomeBird';
import { CSS } from './css';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("home's bird", () => {
  it('says a chirp when greeted, another one each time, and shuts its bubble when dismissed', () => {
    expect(QUIET_BIRD).toEqual({ speaking: false, hops: 0 });
    let state: BirdState = QUIET_BIRD;
    const said: string[] = [];
    for (let seed = 0; seed < 60; seed++) {
      const before = state;
      state = birdNext(state, { type: 'greet', seed: seed * 977 });
      expect(state.speaking).toBe(true);
      expect(CHIRPS).toContain(state.line);
      expect(state.line).not.toBe(before.line);
      expect(state.last).toBe(CHIRPS.indexOf(state.line ?? ''));
      expect(state.last).not.toBe(before.last);
      expect(state.hops).toBe(before.hops + 1);
      said.push(state.line ?? '');
      // Every other time the pointer leaves in between: the next chirp still is not the one just said.
      if (seed % 2) state = birdNext(state, { type: 'dismiss' });
    }
    expect(new Set(said).size).toBeGreaterThan(6);
    // Dismissing a quiet bird changes nothing, so a stray blur or Escape does not re-render the page.
    expect(birdNext(QUIET_BIRD, { type: 'dismiss' })).toBe(QUIET_BIRD);
    const shut = birdNext(state, { type: 'dismiss' });
    expect(birdNext(shut, { type: 'dismiss' })).toBe(shut);
  });

  it('keeps its last line in the shut bubble, so the bubble fades with its words and not as an empty pill', () => {
    const speaking = birdNext(QUIET_BIRD, { type: 'greet', seed: 5 });
    const shut = birdNext(speaking, { type: 'dismiss' });
    expect(shut.speaking).toBe(false);
    expect(shut.line).toBe(speaking.line);
    expect(shut.hops).toBe(speaking.hops);
    expect(shut.last).toBe(speaking.last);
  });

  it('tells a screen reader only a line that was asked for by pressing the bird, never one from passing by', () => {
    // Pointing at it or tabbing onto it shows a line and says nothing.
    const passing = birdNext(QUIET_BIRD, { type: 'greet', seed: 11 });
    expect(passing.line).toBeDefined();
    expect(passing.aloud).toBeUndefined();
    // A click, Enter or Space is a request: that line is announced.
    const pressed = birdNext(passing, { type: 'greet', seed: 12, pressed: true });
    expect(pressed.aloud).toBe(pressed.line);
    expect(pressed.line).not.toBe(passing.line);
    // Shutting the bubble empties the live region (which a reader does not announce), so the same line asked for
    // again later is a change and is heard.
    const shut = birdNext(pressed, { type: 'dismiss' });
    expect(shut.aloud).toBeUndefined();
    // A line from passing by after a pressed one takes the old words out of the live region.
    expect(birdNext(pressed, { type: 'greet', seed: 13 }).aloud).toBeUndefined();
  });

  it('is a button with a name, holding the large quail, beside a hidden bubble and an empty polite live region', () => {
    const out = html(createElement(HomeBird));
    expect(out).toMatch(/^<div class="home-bird">/);
    expect(out).toMatch(/<button type="button" class="home-bird-button" aria-label="Say hello to the quail">/);
    expect(out.match(/<button\b/g)).toHaveLength(1);
    expect(out).toMatch(/<button[^>]*>.*<svg class="pixel-art pixel-quail quail-lg".*<\/svg>.*<\/button>/);
    // The bubble is what is seen; the live region beside it is what is heard, and is in the page before it has
    // words, so a screen reader hears them when they arrive.
    expect(out).toMatch(
      /<p class="chirp" aria-hidden="true"><\/p><span class="sr-only" role="status"><\/span><\/div>$/,
    );
    expect(out).not.toContain('chirp-shown');
    // The small sprite is not here: this is the bird drawn for this size.
    expect(out).not.toContain('pixel-sprite');
  });

  it('wires hover and focus to a silent line and a press to a spoken one', () => {
    const source = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'HomeBird.tsx'), 'utf8');
    const handler = (name: string) => new RegExp(`${name}=\\{[^\\n]*`).exec(source)?.[0] ?? '';
    expect(handler('onClick')).toContain('press');
    expect(handler('onPointerEnter')).toContain('pass');
    expect(handler('onFocus')).toContain('pass');
    expect(source).toMatch(/const press = \(\) => send\(\{ type: 'greet', seed: Date\.now\(\), pressed: true \}\);/);
    expect(source).toMatch(/const pass = \(\) => send\(\{ type: 'greet', seed: Date\.now\(\) \}\);/);
  });

  it('hops with a transform alone, so nothing in the layout shifts under the greeting', () => {
    const frames = CSS.match(/@keyframes quail-hop\s*\{([\s\S]*?\})\s*\}/)?.[1] ?? '';
    expect(frames).toMatch(/transform:/);
    expect(frames.replace(/transform:[^;]+;/g, '')).not.toMatch(/[\w-]+:\s*[^;{}]+;/);
  });
});

describe("the suggested prompts' icons", () => {
  it('gives every prompt of every mode an icon', () => {
    const lists = [SUGGESTIONS, CODE_SUGGESTIONS, WORK_SUGGESTIONS];
    for (const text of lists.flat()) expect(suggestionIcon(text), text).toBeTruthy();
    // Different prompts read as different rows: each mode's prompts have an icon each.
    for (const list of lists) expect(new Set(list.map(suggestionIcon)).size).toBe(list.length);
    // A prompt written later still gets one: the plain speech bubble, which none of the built-in prompts falls to.
    expect(suggestionIcon('something new')).toBe(ChatBubble);
    for (const text of lists.flat()) expect(suggestionIcon(text), text).not.toBe(ChatBubble);
  });

  it("draws one muted icon before each of home's chips, hidden from readers, so a chip is still named by its words", () => {
    for (const mode of [undefined, 'code', 'work']) {
      const out = html(createElement(SuggestionChips, { mode, onPick: () => {}, onBriefing: () => {} }));
      const rows = out.match(/<li\b.*?<\/li>/g) ?? [];
      // Today's briefing (left out in Code), then the mode's prompts.
      expect(rows).toHaveLength(suggestionsFor(mode).length + (mode === 'code' ? 0 : 1));
      for (const row of rows) {
        expect(row.match(/<svg\b/g), row).toHaveLength(1);
        expect(row).toMatch(/<svg[^>]*class="[^"]*\bsuggestion-icon\b[^"]*"[^>]*aria-hidden="true"/);
      }
    }
  });
});
