# Thirteen small improvements

The owner picked all thirteen from a proposal with mockups on 2026-12-27 and said to build them. What each one is comes
from the proposal; the choices below are the lead's. Each lands on its own.

Everywhere: no change to the system prompt or tool schemas. Words are plain English in sentence case, with no emojis.
"The page" is quail web and Quail.app. An app-only item is one the page offers only when `window.quailDesktop` is there.
Everything works from the keyboard, has a name a screen reader can say, and holds at 375 px and with reduced motion.

## 1. Right-click menus (app)

- Text you type in: up to five spellings for a misspelled word (or "No Guesses Found"), Add to Dictionary, then Cut, Copy,
  Paste, Paste and Match Style and Select All, each only when the box allows it. Whether there is anything to paste is
  not looked at: macOS asks the owner before an app reads what another app copied.
- Selected text: Look Up "…", Copy, Start Speaking. A link: Open Link and Copy Link. A picture: Copy Image.
- Inside a mockup's frame, whose content the model wrote: Copy only. A link there is never offered.
- A conversation in the sidebar or on the Conversations page: its own ⋯ menu, opened where you clicked, in the browser
  too. In the app that menu gains Open in new window and Reveal in Finder.
- Nothing to offer means no menu.

## 2. ⌘P finds conversations (all three)

- Typing also searches conversation titles, however old. At most six show, under Conversations, with folder and day;
  actions follow under Actions. An empty search is as today, and one that starts with `/` finds only commands.
- Conversations come first, except when an action's name is exactly what was typed: "settings" and Enter still opens
  Settings.
- Rows never change under a pressed Enter: it opens the row that was marked when it went down. One pressed before the
  conversations are in waits for them, half a second at most, and opens the first row then. Anything done in between
  (an edit, an arrow, a click, Esc) drops it.
- In the terminal, ctrl+p does the same, and picking one resumes it as `/resume` would.

## 3. A bar while the model reads (all three)

- llama-server reports its reading when a request has `return_progress` (tried on 1.2.0, 2026-12-27: one
  `prompt_progress` with `total`, `cache`, `processed` and `time_ms` per batch, before the first token, on chunks whose
  delta is empty). quail asks only a llama-server for it.
- Once a read has taken two seconds, and has at least another to go by its pace, the busy line says "Reading the
  conversation", a bar, and "11.3k of 18.4k tokens".
  Both numbers count what came from the cache, so a bar that starts near the end is a hit and one that starts empty is a
  miss.
- It goes with the first token, a Stop or an error. It is live only: never saved, never replayed into an old turn. A
  page that joins in the middle shows it. Subagents and background jobs show none.

## 4. ↑ brings back your last message (page)

- In an empty box, ↑ fills in the last message sent in this conversation; ↑ again goes further back and ↓ forward, past
  the newest to the empty box. The line under the box says "1 of 4".
- Only while the text is as it was filled in. After an edit the arrows move the caret. With Shift, Option, ⌘ or Control,
  in an open menu or while an input method composes, they are the browser's.
- While quail works, ↑ still takes back a queued message first; with none queued it goes through the history.
- Words only: pictures of the old message are not attached again. Commands and quail's own messages are left out.

## 5. A dot for a reply you haven't seen (page)

- The engine keeps it, so every window and device agrees and it survives a dropped connection, a closed window and a
  restart. A turn that ends marks its conversation unseen, unless it was stopped by the owner. A page that shows it in a
  visible window says it was seen, at the end of a turn and whenever it is opened or comes back into view.
- The sidebar and the Conversations page show the title bold with a dot, its tip "New reply". Running and waiting win.
- The row of the conversation on screen never flashes a dot.

## 6. Quote part of an answer (page)

- Selecting words in an answer shows a small Quote button by the selection. It adds them to the message box as `> `
  lines after what is there, and puts the cursor on a new line under them.
- In the app the right-click menu has Quote in Message too. Only where there is a message box, and never while home
  holds it.

## 7. Wrap code, copy tables (page)

- A code block has Wrap beside Copy when a line runs past its edge, and while it is wrapped. It is per block. The line
  numbers go while it is wrapped, since they would no longer stand beside their lines.
- A table has Copy table. It writes cells: HTML and tab-separated text. A tab or line break in a cell becomes a space.

## 8. Summarize now (all three)

- The context panel has Summarize now, which runs `/compact`. Off while quail works, and it says why. In the terminal's
  panel it is the `s` key, named in the panel's last line.

## 9. Unload the model (app and terminal)

- In the model picker a loaded local model has Unload. In the terminal, and typed in the app, it is `/unload`.
- It frees quail's own router's models and stops the servers quail started. A server quail did not start is left alone,
  and quail says so.
- Refused while any conversation or background job is using the model, with what is using it. The next message loads it.
- Not on quail web, which has no local model.

## 10. Drop any file on the message box (app)

- A file that is not a picture puts its `@path` in at the cursor, under the same rules as one you type: relative in the
  conversation's folder, `~/…` in your home folder, else absolute. Several give several; pictures among them attach.
- While you drag, the box says "Drop to mention" or "Drop to attach".
- A folder still opens a conversation there. A name with a control character is refused, and quail says so.

## 11. Keys and a Help menu (app)

- View: Hide/Show Sidebar ⌃⌘S, Back ⌘[, Forward ⌘], Previous and Next Conversation ⌥⌘↑ and ⌥⌘↓ (the sidebar's order).
- Help: macOS's search, Keyboard Shortcuts ⌘/, Quail Guide and What's New (the project's pages, in the browser).
- The shortcuts sheet is a dialog of the page. The browser has it too, from ⌘P, without the app's keys. One table feeds
  the sheet and `/help`.

## 12. Menu-bar and Dock menus (app)

- The menu-bar menu lists conversations under Waiting for you, Running and New reply (idea 5's mark), five each and then
  "2 more…", which shows Quail. A click opens the conversation. Titles show, with the folder's name: this menu opens only
  on a click, unlike a notification.
- The Dock icon's menu has New Conversation and the five most recent folders.

## 13. Scheduled questions in Settings (app)

- A section lists each question, when it runs, its next run and how the last one went, with a link to that answer. Run
  now, and Remove, which asks first. Add a question takes When and Question, and shows quail's own sentence when it
  can't read one of them; what you typed stays.
- It does what `/schedule` does, through the same code. Only the app's own page may ask: the web hub refuses these
  requests whatever the page says.

## Left out

"Load now" in the model picker: the next message loads the model. A pause for schedules: there is none to show.
