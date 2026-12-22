# Skills in the message box's slash menu (design)

## Intent

The author wants to pick a skill as `/skill-name` while typing in the message box of `quail web` and the Quail app,
without remembering its exact name. Typing a skill's full name already runs it on every surface (the engine's
`command.invoke` falls through to skills), but the box's `/` menu lists only the built-in commands, so a skill never
shows there and `/better` finds nothing. The terminal's completer already lists skills, custom commands and MCP prompts.

## Goals

- The `/` menu lists the skills that `/name` runs: alone it shows them under a **Skills** heading after the built-in
  groups and before Help; typing filters them with the built-ins. Picking one fills `/name ` so a request can follow.
- Custom commands (`.quail/commands`, plugin commands) and MCP prompts (`/<server>:<prompt>`), missing for the same
  reason, go under a **Your commands** heading next to Skills.
- In a conversation the list is that conversation's: the user's skills plus the project's once trusted. On home, where
  no conversation exists yet, only the user's.
- The list is read again each time the menu opens, so a skill added or turned off shows without a reload.
- A typed project skill that waits for `/trust` says so (as the terminal's `waitingSkillNotice` does), not
  "Unknown command".
- `/help` in a client lists skills, custom commands and MCP prompts as the terminal's does.

## Non-goals

- A skill in the middle of a message. Only a line that starts with `/` runs one, as today.
- The terminal (already lists them) and the SwiftUI app (being retired).

## Anti-goals

- A built-in losing its name to a skill, or a project skill listed before it is trusted.
- Asking the engine on every keystroke.

## Approaches

1. **The engine lists them (picked).** `command.list` takes an optional `sessionId` and adds an optional `own` list
   (`{ name, help, source: 'skill' | 'command' | 'mcp' }`) beside the built-ins, built by the same code as the
   terminal's `helpList` (name clashes, trust, plugins). The built-in `commands` stay as they are, so nothing that
   groups built-ins by category sees skills. Protocol minor 1.16.
2. **The page builds it from `extensions.list`.** Would repeat the clash and trust rules in the page, and misses custom
   commands and MCP prompts.
3. **Mix skills into `commands`.** Every entry there needs a category, args and a Mac destination that a skill has
   no answer for.

## Decisions (the lead's; the author's to override)

- `sessionId` is checked as `files.complete` checks it (the client must follow that conversation); an unknown one is
  refused (`notFound`), and the page then offers the built-ins alone.
- The page caches the list for one opening of the menu (keyed by conversation); it asks again when the box starts
  with `/` after it didn't.
- A skill's hint is its description, cut to one line by the menu's existing ellipsis.

## Left to the builder

- Where the `own` list is assembled so the terminal, the hub and the stdio helper share it.
