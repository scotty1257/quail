# Mode colors implementation plan

> **For agentic workers:** each task goes to one implementer in a worktree, per CLAUDE.md. Test first, one commit per task.

**Goal:** color the page, the sidebar and the terminal by mode.

**Architecture:** the page sets `data-mode` on `.home` and `.conversation`; one CSS rule turns it into `--quail-mode`,
which the accents inside read, falling back to `--color-accent`. Values live in `web/src/astryx.css` for the page and
`src/art/palette.ts` for the terminal.

**Spec:** docs/superpowers/specs/2026-12-21-mode-colors-design.md

## Global constraints

- Backgrounds, text, bubbles, links, focus rings and approval buttons keep their colors.
- Words 4.5:1 or more, icons and edges 3:1 or more, light and dark, measured in tests.
- Color is never the only signal. No raw colors in `app.css`; tokens only.
- No doc edits by implementers (CHANGELOG, README, PLAN): the lead writes those.

## Review focus

- An unknown or missing mode (an old save, before the engine reports status): falls back to the plum accent.
- Switching mode on Home, or with `/code` in a conversation: every accent changes together, at once.
- Send disabled, hovered, pressed and as Stop: each still legible in all four colors.
- An approval docked in a Code conversation: its buttons are still plum, its risk colors unchanged.
- A new, unsaved conversation in Recent: its dot has the live mode's color, not a blank.

## Task 1: Home and conversation (web)

**Files:** `web/src/astryx.css`, `web/src/app.css`, `web/src/views/Home.tsx`, `web/src/views/Conversation.tsx`; tests
beside those that read the tokens now (`test/web-sessions.test.ts`, `test/web-style.test.ts`, `test/contrast.test.ts`).

**Produces:** `[data-mode="chat|code|work|ask"]` sets `--quail-mode` to `--quail-mode-<mode>`.

- [ ] Test: `--quail-mode-code` is at least 8 (OKLab ΔE × 100) from `--color-error`, ask and chat in both themes. Shift
      code toward orange, and ask toward yellow if needed; correct the measured numbers in the token's comment.
- [ ] Test: `--color-on-accent` on each mode color is 4.5:1 or more, and each mode color is 3:1 or more on the page
      and the composer's fill.
- [ ] Test: `.home` renders `data-mode` for the picked mode, `.conversation` for the live status's mode, and neither
      renders it for an unknown one.
- [ ] Make one shared rule for `--quail-mode`, used by `.session-mode` too. Read it, with the accent as fallback, in:
      the Send button (rest, hover, pressed, disabled), the composer's keyboard-focus edge, `.mode-icon` (tint and
      picture), Home's Mode picker, and `.exchange-divider`'s two hairlines (mixed with the border so it stays a hairline;
      its time stays muted).
- [ ] `npm run check`, then commit `feat(web): the message box and the conversation take their mode's color`.

## Task 2: Sidebar and page headings (web, after task 1)

**Files:** `web/src/astryx.css`, `web/src/app.css`, `web/src/views/Shell.tsx`, `web/src/recent.ts`, the Conversations,
Projects and Extensions page headings; `test/web-*.test.ts` for each.

**Produces:** tokens `--quail-page-home` (plum), `-sessions` (blue `light-dark(#2f5288, #9ab6e0)`), `-projects` (the
work green), `-extensions` (the ask amber); `RecentItem.mode?: Mode`.

- [ ] Test: `recentItems` carries each saved row's mode and, for an unsaved current conversation, the live one.
- [ ] Test: a page's row names its page in the markup and its icon's color token is 3:1 or more on the sidebar's fill
      and on the selected tint.
- [ ] Color each page's icon; the selected row's fill is a soft tint of its color. Its words stay ink.
- [ ] Give each Recent row an 8px round dot in its mode's color before the title, with the mode in the row's
      accessible text. No mode, no dot, and titles stay aligned.
- [ ] Put each of the three pages' own icon on a rounded tinted tile beside its heading, hidden from screen readers.
      Pages that show the pixel nest when empty keep it, on the page's tint.
- [ ] `npm run check`, then commit `feat(web): the sidebar and page headings have colors of their own`.

## Task 3: Terminal

**Files:** `src/art/palette.ts`, `src/ui/statusbar.tsx`; the status bar's and palette's existing tests.

**Produces:** `modeColor(mode: 'chat' | 'code' | 'work'): string` in `src/ui/statusbar.tsx`, read from `theme` when
called so the light palette applies.

- [ ] Test: `statusGroups` colors the mode's name by mode (chat, code and work all differ), and each is 4.5:1 or more
      on `bar` in both palettes.
- [ ] Take the colors from Covey: chat slate-blue `accent`, code chestnut `accent2`, work `ok`. Add a palette key only
      if one of these misses 4.5:1.
- [ ] `npm run check`, then commit `feat(ui): the status bar's mode name has its mode's color`.

## Task 4: Lead

- [ ] Review each diff, land it on `main`, and run `npm run check` there.
- [ ] Look at Home in all four modes, a Code conversation, the sidebar and the three pages, in light and dark.
- [ ] CHANGELOG line, and README's description of the Fjord look.
