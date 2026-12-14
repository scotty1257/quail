# Terminal-only contract

Some quail behaviour only makes sense in a terminal. This page lists each one, says why it can't be native, and says
what the Mac app does about it today. Where the app has nothing yet, the route is to run `quail` in Terminal, and any
native replacement that is only an idea is marked planned. Nothing here is allowed to drop a feature silently. The list
is checked against the `terminal-only` entries in `docs/parity/inventory.json`, and each of those ids appears in the
table below exactly once.

| Behaviour | Inventory id | Why it can't be native | In the app today |
|---|---|---|---|
| `--inline`: print into the terminal's scrollback instead of a fullscreen view | flag:--inline | The app draws its own transcript in a native window. It has no terminal scrollback to print into. | The native transcript is the only view. Run `quail --inline` in Terminal for scrollback output. |
| Piping prompts and stdin into `quail -p` | — | A pipe is a shell feature. A window has no stdin to read from. | Nothing. Run `git diff \| quail code --auto -p "…"` in Terminal. A runner window that builds this command is planned, not built. |
| `--output-format json` and `stream-json` read by scripts | — | Scripts need stdout in a fixed format. A window shows the same events for people to read. | Nothing. Run `quail -p … --output-format stream-json` in Terminal. |
| Exit code 2 when an approval was skipped | — | Exit codes reach the process that started quail. A window has no caller to read them. | Not applicable: the app asks for every approval in its card and never skips one in the background. |
| Alternate screen (fullscreen TUI that restores the terminal on quit) | — | Terminal programs take over the screen with escape codes. The app is already a window. | The native transcript scrolls above the message box and re-wraps on resize. |
| Suspend with Ctrl-Z and resume with `fg` | — | Suspend stops a process in the shell's job control. A Mac app has no shell job control to join. | The standard Hide and Minimize. Neither stops a running turn; ⌘Q quits, asking first if a turn runs. |
| Terminal mouse reporting | — | Mouse reporting is an escape-code protocol for terminal programs. Native views get mouse events directly. | Native text selection, and trackpad and wheel scrolling of the transcript. |
| Double Ctrl-C to quit | — | Ctrl-C is the terminal's interrupt key. A Mac app follows the system's keys: ⌘C copies and ⌘Q quits. | ⌘Q quits; **Stop** (⌘.) interrupts a turn; Escape declines a waiting approval. |
| Ctrl-L to redraw the screen | — | Ctrl-L asks a terminal program to repaint. Native views repaint themselves. | Nothing to press. The transcript re-wraps when the window resizes. |
| Shell line editing in the prompt (readline keys such as Ctrl-A and Ctrl-K) | — | Readline is a terminal library. The app's message box is a native text field. | The standard Mac editing keys (which include Ctrl-A, Ctrl-E and Ctrl-K) and the Edit menu. |
| `??` shell widget from `quail shell-init` | — | The widget rewrites the line in your shell's prompt, which the app doesn't own. | Nothing. Set it up in your shell with `eval "$(quail shell-init zsh)"`. |
| Cron and git-hook automation | — | Cron and git hooks run with no window open, so they need a shell, stdin and exit codes. | Nothing. Use `quail code --auto -p … --output-format …` from a crontab or hook script. |

## Things people will ask for

**An embedded terminal.** Yes, since 2026-12-14: View ▸ Terminal (⌃`) opens a shell in the conversation's folder
beside the transcript. It is Ghostty's terminal core (libghostty-vt, through ghostty-web) drawn in the window, with the
shell run by the app, not the engine. It is a terminal for you: the agent never types in it, but **Attach to message**
puts what it shows into the message box. It exists only in the Quail app, never in quail web. Everything in the table
above still holds for quail itself: run `quail` in that terminal for scrollback, pipes and exit codes.

**Rendering ANSI colours or escape codes as HTML.** No, for the same reason. The app has no ANSI layer and does not turn
escape codes into HTML. Tool output is shown as plain native text. For the raw terminal output, run the command in
Terminal.
