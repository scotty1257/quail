# Action search implementation plan

**Goal:** ⌘P (page and app) and `ctrl+p` (terminal) search and run any action.

**Architecture:** the shared command catalogue gains titles, and one ranking function serves every surface. The page
builds its list in a pure module and draws it in a Dialog; the terminal opens its existing `Select` with the list.

**Spec:** docs/superpowers/specs/2026-12-25-action-search-design.md

## Global constraints

- CLAUDE.md's definition of done; no new dependency; user-facing text in plain sentence case.
- Allow and Decline are never listed, and no key pressed in the search answers an approval.
- Running an action never changes the message box's text or attachments.
- Workers leave CHANGELOG.md, README.md and PLAN.md to the lead and propose the lines.

## Review focus

- ⌘↩ or Esc in the search while an approval waits: the approval stays unanswered.
- Enter held down from picking an action: it must not send the message box or answer the question the action opens.
- An input method's Enter (composition) picks nothing.
- A query with no match: Enter does nothing, and the list says nothing matches.
- The command list still loading, or refused by the engine: the pages and built-in actions show at once.

## Task 1: shared titles and ranking (lead)

`src/interaction/commands.ts`: `CommandDescriptor.title: string` (required) and `needsWords?: string` (what to ask for,
such as `New title`; set on `/rename`). `src/interaction/actionsearch.ts`:
`rankActions<T>(items: readonly T[], query: string, read: (item: T) => { name: string; about: string }): T[]`.
Tests: `test/action-search.test.ts`, `test/interaction-commands.test.ts`.

## Task 2: the page and the app (worker, worktree)

Files: create `web/src/actions.ts`, `web/src/views/ActionSearch.tsx`, `test/web-actions.test.ts`,
`test/web-action-search.test.ts`; modify `web/src/main.tsx`, `web/src/composing.ts`, `web/src/composerask.ts`,
`web/src/desktop.ts`, `web/src/slashmenu.ts`, `web/src/views/Find.tsx`, `web/src/views/Composer.tsx`,
`web/src/app.css`, `electron/menu.ts`, and their tests.

- `actions.ts` (pure): `paletteActions(view): PaletteAction[]` and `actionSections(actions, query)`. Grouped under the
  slash menu's headings when nothing is typed, ranked and without headings once something is.
- `ComposerController.run(line)`: sends a line without touching the box; a failure is said, and nothing joins the box.
- `DesktopCommand` gains `{ kind: 'findAction' }`; View ▸ Find Action… (`CmdOrCtrl+P`). In the app only the menu opens
  the search; in a browser the page takes ⌘P (Ctrl+P off a Mac) itself.
- While it is open, `holdAllow()` is held.

## Task 3: the terminal (worker, worktree)

Files: create `src/ui/actions.ts`, `test/ui-actions.test.ts`; modify `src/ui/keys.ts`, `src/ui/app.tsx`,
`src/ui/components.tsx` (Select takes an optional filter), `src/ui/slash/context.ts`,
`src/interaction/slash/general.ts` (the shortcut in /help), and their tests.

- `terminalActions(commands)`: title, `/command` and help per row, plus Expand or fold details and Redraw the screen.
- `ctrl+p` opens it from the prompt, idle or mid-turn, but not over a dialog, an approval, dictation, history search or
  an edit. When an approval arrives, the list is not drawn and takes no key until it is answered.
- A command with `needsWords` asks in the edit box, and the draft comes back after it.

## Task 4: review and land (lead)

A reviewer reads both diffs against the spec. Then cherry-pick, `npm run check`, and try all three surfaces live.
