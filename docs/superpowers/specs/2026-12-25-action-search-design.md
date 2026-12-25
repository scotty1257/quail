# Action search: ⌘P

Approved 2026-12-25.

**Why.** Actions are spread over the `/` menu, the sidebar, the gear and the app's menu bar. One keyboard search
reaches any of them without remembering where it lives.

**What it is.** ⌘P in quail web and the Quail app, `ctrl+p` in the terminal (Mac terminals generally keep ⌘P for
themselves), opens a search box over a list of actions. Typing narrows it, ↑↓ choose, Enter runs, Esc closes.

- **Listed:** every `/` command the surface offers, the owner's skills, custom commands and MCP prompts, the pages, and
  actions such as New conversation, Changes, Terminal and Find. Each row shows its shortcut or its `/command`.
- **Only what works here:** an action that needs a conversation is not listed on Settings.
- **Search:** every word typed must be in the name or the description, in any order; matches in the name come first.
- **Enter runs it** and never touches what is in the message box. An action that needs words (Rename) asks for them.
- **Safety:** Allow and Decline are not listed. No key pressed in the search answers an approval that waits behind it.
  What asks first today still asks.
- **App:** also View ▸ Find Action…, so ⌘P works while the terminal pane has the keyboard.
- **Terminal:** the list does not open over an approval, and stands aside when one arrives.

**Not in it.** Conversations by name; a button for phones; menu items only the app's main process can carry out (New
Window, Open File…).

## Approaches

1. **One search on each surface, over the shared command catalogue** (picked). A new command appears everywhere.
2. ⌘P opens the existing `/` menu. Less work, but it misses pages and panes and needs a message box.
3. The Mac's own Help-menu search. Free, but it covers menu items only, in the app only.

## Calls left to the builder, made here

- Each command's name in the list ("Change model") is a `title` in the shared catalogue (`src/interaction/commands.ts`),
  so the three surfaces say the same words.
- The page draws its own list in the design system's Dialog. The kit's CommandPalette highlights no row after a search,
  so typing and pressing Enter would do nothing.
- The page's search hands a command to the message box's controller to send, so refusals, `/say` and Home's "start a
  conversation with it" work as when typed, but the box's own text stays.
