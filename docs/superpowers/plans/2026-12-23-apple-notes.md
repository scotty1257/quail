# Notes in Apple's Notes app: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans. Steps use checkboxes for tracking.

**Goal:** On the Mac, `notes` action=add makes a note in the Notes app and keeps a copy in quail's store.

**Architecture:** `src/apple.ts` gains `addAppleNote`, which passes HTML to `osascript` as an argument. `personal.ts`
gains `macNotesTool`, also named `notes`, sharing search and delete with `notesTool`; `toolsFor` picks one by platform.

**Tech stack:** Node `execFile`, zod, vitest. No new dependency.

**Spec:** docs/superpowers/specs/2026-12-23-apple-notes-design.md

## Global constraints

- One tool named `notes`, flat schema. Note text is never spliced into a script. Tests use a fake `osascript` on PATH.
- Description and prompt text are fixed per platform (cached prefix).

## Review focus

- Quotes, backslashes, `<b>` and `&` in a note read as typed.
- Blank lines and indented lists survive.
- A note containing "not allowed" that fails for another reason isn't reported as a permission problem.
- A timeout doesn't claim the note was or wasn't saved.
- A title the model repeats as the first line isn't shown twice.

## Task 1: the tool

**Files:** `src/apple.ts`, `src/tools/personal.ts`, `src/modes/index.ts`; test `test/apple-notes.test.ts`

- [x] Failing tests: HTML, the argument passed, the stored copy, failure stores nothing, approval, delete wording.
- [x] `noteText(text, title?): string`, `noteHtml(note): string`, `addAppleNote(note): Promise<void>`,
      `appleProblem(app, e): string` (reads stderr only; reminders use it too).
- [x] `macNotesTool`: add is risk `write` with the note as its preview; search and delete are `safe`.
- [x] `toolsFor('chat')` uses it on darwin; the prompt line names the Notes app there.

## Task 2: around it

- [x] The desktop app's Apple Events usage string names Notes (`scripts/desktop-package.mjs` and its test).
- [x] README's assistant section, a CHANGELOG line, `npm run check`, one live note.
