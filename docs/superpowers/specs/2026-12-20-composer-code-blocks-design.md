# Code blocks in the message box (design)

## Intent

The author wants to type code into the message box of the desktop app and `quail web` and see it formatted while
typing, the way the transcript shows it after sending. Today the box is a plain textarea: code shows in the prose font,
and Enter sends, so a multi-line snippet is awkward to type.

## Goals

- Typing a ``` fence (optionally with a language, ```ts) starts a code block in the box. Up to the closing fence the
  text is drawn as code: a tinted background and the transcript's token colours (`web/src/highlight.ts`).
- Inside an open block, Enter adds a new line and Tab indents two spaces (Shift+Tab removes up to two leading spaces
  from the caret's line). Once the block is closed, Enter sends again. Shift+Enter still adds a new line anywhere.
- Pasting several lines that look like code, where no fence is open and the paste holds no fence, wraps the paste in a
  fence.
- What is sent is unchanged markdown with fences.

## Non-goals

- The terminal composer (Ink) is unchanged.
- No new dependency, no contenteditable editor, no language detection for a pasted block (its fence has no language).

## Anti-goals

- Anything that breaks typing, the caret, IME composition, dictation, the / and @ menus, image paste, recall or
  the queue.
- A paste of prose or a log being wrapped in a fence.

## Constraints

- A textarea draws all its text in one font, and an overlay only lines up when both use the same metrics.

## Approaches

1. **Mirror behind a see-through textarea (picked).** An `aria-hidden` copy of the text, with the same box, font,
   padding and wrapping, is drawn behind the textarea, whose text is transparent and whose caret shows. The copy
   colours the code. Keeps every existing textarea behaviour.
2. **contenteditable editor.** Real mixed fonts, but every behaviour the textarea gives for free (caret maths, IME,
   undo, the menus' anchoring, dictation insertion) would have to be rebuilt.
3. **Highlight only after sending.** Already exists; does not meet the goal.

## Decisions made by the lead (the author's to override)

- Because of the constraint above, **the whole box switches to the monospace font while its text holds a fence**, not
  just the code lines; prose around a block shows in monospace until the fence is removed.
- The Tab trap inside an open block is escaped by closing the fence or by Escape, after which Tab moves focus as usual
  until the next key typed.
- "Looks like code": at least three lines, and at least half of the non-blank ones indented or ending in `{`, `}`,
  `;`, `(`, `)` or `,`. A stack trace qualifies, which is fine; a pasted paragraph or list does not.

## Left to the builder

- Keeping the mirror's scroll position and width in step with the textarea (scrollbar gutter).
- Exact tint and colours, reusing the transcript's `tok-*` colours.
