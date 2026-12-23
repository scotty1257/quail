# Home meadow implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans. Steps use checkboxes for tracking.

**Goal:** An animated pixel meadow behind the new conversation page of quail web and the desktop app, with a switch.

**Architecture:** A pure scene module draws through a callback, so tests can collect what a frame holds. A small React
component owns the canvas, the size, the eased pointer and the clock. A stored on/off choice copies `readaloud.ts`.

**Tech stack:** React, canvas 2D, vitest. No new dependency.

**Spec:** docs/superpowers/specs/2026-12-23-home-meadow-design.md. The `meadow` object in
docs/superpowers/specs/2026-12-23-home-background-mockups/index.html is the reference for every number and colour
not given here (its script is after the embedded font: read it with `cut -c1-2000`).

## Global constraints

- One art pixel is 3 CSS pixels. At most 30 frames a second, on `useFrame` (`web/src/pixel/frame.ts`).
- Decoration only: `aria-hidden`, `pointer-events: none`, behind everything. It never delays opening a conversation.
- Reduce Motion: frame 0, no pointer, no gust.
- The theme decides sun or moon, never the clock.
- CSS uses tokens only (test/web-style-rules.test.ts). CLAUDE.md's rules on comments and naming apply.

## Review focus

- A short window or the stacked terminal: the grass and the walkers must not crowd the chips.
- A phone-width page: no sun, moon or birds over the greeting, and no sideways scroll.
- A zero-sized or unmeasured page: draws nothing and does not throw.
- Switching theme or toggling Reduce Motion while home is open: the next picture is right, without a reload.
- A failed send: home stays, the birds come back, and a second send gusts again.

### Task 1: the scene

**Files:** create `web/src/pixel/meadow.ts`; test `test/web-meadow.test.ts`.

**Produces:**

```ts
export type MeadowPart = 'star' | 'sun' | 'moon' | 'bird' | 'grass' | 'flower' | 'quail' | 'chick' | 'seed' | 'firefly';
/** Where the page's words are, in art pixels: the sky's parts and the drifting lights stay out of it. */
export interface Box { left: number; top: number; right: number; bottom: number }
export interface MeadowFrame {
  width: number; height: number; theme: Theme;
  /** Seconds. */
  time: number;
  words?: Box;
  /** In art pixels, `strength` 0 to 1, so it can ease in and out. */
  pointer?: { x: number; y: number; strength: number };
  /** Seconds since a message was sent; left out when none was. */
  sinceSend?: number;
}
export type Put = (x: number, y: number, w: number, h: number, color: string, part: MeadowPart, alpha: number) => void;
export function drawMeadow(frame: MeadowFrame, put: Put): void;
```

- [ ] Write failing tests, at 340 by 270 with words `{left: 60, top: 86, right: 280, bottom: 182}`:
  - the same frame drawn twice gives equal lists, and every x, y, w, h is a whole number;
  - light has `sun` and `seed`, and no `moon`, `star` or `firefly`; dark the reverse;
  - there are 15 birds in the mockup's sense, and in the dark a bird pixel over the moon's disc is darker than one off it;
  - for 60 times across 120 s, no `sun`, `moon`, `bird`, `star`, `seed` or `firefly` pixel is inside `words`;
  - with `words.top` 20 there are no birds, and no sun or moon unless it fits wholly beside the words;
  - with 30 rows under the words there is no `quail`, and no `grass` pixel is above `words.bottom`;
  - a pointer at strength 1 in the grass moves blades near it and leaves those over 30 art pixels away alone;
  - at `sinceSend` 1 the birds differ from no send, and at 6 they are back where no send has them;
  - time 0 shows the quail wholly on screen and at least 8 birds (this is the Reduce Motion picture);
  - width or height 0 puts nothing.
- [ ] Run `npx vitest run test/web-meadow.test.ts`; expect failures for the missing module.
- [ ] Implement, porting the mockup. Keep `drawMeadow` a short list of calls to one function per part. Merge a blade's
  pixels that share a column into one tall rectangle. Birds fly in the band above `words.top` (needs 24 rows). Blade
  heights scale by `min(1, room / 34)`, where room is the rows under `words.bottom`; the quail needs 54 rows, the chicks
  26. Colours come from FJORD, the quail's palettes and named constants.
- [ ] Run the test; expect a pass. Commit `feat(web): the meadow scene for the new conversation page`.

### Task 2: the switch

**Files:** create `web/src/homebackground.ts`; modify `web/src/views/Settings.tsx`; test `test/web-home-background.test.ts`.

**Produces:** `HOME_BACKGROUND_KEY = 'quail.homeBackground'`, `readHomeBackground(storage?): boolean`,
`setHomeBackground(next, storage?)`, `subscribeHomeBackground`, `useHomeBackground(): boolean`. On unless `'off'` is stored;
on when storage is missing or throws.

- [ ] Write failing tests: read is true for null, `'on'`, no storage and a throwing one, and false for `'off'`; set
  stores `'on'` or `'off'` and tells subscribers; Settings' Appearance shows the switch, and a search for "background"
  finds it.
- [ ] Implement as `web/src/voice/readaloud.ts` does. In Settings, under Theme: label `Home background`, help
  `An animated meadow behind the new conversation page. ${keptIn(inApp)}.`
- [ ] Run the tests; expect a pass. Commit `feat(web): a switch for the home background`.

### Task 3: on the page

**Files:** create `web/src/views/HomeMeadow.tsx`; modify `web/src/views/Home.tsx`, `web/src/app.css`; test
`test/web-home-meadow.test.ts`, and the home tests that pin the markup.

**Consumes:** `drawMeadow`, `useHomeBackground`. **Produces:** `HomeMeadow({ sending }: { sending: boolean })`.

- [ ] Write failing tests: home has one `<canvas class="home-meadow" aria-hidden="true">` when on and none when off; the
  stylesheet gives it `pointer-events: none`; a running page (test/fake-dom.ts) under Reduce Motion asks for no
  animation frame; unmounting removes the pointer listener; `sending` going false then true starts a new gust.
- [ ] Implement. Wrap home in a `home-stage` that fills the main area to its edges (undoing its padding), with the canvas
  first and `.home` after it, and move the `.conversation-row > .home` sizing to the stage. Measure the stage and the
  words' box with a ResizeObserver. Listen for the pointer on `window` and ease its position and strength in the
  component. `sending` is home's existing `starting`. The greeting, composer and chips keep their places to the pixel.
- [ ] Run `npm run check`; expect green. Commit `feat(web): an animated meadow behind the new conversation page`.

### Task 4 (lead): docs and a look

- [ ] CHANGELOG line under Unreleased, README line for the switch, and a check in the running page: both themes, phone
  width, a short window, Reduce Motion, the switch, and a send.
