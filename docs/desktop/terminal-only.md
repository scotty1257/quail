# Terminal-only contract

Some quail behaviour only makes sense in a terminal. This page lists each one, says why it can't be native, and names
the route the Mac app gives instead. The rule: every interactive command has a native entry point, terminal contracts
stay real in the companion CLI, and a refusal without a discoverable route is not a pass. Nothing here is allowed to
drop a feature silently. The list is checked against the `terminal-only` entries in `docs/parity/inventory.json`, and
each of those ids appears in the table below exactly once.

| Behaviour | Inventory id | Why it can't be native | Native equivalent | What the app shows instead |
|---|---|---|---|---|
| `--inline`: print into the terminal's scrollback instead of a fullscreen view | flag:--inline | The app draws its own transcript in a native window. It has no terminal scrollback to print into. | The native transcript is the default view. | Open Terminal Here runs `quail --inline` in a new Terminal window. |
| Piping prompts and stdin into `quail -p` | — | A pipe is a shell feature. A window has no stdin to read from. | Automation runner takes a prompt and optional stdin, plus a working directory and flags. | Window → Utilities → Automation runner, with a Copy command button that gives the equivalent `git diff \| quail code --auto -p "…"` line. |
| `--output-format json` and `stream-json` read by scripts | — | Scripts need stdout in a fixed format. A window shows the same events for people to read. | Automation runner offers text, JSON and stream-json output, with progress, stop and save result. | Window → Utilities → Automation runner shows the equivalent `quail -p … --output-format stream-json` command to copy. |
| Exit code 2 when an approval was skipped | — | Exit codes reach the process that started quail. A window has no caller to read them. | The automation run reports its exit code, with 2 for a skipped approval. | The run's result card shows exit code 2 and the skipped call. Nothing is approved in the background. |
| Alternate screen (fullscreen TUI that restores the terminal on quit) | — | Terminal programs take over the screen with escape codes. The app is already a window and has no screen to take over. | The native transcript scrolls above the composer and re-wraps on resize. | Open Terminal Here runs `quail` in a new Terminal window for the fullscreen TUI. |
| Suspend with Ctrl-Z and resume with `fg` | — | Suspend stops a process in the shell's job control. A Mac app has no shell job control to join. | Hide or Minimize from the Window menu. Hide does not stop a running job. | Window → Hide keeps the app and its jobs running. Quit with ⌘Q to stop the app. |
| Terminal mouse reporting | — | Mouse reporting is an escape-code protocol for terminal programs. Native views get mouse events directly. | Native text selection, and trackpad and wheel scrolling of the transcript. | Select text with the mouse as usual. Scroll the transcript with the trackpad or wheel. |
| Double Ctrl-C to quit | — | Ctrl-C is the terminal's interrupt key. A Mac app follows the system's keys instead: ⌘C copies and ⌘Q quits. | ⌘Q quits. Escape cancels the topmost interaction, then the active turn. | ⌘Q from the app menu. The app does not use Ctrl-C to quit. |
| Ctrl-L to redraw the screen | — | Ctrl-L asks a terminal program to repaint. Native views repaint themselves. | Native redraw and resize. | Nothing to press. The transcript re-wraps when the window resizes. |
| Shell line editing in the prompt (readline-style keys such as Ctrl-A and Ctrl-K) | — | Readline is a terminal library. The app's prompt is a native text field. | The native text field with the standard Mac editing keys and the Edit menu. | Standard Mac editing in the composer. For readline keys, Open Terminal Here runs `quail` in a new Terminal window. |
| `??` shell widget from `quail shell-init` | — | The widget rewrites the line in your shell's prompt. It needs zsh or bash, and the app doesn't own that prompt. | Tools → Suggest Shell Command returns editable text and an explanation. Copy or Insert it. It never runs on generation. | Tools → Suggest Shell Command, with the `eval "$(quail shell-init zsh)"` setup snippet. Nothing is added to your rc file automatically. |
| Cron and git-hook automation | — | Cron and git hooks run with no window open, so they need a shell, stdin and exit codes. | `quail code --auto -p … --output-format …` from a crontab or hook script. The Automation runner builds the command. | Window → Utilities → Automation runner, with Copy command for the line to put in a crontab or hook. |

## Things people will ask for

**An embedded terminal.** The answer is no. The plan rules out a terminal emulator, an embedded web page or an ANSI layer
inside the app (the native Mac app plan, §1 "Decisions and scope"). A real terminal program would need escape codes, job control and raw keys,
and each one would be a second, weaker terminal inside the app. Instead, Open Terminal Here opens quail in the Terminal
app in the current project folder, and the native transcript shows the same work with native text and controls.

**Rendering ANSI colours or escape codes as HTML.** The answer is no, for the same reason. The app has no ANSI layer and
does not turn escape codes into HTML. Tool output is shown with native text and controls. If you need the raw terminal
output, copy it from the transcript, or run the command in Open Terminal Here.
