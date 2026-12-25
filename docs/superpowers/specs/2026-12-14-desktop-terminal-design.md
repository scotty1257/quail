# A built-in terminal in Quail.app (libghostty)

Owner request, 2026-12-14: "I want quail desktop app to have a built in terminal based on libghostty". Decided with
the owner: **Quail app only** (quail web never shows it), **ghostty-web** (Coder's WASM build of libghostty-vt), and
the agent may **read** the terminal (the owner attaches it to a message) but never types into it.

This reverses "An embedded terminal. No." in docs/desktop/terminal-only.md.

## Why ghostty-web

libghostty comes in two parts. The full library (Metal renderer in an `NSView`) has an embedding API that only
Ghostty's own app uses, and laying a native view over an Electron window is fragile. libghostty-vt, the terminal state
machine, is what ghostty-web compiles to WASM behind an xterm.js-shaped API (`ghostty-web@0.4.0`, MIT, ~420 KB of
WASM inlined as base64 in its JS). It draws to a canvas in the page, so it fits the app's windows, which load quail web
from `quail://app`. It is pre-1.0: pin the exact version and keep it behind one adapter
(`web/src/terminal/emulator.ts`) so xterm.js could replace it.

## Shape

```
pane (web/src/views/Terminal.tsx)                 main process (electron/terminal.ts)
  ghostty-web Terminal  ── keys ──▶ MessagePort ──▶ node-pty (login $SHELL, cwd = conversation folder)
                        ◀─ output ─  MessagePort ◀──
  bridge: terminal.open / resize / commands / mayClose / close  ── ipcRenderer.invoke ──▶ checks sender + cwd
```

- **Shell:** `node-pty@1.1.0` (Node-API prebuilds for darwin-arm64; no Electron rebuild) in the main process. A login
  shell (`$SHELL -l`, falling back to `/bin/zsh`) in the conversation's folder, with the environment
  electron/shellenv.ts already resolves, plus `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=quail`.
  The engine's utility process never sees the pty.
- **Data path:** `open` answers with an id and hands the page a dedicated `MessagePort` (as the engine port does:
  a window message, since a port can't cross contextBridge). Output goes main → page as strings, batched per tick;
  input goes page → main as strings. Resize and close are bridge calls.
- **Who may open one, and where:** main checks the sender is one of the app's windows on `quail://app`, and that the
  cwd is an absolute, existing directory the window reported (`opened` or `state.cwd`). Anything else is refused with
  a sentence (fail closed). At most 8 terminals per window; the refusal names the conversations they are in.
- **Lifetime:** the pty dies when its pane is closed, its conversation is deleted, its window closes or reloads, or the
  app quits. Going to another page keeps it: the page holds the shell, its port and its scrollback until its owner (home
  or the conversation) shows again. Closing the pane, closing or reloading the window and quitting ask first while a
  shell has a job (in the foreground, in the background or suspended), or when `ps` can't say; Quit's question stands
  alongside the running-turn one, and the question about deleting a conversation names the commands it would end. The
  shell exiting shows "[Process exited with code N]" and a Restart button.
- **The pane:** one terminal per conversation view, beside the transcript like the 3D viewer (below it when the
  window is narrow). View ▸ Terminal (⌃`) toggles it; it remembers being open per conversation for the window's life.
  Covey colours for both themes, the app's monospace font, fit-to-pane on resize, ⌘C copies a selection, ⌘V pastes,
  ⌘K clears. A pasted line break is sent as Return, as Terminal.app does.
- **Scrollback:** at least 10,000 lines at up to 300 columns, more in a narrower pane; up to 40 MB for each terminal,
  taken as it fills. The library drops the oldest rows some hundreds at a time and doesn't say which rows had wrapped,
  so `web/src/terminal/history.ts` follows them. A terminal no page shows draws nothing.
- **What the library can't hold:** each terminal has a WASM instance of its own, since a new terminal in a shared one got
  a closed one's memory with its text; the memory goes with the terminal. A character of several code points (an accent
  on its letter, ✔️, a flag, most of Hindi) is kept as a stand-in of one code point (`web/src/terminal/clusters.ts`),
  because some hundreds of the real ones made every write fail. When the library fails all the same, the pane keeps its
  last picture with the newest rows in view, and the shell, says so, and offers Restart, which asks first while a
  command runs.
- **A new width:** ghostty wraps the rows again itself, in under 10 ms for 40,000 rows, but often leaves the cursor on
  another character of its line, so it is sent back to its own (`reflow.ts`). A shell then draws the line being typed
  again, and goes up to its start by the rows it had at the old width; until it has written, its moves are taken in
  the rows it knew and made to where these are now (`redraw.ts`). So the text and the shell get each new width together,
  at most one every 100 ms while the pane is dragged, and the shell's answer comes before the next.
- **Many colours and links:** ghostty has room for 103 styles in a page of rows and moves a page that needs more, and
  its allocator hands the freed memory to the next page as it was. That gave wrong text, a failed write, or a new width
  that never came back. So once a terminal may have used more (`styles.ts`), the freed memory is zeroed after each write
  (`memory.ts`), and for a new width the rows are read and written again (`rewrap.ts`): 10 to 25 ms for 1,000 rows, up
  to 0.4 s for 40,000. After a slow one, the next waits until the size has rested for 120 ms. The same goes for accents
  that come apart from their letter. Every link gets the same short address (`codes.ts`), because several in a row took
  hundreds of megabytes; the library can't give an address back anyway.
- **Lost memory:** when such a page goes, being the oldest, the library never uses most of its memory again: 66 MB for
  40,000 lines, which also counted as scrollback, so that a new width dropped rows. Only a new instance of the WASM is
  rid of it. So the rows move to one (`emulator.ts`): at a new width from 40 MB on, 0.5 s after the last output from
  128 MB on, and at once from 320 MB on. The program's settings move too, except margins at the left and right. If
  there is no memory for another instance, the rows are written again in the one there is.
- **Links:** a ⌘-click opens http and https addresses only, through the existing link handler. After the pane's width
  changes, nobody can say which of the rows already in the scrollback ran on into the next (unless they were written
  again, as above), so an address that may or may not go on past the pane's edge there is no link: a wrong address is
  worse than none. A link that a program names itself (OSC 8) opens only if its text is an address.
- **Reading it:** the pane's **Attach to message** button (⌘⇧A while it has focus) puts the selection, or the visible
  screen plus up to 200 lines of scrollback, into the composer as a fenced `text` block headed
  `Terminal (<cwd with ~>):`, escape codes and trailing blank lines stripped, capped at 16 KB (the start is cut and
  says so). The owner sees and can trim it before sending. No protocol change; the cache prefix is untouched.
- **CSP:** `quail://app` answers add `script-src 'self' 'wasm-unsafe-eval'` (electron/scheme.ts) so the WASM can be
  instantiated. quail web's headers stay as they are; the terminal code is loaded only in the app.
- **Bundle:** the terminal module is imported dynamically so quail web never loads ghostty-web.

## Not doing

- quail web on Fly: no shell from the internet.
- The agent typing in or running commands through the terminal; the shell tool stays the agent's way to run things.
- Tabs/splits inside the pane, persistence across restarts, a native Metal renderer.

## Tests

- electron/terminal: cwd and sender checks refuse what they can't verify; a real pty round trip (`printf hi`) in a temp
  dir with a stubbed `SHELL=/bin/sh`; close kills the process; the per-window limit; "busy" detection.
- web: the attach block (ANSI stripped, `~`, cap and cut notice, selection preferred); the pane is absent without
  `quailDesktop.terminal`.
- scheme: the app's CSP carries `'wasm-unsafe-eval'`, quail web's doesn't.
- desktop:smoke: open a terminal, see output from `echo`.
