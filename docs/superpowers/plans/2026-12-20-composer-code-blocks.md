# Code blocks in the message box Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Code typed between ``` fences in the web/desktop message box is drawn as code while typing, and Enter and
Tab behave like an editor inside an open fence.

**Architecture:** Pure fence logic in a new `web/src/codefence.ts` (tested without a browser) and a new action set in
`composerKey` (`web/src/composer.ts`). `web/src/views/Composer.tsx` draws an `aria-hidden` mirror of the text behind
the textarea, whose text turns transparent while the text holds a fence; the mirror colours code with
`highlight()` from `web/src/highlight.ts` as spans.

**Tech Stack:** React, TypeScript, vitest with `renderToStaticMarkup`, plain CSS in `web/src/app.css`.

**Spec:** `docs/superpowers/specs/2026-12-20-composer-code-blocks-design.md`

## Global Constraints

- No new dependency. The browser client may only depend on react, zod and marked (and the Astryx kit).
- Sent text is unchanged markdown: no transformation on send.
- The terminal composer (`src/ui/**`) is not touched.
- Indent unit: two spaces.
- "Looks like code": at least three lines, and at least half of the non-blank ones indented (leading space or tab) or
  ending (after trailing whitespace) in `{`, `}`, `;`, `(`, `)` or `,`.
- The box is monospace only while its text holds a fence line.
- Follow CLAUDE.md's code rules (doc comments say why, early returns, Biome layout).

## Review Focus

- A fence line is one whose first non-space characters are ``` (CommonMark allows up to three leading spaces); ```
  in the middle of a prose line is not a fence. Expect: `use ``` here` leaves the box as prose.
- IME composition (`isComposing`) inside a fence: Enter and Tab belong to the input method, as today.
- A menu open inside a fence (`/` can't open there, but `@` can): Enter and Tab still pick the menu row.
- Busy (a turn running) inside a fence: Enter adds a line rather than queueing.
- Long lines wrap in the textarea; the mirror must wrap at the same place (same width, `white-space: pre-wrap`,
  `overflow-wrap: anywhere`, same scrollbar gutter) and follow its scroll.

---

### Task 1: Fence logic and keys

**Files:**
- Create: `web/src/codefence.ts`
- Modify: `web/src/composer.ts` (`ComposerState`, `ComposerAction`, `composerKey`)
- Test: `test/web-codefence.test.ts`, `test/web-composer.test.ts`

**Interfaces (produces):**
- `export interface TextSegment { text: string; code: boolean; lang?: string }`
- `export function codeSegments(text: string): TextSegment[]`: the text cut into prose and code runs whose texts
  concatenate to exactly `text`. Fence lines themselves (with their newline) are code segments with no `lang`; the
  body between them is a code segment carrying the opener's `lang`. An unclosed fence runs to the end.
- `export function hasFence(text: string): boolean`
- `export function insideFence(text: string, caret: number): boolean`: an odd number of fence lines end before the
  caret's line, or the caret's line is an opening fence and the caret is at its end.
- `export function looksLikeCode(text: string): boolean` (rule in Global Constraints)
- `export function fencedPaste(value: string, caret: number, pasted: string): string | undefined`: the pasted text
  wrapped as `` "```\n" + pasted + "\n```" `` (a leading newline added when the caret is not at a line start), or
  undefined when the caret is inside a fence, the paste holds ``` or it does not look like code.
- `export function indentAt(value: string, start: number, end: number): { value: string; caret: number }`: two spaces
  inserted at the caret (a selection is replaced).
- `export function outdentAt(value: string, caret: number): { value: string; caret: number }`: up to two leading spaces
  removed from the caret's line, caret moved back by as many (not before the line start).
- `ComposerState` gains `inFence?: boolean` and `tabLeaves?: boolean`; `ComposerAction` gains `{ type: 'indent' }` and
  `{ type: 'outdent' }`.

- [ ] **Step 1: Write the failing tests** in `test/web-codefence.test.ts`:
  `codeSegments` round-trips (`segments.map(s => s.text).join('') === text`) for prose only, one closed block, an
  unclosed block, two blocks; the body of ```` ```ts\nconst a = 1\n``` ```` has `lang: 'ts'`; `` 'use ``` here' `` is
  one prose segment. `insideFence('```ts\nx', 8) === true`, after the closing fence `false`, at the end of the
  `'```ts'` line `true`. `looksLikeCode` true for a 3-line indented function, false for a 3-line paragraph and for a
  bulleted list, false for two lines. `fencedPaste` wraps code, returns undefined inside a fence and for a paste
  holding ```. `indentAt` and `outdentAt` move the caret as specified, outdent of a line with one space removes one.
  In `test/web-composer.test.ts`: with `inFence: true`, Enter returns `newline` (busy or not), Tab `indent`, Shift+Tab
  `outdent`; with `tabLeaves: true` Tab returns `none`; a menu open still returns `pick`; `composing: true` returns
  `none`; with `inFence` false, today's results hold.
- [ ] **Step 2: Run** `npx vitest run test/web-codefence.test.ts test/web-composer.test.ts`; expect failures.
- [ ] **Step 3: Implement** the interfaces above. In `composerKey` the fence rules go after the menu and composing
  checks and before Shift+Tab's `cycleMode`.
- [ ] **Step 4: Run** the same command; expect pass.
- [ ] **Step 5: Commit** `feat(web): fence rules for the message box`.

### Task 2: The mirror, monospace and paste in the composer

**Files:**
- Modify: `web/src/views/Composer.tsx`, `web/src/app.css`
- Test: `test/web-composer-view.test.ts`

**Interfaces (consumes):** everything Task 1 produces.

- [ ] **Step 1: Write the failing tests** with the file's `render` helper and a `createComposer` holding text
  (see how the file seeds text; add a way if none):
  with ```` 'see\n```ts\nconst a = 1\n```' ```` the composer row holds `class="composer-mirror"` with
  `aria-hidden="true"` before the textarea, the textarea carries `data-code="true"`, the mirror holds
  `class="composer-code"` and a `tok-keyword` span around `const`; with plain text there is no mirror and no
  `data-code`. CSS (via `test/css.ts` `declared`): `.composer-text[data-code]` sets `color: transparent` and a
  `caret-color`; `.composer-mirror` and `.composer-text` share `white-space`, `overflow-wrap`, `padding`, and
  `scrollbar-gutter`; the mirror's font is the box's when `data-code` is set.
- [ ] **Step 2: Run** `npx vitest run test/web-composer-view.test.ts`; expect failures.
- [ ] **Step 3: Implement.** A `ComposerMirror` component renders `codeSegments(text)`: prose as text, code inside
  `<span class="composer-code">` with `highlight()` tokens as `<span class="tok-<kind>">`, and a trailing newline
  space so a final empty line has height. The row becomes `position: relative`; the mirror is absolutely placed over
  the textarea's box, `pointer-events: none`, `overflow: hidden`, with its `scrollTop` copied from the textarea on
  scroll and on every text change. While `hasFence(text)`, the textarea gets `data-code`, its text goes transparent
  with `caret-color: var(--color-text-primary)`, and both use the page's monospace font (find the variable the
  transcript's `.code-block` uses). Token colours reuse the values of `.code-block code::highlight(tok-*)`.
  In `onKeyDown`, pass `inFence: insideFence(text, selectionStart)` and `tabLeaves` (a ref set on Escape inside a
  fence, cleared on any other key); on `indent` / `outdent` prevent the default and apply `indentAt` / `outdentAt`
  through `composer.type(value, caret)` and `setSelectionRange` in the next frame, as `onPaste` does. In `onPaste`, for
  a plain-text paste, use `fencedPaste` when it returns a string.
- [ ] **Step 4: Run** `npm run check`; expect green (only the existing `useExhaustiveDependencies` warnings).
- [ ] **Step 5: Commit** `feat(web): code typed between fences in the message box is drawn as code`.
