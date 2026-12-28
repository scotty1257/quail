# The Projects page

The owner found the page bare and ugly and wanted more from it (2026-12-27). They saw three mockups in the app's own
shell and picked **Cards**. What a card holds comes from that mockup; the choices marked *(lead)* were not discussed.

**What it is for:** picking up where you left off. The page showed a name, a path and the same four words on every row.
It now shows what quail already knows about each project, one click from any recent conversation.

## Approaches

- **A, Cards (picked):** three recent conversations for every project in one look. Fills the screen soonest.
- **B, Rows:** densest and best for long titles, but the plainest, with two conversations a row.
- **C, Nest:** a list, and a panel where the picked project's egg drops into the nest. The most character, but another
  project's conversations cost a click.

## The page

- **Head:** the title with a count, and one button: Open a folder in the app, Clone a repository in quail web (it opens
  the clone form under the head, as the egg did). The egg in the nest is there only with no projects, as it was.
- **Tools:** a search box (`/` puts the keyboard in it, Esc clears it) and a chip for All and for each mode in the list,
  with counts, as on Conversations. *(lead)* They show from two projects up; one needs no finding.
- **Search** finds a project by its name, path or branch, or by the title of any conversation in it, however old. A card
  found by a conversation shows the ones that match, three at most. With no match: a line, and Show all.
- **Order:** pinned first, latest pin first, then the last used first.
- **Cards** stand in as many columns of at least 300px as fit, and one on a phone.

## A card

- **Its own egg**, the quail's pixel egg with a shell colour and speckles worked out from the folder's path (the clone's
  name on the web): the same every time, in both themes, and still. Real quail eggs differ this way. It is decoration.
- The name, a pin when it is pinned, and the path with `~` (the app only; a clone's path says nothing).
- The mode's tag. In a git repository, the branch and "5 files changed" when there are any; a detached head says
  "detached". No git line for a folder that is not one, or when git fails or takes too long.
- The three latest conversations in that very folder, any mode: title, the mark for running, waiting or a new reply, and
  when. Each is a link that opens it. With none: "No conversations yet."
- **New conversation**, in the mode of the tag. In the app that is the mode the folder was last opened in; for a clone,
  *(lead)* the mode of its latest code or work conversation, else code.
- **⋯** (a right-click on the card too): Open in code mode or work mode (what the tag is not), All 41 conversations,
  Reveal in Finder (app), Pin to top or Unpin, then Forget (app) or Remove (web, which asks on the card first).
- Continue goes: the latest conversation is the card's first line.

## Rules

- **Looking runs nothing from the folder.** Git is asked without fsmonitor, hooks, lazy fetches or any filter the
  repository's own config defines, writes nothing, and has two seconds a folder and four for them all. If that can't be
  made sure of, no git line. Changed files are counted in the project's own folder, not the whole repository.
- Git is asked only for folders inside the engine's roots, whoever asks.
- The cards stand at once from the list of folders; conversations and git fill in without moving anything.
- What the cards say is read again when the saved conversations change and when the window comes back into view.
- *(lead)* The app keeps a pin in its recent list, which then never drops that folder (it keeps 20 others). quail web
  keeps it in the engine's database, so it shows on every device; removing the clone drops it.
- All conversations opens Conversations with that project picked, at `/sessions?folder=…`.

## Not in it

Settings or notes per project, commits or pushes from the page, conversations in subfolders, and the terminal, which
opens where it is started.
