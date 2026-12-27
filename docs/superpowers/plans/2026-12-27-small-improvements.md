# Thirteen small improvements: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. One implementer per task, in its
> own worktree, then a reviewer; the lead lands it.

**Goal:** build the thirteen improvements of the spec, each landing on its own.

**Architecture:** pure logic in small modules that tests call, thin views and an Electron main process that carry it
out. Only tasks A, F, G and H change the engine or its protocol.

**Spec:** docs/superpowers/specs/2026-12-27-small-improvements-design.md

## Global constraints

- CLAUDE.md's definition of done, except that the lead writes CHANGELOG.md, README.md and PLAN.md.
- System prompt and tool schemas byte-identical. No new dependency. No emojis.
- Security-sensitive files fail closed (CLAUDE.md lists them); a new request says who may send it, and a test proves
  that nobody else can.
- A new protocol request or field follows src/engine/protocol/version.ts, and docs/web/browser-contract.md names it.

## Tasks

| Task | Ideas | Main files | After |
|---|---|---|---|
| A | 3 | src/llm/openai.ts, src/agent/session.ts, src/engine/protocol/events.ts, web/src/phase.ts, web/src/views/BusyLine.tsx, src/ui/turn.tsx | |
| B | 2 | web/src/actions.ts, web/src/views/ActionSearch.tsx, src/ui/actions.ts, src/ui/app.tsx | |
| C | 1, 11 | electron/contextmenu.ts (new), electron/menu.ts, electron/main.ts, web/src/desktop.ts, web/src/views/Sessions.tsx, web/src/views/Shell.tsx, web/src/views/Shortcuts.tsx (new) | |
| D | 7 | web/src/views/CodeBlock.tsx, web/src/markdown.tsx, web/src/tablecopy.ts (new) | |
| E | 4 | web/src/composer.ts, web/src/senthistory.ts (new), web/src/views/Composer.tsx | |
| F | 5, 12 | src/engine/host.ts, src/store, web/src/live.ts, web/src/views/Shell.tsx, electron/presence.ts, electron/main.ts | C |
| G | 9 | src/models/unload.ts (new), src/models/providerstart.ts, src/interaction/slash, web/src/views/ModelPicker.tsx | |
| H | 13 | src/engine/data.ts, src/engine/hub.ts, src/schedule/manage.ts, web/src/views/Schedules.tsx (new), web/src/views/Settings.tsx | |
| I | 6 | web/src/quote.ts (new), web/src/views/QuoteButton.tsx (new), web/src/views/Transcript.tsx, electron/contextmenu.ts | C, E |
| J | 10 | web/src/filedrop.ts, web/src/views/Composer.tsx, electron/preload.ts | C, E, I |
| K | 8 | web/src/views/ContextMenu.tsx, src/ui/contextscreen.ts, src/ui/contextpanel.tsx | |

Names later tasks use: C makes `contextMenuTemplate(params, o)` in electron/contextmenu.ts; I adds one item to it. F
makes the engine's list of conversations that wait, run or are unseen; the page's marks and the menu-bar menu both read
it.

Each task, in order: read the spec's section and the files; write the failing tests; see them fail; build; see them
pass; `npm run check`; commit. The lead then has it reviewed, lands it on `main` through a tree that passed the full
check, and starts what was waiting for it.

## Review focus

1. A keystroke or click lands on something that just changed: a search row that moves under Enter (B), a menu that opens
   over a new conversation (C), a file dropped as home opens a conversation (J).
2. The conversation goes away or switches while something is out: a quote or drop for another conversation's box (I, J),
   a dot for a deleted one (F), a summary asked of a busy one (K).
3. Old or partial data: a llama-server that ignores `return_progress`, one that reports 0 of 0 (A); an engine restart
   with marks (F).
4. Text that is not ours in a menu, a path or a clipboard: a title with a line break or `&` (F), a file name with
   spaces, quotes or a newline (J), a mockup's link (C).
5. Two of something: two windows on one conversation (F), Unload pressed as another conversation starts (G), Add pressed
   twice (H).

## At the end

The lead tries all of it in an isolated Quail.app, quail web and terminal, writes the CHANGELOG, README and PLAN lines,
and runs `npm run check` on `main`.
