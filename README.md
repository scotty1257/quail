# quail

A terminal harness for local LLMs, built for one Mac: it runs Ornith-1.5-35B-A3B on llama.cpp's `llama-server` by default ([Ollama](https://ollama.com) and hosted models still work). It has four modes: ask questions, write code, work on documents and research, and talk to a personal assistant that remembers you.

```
╭──────────────────────────────────────────────────────╮
│     ╭╮    quail v0.4.0                               │
│    ▟◉▶    code · local/ornith-35b-gguf               │
│   ▟██▛    ~/repos/my-app                             │
│    ╹╹     shift+tab: auto mode · /help for commands  │
╰──────────────────────────────────────────────────────╯
```

## Install

quail is a personal tool built for one Apple-silicon Mac. It is not published to npm and there is no public release:
you build it from a clone. It runs on macOS only.

```sh
git clone https://github.com/scotty1257/quail.git
cd quail
npm install
npm run build
npm link          # puts `quail` on your PATH (undo with: npm unlink -g quail)
quail doctor      # checks Node, llama-server, the model file and your config
```

Requires Node 22.13+, llama.cpp and the model file (Xcode only if you build the Mac app):

```sh
brew install llama.cpp
uvx --from huggingface_hub hf download ornith-ai/Ornith-1.5-35B-A3B-GGUF Ornith-1.5-35B-Q4_K_M.gguf \
  --local-dir ~/models/ornith-35b-gguf
```

quail starts `llama-server` itself when it isn't running (see [Local server](#local-server-llama-server)).

## Use

| | |
|---|---|
| `quail` | Coding agent inside a git repo; personal assistant (memory, notes, todos, web) anywhere else |
| `quail code` / `quail chat` | Pick the coding agent or the personal assistant outright |
| `quail work [prompt]` | Documents and research in the current folder: notes, drafts, reports. quail reads, edits and creates files, runs commands (pandoc, git, a script) and reads the web. Edits and commands ask first, as in code mode; shift+tab turns auto mode on. It has no repo map, test checks or plan mode. `quail work -c` continues the newest work conversation here |
| `quail ask "…"` | One-shot answer. Pipe input in: `git diff \| quail ask "review this"` (up to 10 million characters). Piped text is never taken for your own words: it isn't remembered, searched for or read for `@` mentions |
| `quail today` | Morning briefing: calendar, Apple Reminders, todos, weather. It takes no words of its own |
| `quail schedule [add\|run\|rm]` | Have quail ask itself something at set times, such as `today` every weekday at 8 (see [Ask something at set times](#ask-something-at-set-times-quail-schedule)) |
| `quail mail [setup\|test\|remove]` | Connect your mail account, for the assistant that is still being built (see [Your mail account](#your-mail-account-quail-mail)) |
| `quail assistant [setup\|on\|off\|may\|did\|back 41\|…]` | What waits for your answer and what quail did, with Undo; set up the assistant that is still being built (see [What quail does by itself](#what-quail-does-by-itself-quail-assistant)) |
| `quail keep` | Do the assistant's work in this terminal while the Quail app is closed, until ctrl+c |
| `quail cmd "…"` | Suggest a shell command. It uses the first 8,000 characters of piped text. Better: the `??` widget (below) |
| `quail code --auto -p "…"` | Headless run for scripts, cron or git hooks. The answer goes to stdout, tool activity to stderr. Add `--output-format json` or `stream-json` for machine-readable output (`"estimated": true` in its usage marks token counts the provider didn't report). The prompt needs no quotes and may start with a dash, and piped text goes with it. In a `while read` loop or a git hook, add `< /dev/null`, or quail reads the loop's input |
| `quail code --worktree[=name]` | Work in an isolated git worktree on branch `quail/<name>` |
| `quail code --plan` | Start in plan mode: investigate read-only, then approve a plan |
| `quail trust` | Trust this project's settings, shell command templates, instructions, agents, skills and project-provided language servers |
| `quail eval` | Benchmark your models on quail's own tasks; `--suggest` recommends a model per mode from past runs |
| `quail bench …` | Measure cache reuse, prefill and task success (see [Fast on local hardware](#fast-on-local-hardware)) |
| `quail profile …` | Pin a model's build, template and server settings; refuse to run when they drift |
| `quail stats` | Cache reuse, prefill, reloads, which tools fail and why, and which call shapes quail repaired, and what hosted requests cost, per model, from local telemetry |
| `quail serve [--port <n>]` | Local HTTP API over the agent (server-sent events) |
| `quail -c` | Continue the newest conversation in this directory, in the mode it was last in (`quail code -c` / `quail chat -c` look in one mode only). `quail -r <id>` resumes a saved one by its id, or the start of it |
| `quail models` | List models and which role each one plays |
| `quail memory [list\|add\|rm]` | Manage what quail remembers |
| `quail settings` | Change settings with the arrow keys: models, approvals, interface, voice (the same page as `/settings`) |
| `quail config [list\|get\|set]` | Create the config file and print its path; `list`, `get <key>` and `set <key> <value>` read and change settings from a script (`quail config set maxSteps 60`) |
| `quail doctor` | Check the local server (or Ollama), your models, the config, MCP servers, git, the sandbox, the terminal and disk use |
| `quail sessions [list\|search\|rm\|prune]` | List, find, delete or prune saved sessions (prune keeps pinned ones); the list and the `/sessions` picker show one sentence about each, and typing in the picker matches it |

**In the app:** `/help`, `/code`, `/work`, `/chat`, `/model`, `/connect`, `/heavy [on|off]`, `/think [on|off|low|medium|high]`, `/auto [on|off]`, `/plan [on|off|show|clear]`, `/agents`, `/jobs`, `/permissions`, `/trust`, `/web`, `/retry`, `/edit [n]`, `/delete [n]`, `/fork [n]`, `/rewind`, `/undo`, `/diff [turn|git]`, `/clear`, `/compact`, `/context`, `/tune`, `/unload`, `/image`, `/perf`, `/resume`, `/sessions <search>`, `/rename <title>`, `/copy [code|<n>|list|html]`, `/output`, `/export [html] [path]`, `/view3d <path>`, `/mockup`, `/memory`, `/todos`, `/schedule`, `/assistant`, `/tell-me-when <what>`, `/say`, `/mcp`, `/doctor`, `/config`, `/settings`, `/exit`, plus your own commands.

`/export [path]` saves the conversation as Markdown; `/export html [path]` saves it as one self-contained web page you can send to someone (no scripts, nothing loaded from the network; tool calls are one line each, tool output and thinking are left out). `/copy html` copies the last answer as such a page. In quail web and the desktop app, every message has a small Copy button under it, with the time it was said, every answer has a Share menu beside that, and the conversation has one in the chat area's top corner (Copy as Markdown, Download Markdown, Download HTML, and Share… where the system can take a file); the desktop app's File menu has Export as Markdown… and Export as HTML…. Sharing a whole conversation waits for a running answer to finish, and a conversation whose page passes 1 MB can't be sent to the page whole: share one answer, or use `/export html <path>` in the terminal. A small ring beside the message box's Send button fills as the model's context does, green through amber to red, and its tip gives the tokens the last request used out of the window (`[context]` for the conversation's model); a tick marks where quail starts summarising, and it appears after a conversation's first reply.

**Math.** Answers that write math as `$…$`, `$$…$$`, `\(…\)` or `\[…\]` are typeset with KaTeX in quail web and the desktop app (its fonts are served by quail itself, nothing from the network), and drawn as Unicode in the terminal (`x^2` as x², `\frac{a+b}{2}` as (a+b)/2, `\alpha` as α). A dollar amount such as "$5 and $10" stays text; write `\$` for a literal dollar.

**Flowcharts.** A Mermaid flowchart in an answer (a ` ```mermaid ` block that starts with `flowchart` or `graph`) is drawn: as a picture in your light or dark colours in quail web and the desktop app, where a button shows its source and Copy copies it, and with box-drawing characters in the terminal. The terminal shows the source of a chart that is wider than the window, and says so, or that has more than 100 arrows. Other Mermaid diagrams, charts with a mistake and charts in a plan you are asked to approve show as code. Ask for one in your message: quail doesn't tell the model to draw them.

**Citations.** When an answer cites what a web search found as `[1]` or `[1, 3]`, each number links to that page: in quail web and the desktop app it opens in your browser (point at it for the page's title and site), and in the terminal it is a clickable link wherever links are on (`ui.links`).

- `/code`, `/work` and `/chat` move the conversation you're in to that mode (work mode is for documents and research in this folder; switching says when it turns plan mode off). Code mode reads, edits and runs things in this folder (asking before risky actions); chat mode is the personal assistant and has no file-editing tools. Messages, title, `--allow`/`--deny` rules, tools you answered "always" to, checkpoints, auto and think carry over; the model switches to that mode's default from `[models]` unless you picked one with `/model`, `/heavy` or `-m`. The status bar shows which mode you're in.
- Type `/` to list every command; ↑/↓ scroll the list, and typing filters it by name or description (`/key` finds `/connect`).
- `/retry` undoes the last turn (files included) and sends your message again. A file that `/export` wrote stays while you haven't changed it, here and with `/rewind`.
- `/edit [n]` puts a message you sent back in the prompt to change and send again; `/delete [n]` deletes a message, its answer and everything after it, once you say yes. With no number they take your last message; a number that names none lists the latest ones. Neither touches files: they say which files the dropped turns changed, and `/rewind` puts those back if you want. In quail web and the desktop app, the buttons under each of your messages do the same: Edit puts it back in the message box (Send replaces it and what follows, Cancel leaves it), Delete asks first and says how many messages go with it, and Retry runs the last one again.
- `/fork [n]` goes on in a copy of the conversation, up to message n and its answer, or all of it with no number. The
  numbers are those of `/edit` and `/delete`, and in quail web and the desktop app every answer has a Fork button. The
  original is untouched and `/resume` goes back to it, but both share one folder, so a file changed in one is changed for
  the other. `/retry` on a copied message starts from the files as they are: the checkpoints stay with the original.
- `/diff` shows what changed this session (in quail web and the Quail app it opens the Changes pane), `/diff turn` since the last turn began, `/diff git` against `HEAD`.
- `/context` opens a panel showing where the context goes: a grid of the usable budget, then the tokens and share of the system prompt, tool schemas, messages and added context, the free space and the compaction buffer, and the point where quail starts summarizing. Press enter on a row for its parts, largest first, and esc to go back. Press `s` to summarize the conversation now, as `/compact` does. In quail web and the desktop app, the ring by Send opens the same view, with a **Summarize now** button that says what it costs or why it has to wait.
- `/tune` shows and changes the current local model's own values: temperature, top-p, top-k, min-p, penalties, context window and prompt batch size, beside what its maker suggests. Press enter to change one, m to use the maker's, r to reset it, l to load the model again with a new window or batch size, and esc to close. See "Each model's own values" under Local server.
- `/unload` frees the memory of the model on this Mac, when another program needs it; your next message loads it again. See "Unload" under Local server.

**While the model reads.** A local model reads a long conversation before it answers. When that has taken two seconds and
has at least another to go, quail shows "Reading the conversation" with a bar and "11.3k of 18.4k tokens". Only
llama-server reports this. If a proxy in front of yours refuses the field it takes, set `return_progress = false` under
`[providers.<name>.body]`.

**A reply you haven't seen.** In quail web and the desktop app, a conversation with a new reply is bold with a dot, in the
sidebar and on the Conversations page, on every device, until you open it there or in the terminal. The answer to a
scheduled question gets one too.

**Quote part of an answer.** In quail web and the desktop app, select words in an answer and press **Quote** (or Tab, then
Enter). They go into the message box as `> ` lines after what is there. ⌘P and the app's right-click menu have it too. On
a touch screen there is no button.

**Long lines and tables.** In quail web and the desktop app, a code block has **Wrap** beside Copy when a line runs past
its edge, and a table has **Copy table**, which copies it as cells for Numbers or Excel. A cell that a spreadsheet would
run as a formula is copied as text, with a `'` in front.

**What an answer cost.** On OpenRouter, the line under an answer ends with what the whole turn cost, e.g. `$0.0042`:
its replies, also those that were dropped, its subagents, the heavy model's advice, pictures, and the summaries that made
room. "At least" means a provider didn't report part of it. Ctrl+O shows each request's cost, `/perf` the session's, and
`quail stats` each model's. Models on this Mac show nothing. Not counted: embeddings on a hosted model, what quail does
by itself after a turn (memories, the conversation's summary, your profile), `quail cmd`, `quail bench`, and what a web
search service charges.

**In the input box:**
- `@path` attaches a file, or a folder's listing, to your message, except on a quoted line (`> `), whose words aren't yours. Tab completes paths using fuzzy matching.
- `!cmd` runs a shell command yourself and adds its output to the conversation, so you can say "fix that" next.
- A long paste shows as `[pasted #1 · 120 lines]`; the full text is what gets sent.

**Correct quail while it works.** A message you send during a turn waits above the box and runs when quail is done. To
have it read sooner, press Enter again on the empty box, or **Send now** beside it in quail web and the desktop app. It
goes in once the current tool calls have finished, and quail carries on with the work in the light of it, on the same
model. If the row says "pause, then enter to send it now", wait a moment first: quail can't tell a quick second press from
a held key. The oldest waiting message goes first, ↑ takes the newest back to edit, and Esc still stops quail. Answer an
open approval first. A `!cmd` can't go in; it runs when quail is done. If the conversation or your message holds a secret
and the work is on a model at another provider, the conversation's own model carries on instead, and quail says why.

**Voice input.** Press `ctrl+t` in the prompt and speak; press `ctrl+t` or `enter` to stop. quail transcribes the recording on your machine with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and types the text in at the cursor, so you can fix it before sending; `esc` cancels. Nothing leaves your computer. To set it up on macOS:

```sh
brew install sox whisper-cpp
curl -fL --create-dirs -o ~/.local/share/quail/voice/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
```

ffmpeg works as the recorder too. The first time, macOS asks to let your terminal use the microphone (System Settings › Privacy & Security › Microphone), and `quail doctor` shows what is missing. Settings, under `[voice]`: `input` (false turns `ctrl+t` off), `recorder` (`auto` | `sox` | `ffmpeg`), `whisper` (the binary; empty finds `whisper-cli`), `model` (a ggml file; empty uses the path above), `language` (`"en"`, or `"auto"` with a multilingual model such as `ggml-base.bin`) and `maxSeconds` (60; recording stops itself).

To attach an image, drag it into the terminal, paste its path, or copy the image itself and press `ctrl+v` (macOS). This needs a model with vision, such as qwen3.5 or nemotron.

`/say` reads answers aloud with [Caramel-2](https://github.com/naklecha/caramel-2), a neural voice made on your machine (code blocks are skipped; `esc` or `/say stop` silences it). Set `speak = true` under `[voice]` to keep it on. Set it up once (about 2.4 GB) and install sox so each sentence plays as soon as it is made (without sox quail uses `afplay`):

```sh
mkdir -p ~/.local/share/quail/voice && git clone https://github.com/naklecha/caramel-2 ~/.local/share/quail/voice/caramel-2 && cd ~/.local/share/quail/voice/caramel-2 && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt && .venv/bin/hf download naklecha/caramel-2 config.json tokenizer.json model.safetensors vocoder.safetensors voices.safetensors --local-dir weights
```

Until the voice is there, quail reads with macOS `say`. Settings, under `[voice]`: `engine` (`caramel` | `say`), `name` (Caramel-2: `caramel-2-female` or `caramel-2-male`, default `caramel-2-female`; with `say`, a `say -v '?'` voice), `tone` (Caramel-2: `normal`, `thinking`, `happy`, `excited`, `serious` or `shout`), `bestOf` (Caramel-2 takes to make and keep the cleanest of, 1–4; 1 is one take, about twice as fast), `rate` (`say`: words per minute) and `ttsModel` (the Caramel-2 repo folder; empty uses the path above). `QUAIL_VOICE_DIR` moves the voice folder for both models.

**Talking in the Quail app and quail web.** When the engine can both transcribe (the whisper model above) and speak (Caramel-2), the message box shows a mic button and a Talk switch. Mic: tap to record, tap again or press Enter to put the words at the cursor, Esc to cancel. Talk: quail listens until you stop speaking, sends what you said, reads the answer aloud with the mic closed, then listens again; Esc or a tap on "Speaking" stops it, an approval pauses it, and it turns off after two minutes of silence. Answers to spoken messages are written for listening: short sentences, no tables or code unless you ask. On Home, Talk opens a new conversation in the mode and project you picked and starts listening there. Settings ▸ Voice ▸ Read answers aloud on this device speaks every finished answer there. The audio goes only to your quail engine, which transcribes and speaks on its own machine. Caramel-2 needs Apple Silicon, so quail web in its Linux container has no voice and shows none of these controls. `quail web` logs at startup whether voice is on and, if not, what is missing; `[voice] input = false` turns the controls off.

**Keys:**
- `enter` sends.
- `shift+enter`, `alt+enter`, `ctrl+j` or a trailing `\` adds a new line.
- `esc` interrupts a reply. When quail is idle, `esc esc` clears the input (`↑` brings it back).
- `ctrl+p` finds any action: type a few letters of what it does and press `enter`. Words from a conversation's title find that conversation, however old. What you were writing stays in the prompt, and an action that needs words, such as renaming the conversation, asks for them. It doesn't open over an approval.
- `ctrl+l` redraws the screen.
- `ctrl+g` opens the message in your editor (`$VISUAL` or `$EDITOR`) for long prompts; save and quit to bring it back.
- `ctrl+z` suspends quail to the shell like any terminal program; `fg` brings it back as it was.
- Long code blocks, thinking and tool output (diffs, written files) are folded in the transcript. `ctrl+o` expands or folds them all; `/output` shows the last tool's whole output. In code mode the fold is tighter: a finished tool call is one row with its summary (`● Edit src/math.js · +3 -1`), thoughts leave no row, and only a failed call keeps its detail, until you press `ctrl+o`.
- `shift+tab` cycles through ask first → auto → plan mode (code mode).
- `tab` completes slash commands and `@paths`. `↑`/`↓` choose from the list.
- `↑`/`↓` scroll through history (in quail web and the desktop app, `↑` in an empty message box brings back the messages you sent in this conversation), and `ctrl+r` searches it (`ctrl+r` again for older matches, `enter` to use, `esc` to cancel). History is kept across sessions.
- Scroll the transcript from the keyboard: `option+↑`/`option+↓` or `shift+↑`/`shift+↓` (3 lines), `PgUp`/`PgDn` (a page; `fn+↑`/`fn+↓` on a Mac). `shift+PgUp`/`ctrl+Home` jump to the top, and `shift+PgDn`, `ctrl+End` or `enter` back to the bottom. The mouse selects text as usual; set `mouse = true` under `[ui]` to scroll with the wheel too (then hold `Option` or `Shift` while dragging to select).
- `ctrl+c` twice quits.

**Fullscreen:** quail fills the terminal like vim or htop, and the transcript scrolls above the input box. Text re-wraps when you resize the window. When you quit, the terminal comes back as it was. To print into your scrollback instead, run `quail --inline` or set `fullscreen = false` under `[ui]`. The colours are Covey's: warm brown-greys with a slate-blue accent (quail web has its own palette, Fjord). quail doesn't paint the terminal's background, so set your terminal profile's background to `#161411` (dark) or `#e5e1db` (light) to match. On a light terminal background quail switches to a darker version of the palette by itself (it asks the terminal, or reads `COLORFGBG`); set `background = "light"` or `"dark"` under `[ui]` to choose. With a screen reader, start quail with `INK_SCREEN_READER=true`: the header art, the egg and the spinner and twinkle frames are left out, and the header is plain text.

### Code mode and auto mode

Code mode can read, search, edit and write files and run commands. Reading is allowed without asking, except for what is private (listed under auto mode). Edits and commands show a diff or the command first and wait for your OK. You can approve each one, approve it for the rest of the session (for a command, only commands like it, such as `npm test`; for edits, every edit), edit a command before it runs (`e`), or decline and tell quail what to do instead. A long diff scrolls inside the dialog (`PgUp`/`PgDn`).

**Auto mode** (`shift+tab`, `/auto` or `--auto`) approves edits and commands automatically. Some things still ask first, even in auto mode:
- `rm -rf` and `rm -f`, unless every path is a plain name inside the project that `/rewind` can bring back (or a build folder such as `node_modules` or `dist`). Gitignored files, databases and logs, files made or changed since the turn started (quail's own included; a file only touched or saved with the same contents counts as unchanged, one made executable or no longer executable as changed), files in a folder that is or was a git repository of its own, globs, and any delete with `checkpoints = false` still ask. Scratch files in `/tmp` or your temp folder don't ask when each is a single file named in full and nothing earlier on the line moves or makes files (`rm -f /tmp/check.swift`); folders and links there still ask.
- `sudo`
- `git push`, `git reset --hard`, and other destructive git commands
- piping `curl` into a shell
- `kill`, `pkill` and `killall` (`kill -0`, which only checks that a process is running, doesn't ask)
- system commands such as `launchctl`, `diskutil` and `shutdown` (`launchctl list` and the other launchctl commands that only print don't ask)
- writes outside the project, and to quail's own `config.toml` wherever it is
- reading what is private: your messages, mail, browsing data, contacts, calendars, reminders, notes and call history, and quail's own database and records. An allow rule doesn't change that
- the first call after one that the model wrote as text and that didn't run. A headless `--auto` run stops there; open the conversation with `quail -c` and allow one such call to go on
- `fetch_url` to this machine or your local network (localhost, private and link-local addresses, `.local` names)

In auto mode, commands quail approves on its own run in a **macOS sandbox** (`sandbox-exec`). They can write only inside the project, temp folders and package caches. Network access stays on so installs work. They can't open what is private (the list above) or write to quail's `config.toml` either, so a script that names none of it doesn't get there. Commands that only read, which run unasked in every mode, are kept from what is private too; when a total or a list (`du`, `git status`) is without it, the model is told to say so. `sandbox = false` in config.toml turns both off. If the sandbox blocks a command (it tried to write somewhere else, say `npm install -g`), quail asks whether to run it again without the sandbox: once, or, for a package-manager install with plain package names (`npm install -g node-gyp`, `brew install jq`), for every command starting the same way this session. When the command was kept from something private, or may have been, the question says so (with the line of its output that quail can't place), a yes holds for that one time, and the conversation counts as having read a secret. The question also says when the command was kept from changing something that quail can't place; that yes holds for one time too. Deny rules, hooks and the network-after-secrets check still apply, and headless runs never rerun. Command output also carries short hints for common setup snags: npm install scripts that need approving, `npx` refusing to install, pip's externally-managed environment, and a missing tool's Homebrew formula.

**Checkpoints.** quail snapshots the project before every code or work turn into a private git repo. Your own `.git` is never touched. `/rewind` restores the files *and* the conversation to before any turn, and deletes files created since then (a file that was already on disk at that checkpoint but not in it, such as one git could not add or an ignore rule covered, is kept and named); it then lists every file it deleted and the first 15 it restored. `/undo` reverts just the last edit, `/retry` rewinds the last turn and runs it again, and `/diff` shows what changed. If a file changed outside quail since (in your editor, by a formatter or git), `/undo` and `/rewind` show a diff of what would be lost and ask: Cancel (the default), Overwrite, or for `/rewind`, rewind but keep those files. `/retry` won't overwrite such changes and points you to `/rewind`. A file you save while a turn is running counts as yours too, even if quail edits it again afterwards: only what quail's own tool calls changed is restored without asking. (A file saved while a command or subagent is running can't be told apart from what the command did, so it counts as quail's.) Files your `.gitignore` covers are left out of snapshots, except ones quail's file tools (`write_file`, `edit_file`) wrote, up to 50 MB each; ignored files a command changes (build output, caches) are never restored. Snapshots are full copies of those files, kept in `~/.local/share/quail/checkpoints/` (readable only by you): a secret file in a snapshot, such as a `.env` your `.gitignore` misses or one quail wrote, stays there after you delete or rotate it in the project, until `checkpointDays` removes that project's checkpoints (30 days without use by default; set `checkpoints = false` to keep none).

**The heavy model helps.** If the small model keeps failing within one turn (tool errors, failing commands, repeated calls, empty replies), quail asks `models.heavy` for advice: it sends your request, the last few steps and what went wrong (at most 8,000 tokens), adds the answer to the conversation, and your model carries on. If it fails again in the same turn, quail hands the turn to the heavy model, then switches back for the next turn. A loop (the same call or the same output again and again) asks at once. Set how many failures it takes with `escalateAfter`, and `escalation = "handover"` to skip the advice and hand over straight away. A conversation that read a secret is not sent to a hosted heavy model at another provider unless `[permissions] askNetworkAfterSecrets = false`. Use `/heavy` to switch manually.

**Plan mode** (`shift+tab` twice, `/plan` or `--plan`) is read-only. quail investigates, then shows you a numbered plan. You can approve it and let quail edit freely, approve it but still review each edit, or send it back with changes. Small models often write the plan as plain text instead of calling the tool; quail treats a numbered list as the proposed plan either way.

In quail web and the desktop app, a **Plan first** switch sits beside Auto-approve in code conversations, and `shift+tab` in the message box cycles ask first → auto → plan as in the terminal (ask first ↔ auto in work mode). Turning plan on turns auto off, and the reverse.

**How much the model thinks.** `/think off|low|medium|high` sets it for the conversation's model and saves it under `[thinking.models]` in config.toml, so that model starts there next time and `/model` brings its level back when you switch to it. `/think on` goes back to the model's starting level and a bare `/think` toggles; `--think` and `--no-think` turn it on or off for one run. Each model offers only what it can take: llama-server models take all four (low and medium cap the reasoning at 1,024 and 4,096 tokens; high has no cap of its own), OpenRouter models that reason take an effort, a model that always reasons has no off, and models that only switch thinking on or off show off and on (other OpenAI-compatible providers, such as `mlx` or `nvidia`, are sent no thinking setting at all, so it changes nothing there). A model with nothing saved starts from `[think]` for the mode: off, or high on a local model and medium on a hosted one. In quail web and the desktop app the **Thinking** menu next to the model button does the same.

**The plan tool.** For tasks with three or more steps, the model writes a plan and ticks steps off. quail shows the plan back to the model on every step (it isn't saved into the conversation), so a small model doesn't lose track. Progress appears in the status line (`▤ 2/5`) and above the input while quail works.

**Questions.** When a choice is your preference and the project doesn't answer it (which backend, which font), the model can ask instead of guessing. The `ask_user` tool puts one question with 2 to 4 options, the model's recommendation first, and waits for you, in auto mode too:

```
 Which backend should the app use?
 ❯ 1. SQLite: one file, no server to run
   2. Postgres: needs a server, better for many users
   3. Flat JSON files: simplest, slow past a few thousand rows
   4. Something else (type your answer)
 ↑↓ or 1–4 to pick · enter · esc to skip
```

Pick with the arrows and enter, or a digit. "Something else" opens a box to type your own answer. Esc skips the question: the model is told nobody answered, picks for itself and says what it chose. Ctrl+C stops the turn instead. Afterwards the transcript keeps the question with your answer (`Ask Which backend should the app use? → SQLite: one file, no server to run`). In quail web and the desktop app the question is a card with a button for each option, Something else and Skip; Cmd/Ctrl+Enter, Escape and the app's Allow Once never answer it. The tool is in code, work and chat mode; subagents can't ask, and a run with nobody there (`-p`, the eval harness) tells the model to choose for itself.

When several answers can apply (which features, which sections), the model can let you tick more than one:

```
 Which features should the app have?
 ❯ 1. [x] Search
   2. [ ] Dark mode
   3. [x] Export to CSV
   4. [ ] Something else (type your answer)
 ↑↓ to move · space or 1–4 to tick · enter to send · esc to skip
```

Space or a digit ticks and unticks, and enter sends once something is ticked. "Something else" adds your own words to what you ticked. In quail web and the desktop app the card has checkboxes, then Send and Skip.

**Subagents.** The `task` tool gives a job to an agent that works in its own fresh context and returns only a short report. A codebase search can fill a 16k context in a few calls, and this keeps it small. The built-in agents are:
- `explore`: read-only search that answers with `path:line` locations.
- `general`: can edit and run commands, with the same approvals and sandbox as the main session.

To add your own agent, put a Markdown file in `~/.config/quail/agents/` or `.quail/agents/`. The file body is the agent's prompt. Frontmatter sets the rest:

```markdown
---
description: Reviews a diff for bugs
tools: read_file, grep, run_command
model: gpt-oss:20b
---
You are a careful reviewer. …
```

`tools` lists what the agent may use; without it an agent gets the read-only tools. `disallowedTools` takes tools away from the ones listed, or from the read-only ones. If quail can't read one of these lists, the agent gets no tools, and `/agents` says what is wrong.

Subagents use the session's current model, so nothing has to swap in. To use a different one, set `models.agent` or `model:` in the agent file; `think:` there sets its thinking and takes `true`, `false`, `low`, `medium` or `high`.

A project's own agents (`.quail/agents/`) load only once you `/trust` the project, and changing one needs `/trust` again: until then a cloned repository can't replace `explore` or `general` with its own prompt, tools or model, and its agents don't appear in `/agents`.

**A big model directing a small one.** Point `models.agent` at a small, fast model and the main model plans while the small one does the legwork. The `task` tool then tells the main model that its subagents are smaller: give them narrow, concrete jobs, split big jobs into several, check what comes back. Each subagent's line in the transcript shows which model ran it. Both models have to fit in GPU memory together, or Ollama swaps them on every handoff, so give each one a context that fits:

```toml
[models]
code  = "gpt-oss:20b"
agent = "hf.co/saidutta69/lfm2.5-2.6b-fable5-coding-agent-heretic:Q4_K_M"
fast  = "hf.co/saidutta69/lfm2.5-2.6b-fable5-coding-agent-heretic:Q4_K_M"   # titles, summaries, grounding

[context]
"gpt-oss:20b" = 32768
"hf.co/saidutta69/lfm2.5-2.6b-fable5-coding-agent-heretic:Q4_K_M" = 32768
```

**Background commands.** `run_command background=true` starts dev servers and watchers without blocking the turn. The model reads their output and stops them with the `jobs` tool. You can do the same with `/jobs`, `/jobs <n>` and `/jobs kill <n>`. When a background job ends, the model is told on its next step. Jobs are stopped when quail exits.

**Worktrees.** `quail code --worktree` (or `--worktree=name`) creates `.quail/worktrees/<name>` on branch `quail/<name>` and works there, so your checkout is never touched. With `-c` it goes on with the project's last code conversation. That folder is added to `.git/info/exclude`. On exit, a worktree with no changes is removed. One with changes or commits is kept, and quail prints how to merge or discard it.

**Fresh git status.** The code-mode system prompt never changes during a session, and is the same in every project, so the model server can keep reusing it from its cache. The project's details (working directory, test command, instructions, file list, repo map) come with your first message, and again after compaction; the current branch, `git status` and the files created or deleted since are sent with later messages, only when they've changed.

### Permissions, checks and hooks

All three go in `~/.config/quail/config.toml`, or per project in `.quail/settings.toml`. A project's settings file
takes the same `[permissions]` and `[[hooks]]` keys, and from `[checks]` only `afterEdit`, `verify` and `maxRounds`:

```toml
[permissions]                 # deny > ask > allow
allow = ["run_command(npm test*)", "edit_file(src/**)"]
deny  = ["run_command(git push*)", "read_file(.env*)"]
ask   = ["write_file"]

[checks]
afterEdit = "npx tsc --noEmit"  # after every edit; failures are appended to the edit result
verify    = "npm test"          # before a turn that changed files may finish
maxRounds = 2                   # how many times verify can send the model back to fix things

[[hooks]]
event   = "PostToolUse"         # PreToolUse | PostToolUse | UserPromptSubmit | Stop
match   = "edit_file|write_file"
command = "npx prettier --write \"$QUAIL_FILE\""
```

- **Rules** are `tool` or `tool(pattern)`. For files, the pattern is a glob on the project-relative path. For `run_command` it's the command, and a compound command (`a && b`) is allowed only if every part matches. For `fetch_url` it's the URL as it will be requested (no user info or `#fragment`): `*` stays within the host or one path segment and `**` spans segments, so `fetch_url(https://*.example.com/**)` allows that domain and nothing else. A pattern works only on a tool that has something to match; for an MCP tool that is its `path`. Commands with `$(…)`, backticks or redirects are never allowed automatically. When quail asks for approval, "always allow … in this project" saves a narrow rule such as `run_command(npm run*)`. Dangerous commands still ask.
- **Checks** are how quail verifies the model's work. If `afterEdit` fails, the errors go back right away. If `verify` fails, the model can't finish: it gets the failure output and has to fix it, up to `maxRounds` times.
- **Hooks** run for the tools their `match` names. It's a regular expression on the whole tool name (`edit_file|write_file`, or `github_.*` for the tools of an MCP server named `github`), not a glob, and an invalid one makes the hook run for every tool. `timeout` is how many seconds a hook may run, a number above 0 (default 60). Hooks get event JSON on stdin and `QUAIL_EVENT`, `QUAIL_SESSION_ID`, `QUAIL_TOOL`, `QUAIL_FILE`, `QUAIL_COMMAND` and `QUAIL_PROJECT_DIR` as environment variables, on top of quail's whole environment: like a command you type, a hook sees every variable exported in your shell, API keys and tokens included. That is why a project's hooks wait for `/trust`; checks (`afterEdit`, `verify`) run the same way. What the exit code does:
  - **0:** for `UserPromptSubmit`, stdout is added to the prompt.
  - **2:** the hook blocks the action. A `PreToolUse` hook stops the call, a `PostToolUse` hook sends its stderr to the model as feedback, and a `Stop` hook makes the model keep going.
  - **Anything else:** quail shows you a warning and carries on.
  - **`failClosed = true`** on a `PreToolUse` hook that guards something (a security check, say): if the hook can't start, times out, is killed or exits with anything but 0 or 2, the call is blocked instead of run, and quail tells you which hook failed. It has no effect on other events.

- **Network after secrets:** once a conversation has read a secret location (what is private, such as your mail, is one) or a `.env` file, printed environment variables, or looked at the screen (through a tool, a command, an `@` attachment, a `!` command or a subagent), every call that can send data out asks first, even in auto mode and under an allow rule: network tools, all MCP tools, and commands such as `curl`, `ssh`, `git push`, `npm install`, `open` and `osascript`. Builds, tests and scripts (`swift build`, `make`, `node x.js`, `npm run …`) still run unasked where they would before (auto mode, an allow rule, "don't ask again"), but in the macOS sandbox with the network off (no `open` or `osascript` either; and no localhost when a local model server such as Ollama is configured); a failed run says so and how to allow it. In ask-first mode they ask, saying why. Without the sandbox, they ask and checks are skipped. Deny rules still deny, `quail -p --auto` refuses those calls and prints why, and the conversation stays that way until `/clear` or a new session, including after a resume. An ordinary file outside the project does not do this: only a call that itself reads one and can send it asks, and the system temp folders don't count as outside. A command that goes through a whole folder outside the project (`grep -r`, `cp -R`, a script run there) does count when the folder holds a secret, or when quail can't look through it, such as your home folder. Set `askNetworkAfterSecrets = false` under `[permissions]` in your config to turn it off; a project's `.quail/settings.toml` can't. Once quail has looked something up in Reminders or Calendar, those calls ask too, whatever that setting says, and so they do after a briefing with your calendar in it; only a short look-up (a web search, the weather) and an address you typed or a search found still run unasked, and with `calendar = false` under `[share]` they ask as well.

- **What you don't share:** with `calendar = false` under `[share]`, no hosted model gets what quail looks up in Reminders and Calendar. A hosted model is told that it was left out, and today's briefing has your calendar and reminders only on a model on this Mac. A conversation that has looked something up there on a local model sends nothing more once you move it to a hosted one, and says so: go back to a model on this Mac, share your calendar, or `/clear`. Custom commands and subagents with a hosted model run on the conversation's own then, and a hosted heavy or fast model gets none of it, so with a hosted fast model there is no saved summary and nothing is picked up for memory. It asks before it saves a memory or a note, which any later conversation can read, and `/clear` also puts away its mockups and 3D part, which `/resume` brings back.

- **Trust:** a project's `.quail/settings.toml` can run commands, so its hooks, checks and allow rules only apply after you run `/trust` or `quail trust`. Trust belongs to this project directory and the files' exact contents, so changing one means you have to trust it again. Trust also covers the project's own language servers, by their contents, and applies only in the checkout you trusted and its git worktrees. Hooks and checks are trusted as written; the scripts they call aren't checked again when they change. Its deny and ask rules always apply.
- **Trust at startup:** when you start a chat, code or work session at a terminal in a project that wants any of this, quail lists what it wants and asks: **Not now** (the default; esc picks it) or **Trust this project**, which turns everything on for this session, project instructions and agents included, without a restart. Keys typed before the question appears don't answer it, and Ctrl+C quits. `quail ask`, `quail today` and `-p` runs never ask; `/trust` and `quail trust` work any time.

### Status line

In fullscreen (the default) the header card at the start of the transcript has a speckled quail egg that spins in 3D while the card is in view; inline mode shows it still. A title bar at the top shows the conversation's title, the folder and the git branch with its count of changed files. The status bar under the input has two rows: the mode and approval badge, the model, thinking, web grounding, how full the context is and the speed; then cache reuse, the last turn's time, tokens used this session, plan progress, what waits for you in `/assistant` when the assistant is on (`2 waiting`), background jobs and warnings (`▲ /trust`, `⚿ net asks` after the conversation read a secret).

The status line shows:
- the permission mode (ask first, auto or plan)
- the git branch, or the worktree's branch
- the model and how much it thinks (`✻ think low`, `✻ think`, `no think`)
- plan progress and running background jobs
- tokens/s and how full the context is

Set `statusLine = "some command"` to show your own text on the right. The command gets the session as JSON on stdin.

### Scriptable output

`-p` with `--output-format json` prints a single object at the end: `result`, `is_error`, `session_id`, `model`, `tool_calls`, `usage`, `duration_ms`, and when there are any, `error`, `skipped` (the calls it couldn't run without you) and `plan`.

Each entry of `tool_calls`, and each `tool_end` event below, has `is_error`, and `warning: true` when the call did its job but a check after it failed (an edit that left compiler errors). A `notice` event has `tone: "info"` when it only reports a routine step quail took on its own; without it, a notice is a warning.

`--output-format stream-json` prints one JSON event per line as things happen (`start`, `thinking`, `text`, `assistant`, `tool_start`, `tool_progress`, `tool_end`, `plan`, `mode`, `escalated`, `compacted`, `spent`, `notice`), then a final `result` line.

`usage.cost_usd` is what the run cost in US$, left out when no provider reported a cost. `usage.cost_incomplete: true` means
a hosted request's cost is unknown, so the real cost may be higher. In `stream-json`, a `spent` event gives the cost of
what belongs to no reply, in the same two fields; its `on` is `subagents`, `advice`, `search_decision`, `pictures`,
`memory`, `summaries` or `dropped`.

`--allow` and `--deny` add permission rules for a single run:

```sh
quail code -p "run the tests and fix failures" --allow "run_command(npm test*)" --allow "edit_file(src/**)" --output-format json
```

quail doesn't start with a `--deny` rule it can't use, and `--deny` wins when a rule is in both. A flag that takes one value is refused when it is given twice.

The exit code is 0 on success, 1 on an error, and 2 if a call was skipped because it needed approval.

quail also includes a **code map** in its context: the project's definitions with their signatures, most-used files first, so the model knows where things are without reading everything (the repo map under [Code intelligence](#code-intelligence)).

quail also reads `QUAIL.md`, `AGENTS.md`, `CLAUDE.md` and `.quail/instructions.md` from the project root as project instructions, once you `/trust` the project: they steer the model as much as a skill does, so a cloned repository's instructions stay out of the prompt until you have read them, and changing one needs `/trust` again. A file a `deny` rule covers for `read_file` is never included.

### Assistant mode

Assistant mode has memory, notes, todos, **Apple Reminders** and **Calendar**. "Remind me at 5pm to call mom" creates a real reminder that syncs to your phone.

On the Mac, "make a note that the boiler code is 4412" adds a note to Apple's **Notes app**, in your default folder. quail shows you the note and asks first. It keeps its own copy so it can find the note later without reading the rest of your notes: a change you make in the Notes app doesn't reach that copy, and deleting a note through quail removes only the copy. The first time, macOS asks whether quail may control Notes; you can change the answer in System Settings → Privacy & Security → Automation.

On the Mac, quail also reads and adds events in the **Calendar app**. Ask "what's on Thursday?" or "what's on for the next
two weeks?" (up to 31 days at once), or say "add lunch with Sam on Friday at 12:30 for 90 minutes". Without a length an
event lasts an hour, and with a date alone it is all day. quail shows you the event and asks before adding it, to the
first calendar that can be changed, and never in the past. Calendar doesn't say which date of a repeating event you moved,
so quail may list both times and say that one may have been moved. The first time, macOS asks for permission; if you said
no, turn it on in System Settings → Privacy & Security, under Automation and Calendars. quail web has no Calendar.

With `assistant.on = true`, a new conversation can do more in both apps: tick off a reminder, move an event, add notes to
either, give an event a place, and use a list or a calendar you name ("put milk on the list Groceries"). quail asks each
time before it ticks off, moves or writes in a place you named, whatever you allowed before. It doesn't move an event that
repeats, has guests or is in a calendar you can't change. This is new, so look in the app the first times.

What quail did in Reminders, Calendar and Notes can be taken back, with the assistant off too. In the terminal its line
ends in `undo: /assistant back 41`; type that, or `quail assistant back 41` in a shell. Undo leaves alone what you have
changed since. It can't take back a tick on a reminder that repeats, because Reminders has made the next one by then.

With `assistant.on = true` quail can also follow both apps by itself, for the assistant that is still being built: it says
nothing about them yet. `sources.calendar` has it ask Calendar every 5 minutes for the next 60 days, and `sources.reminders`
has it ask Reminders for the open ones, for as long as the Quail app or `quail keep` in a terminal is open. The two apps
may open by themselves for that. What they answer is kept in quail's database on your Mac. The first time, macOS asks for
the permissions named above. If you have set `location`, quail also gets the weather there every 3 hours, and within 5
minutes after you change it. That has no switch of its own.

quail remembers lasting things you tell it about yourself (who you are, a standing preference such as "I prefer metric units", a relationship, a routine, a goal, a long-running project) and anything you ask it to remember ("remember that the bins go out on Thursdays"), and brings them into every new chat. It does not remember questions you ask, facts it looks up, the task at hand, or anything it said itself. In code, work and ask mode it saves only what you ask it to remember. It saves as you talk, without asking, and says so in one line ("Remembered 1 thing about you", or "Updated…" when a fact replaced an older one); `/memory undo` takes the last change back, and `/memory undo #12` the last change to memory 12 (in a shell, `quail memory undo 12`). Set `memory.capture = "ask"` under `[memory]` to review them when a chat ends instead, or `"off"`. quail checks new facts against old ones: a duplicate is skipped, and an update replaces the old fact ("moved to Lisbon" replaces "lives in Porto"). Memory recalls by keyword; with `models.embed` set it also searches by meaning.

Each memory has a kind (identity, preference, relationship, routine, goal, project, fact) and the people it mentions. `/memory` lists them by kind; `/memory edit <id> <text>`, `forget <id>`, `history <id>`, `undo`, `people` and `profile` look after them, and `quail memory export` writes the whole journal, which `quail memory import <path>` reads back. quail also keeps a short summary of each longer conversation, so "what did we decide about the trip?" finds it, and a short profile of you that rides with every message. `/memory profile rebuild` rebuilds the profile from what quail remembers; in quail web and the desktop app, the Rebuild button on the Memory page's Profile section does the same. Notes and todos live in the same local SQLite database (`~/.local/share/quail/quail.db`). Write free-form instructions for its personality in `~/.config/quail/persona.md`.

### quail in the browser: `quail web`

`quail web` serves the same engine to your browser: chat and code, approvals, conversations, projects (repositories
cloned onto the server), memory, settings and health. You sign in with a passkey; `quail web enroll`, run on the
server, prints a one-time link that adds a device, and `quail web token <device>` a token for a machine without a
browser. Try it on the Mac with `quail web --origin http://localhost:4318`; anywhere else the address must be https. Set
`web.origin` and `web.port` under `[web]`, or pass `--origin` and `--port`. docs/web/browser-contract.md lists what the browser does and what stays in the terminal. To choose the model, use the Model picker: it follows Mode and Project in the home page's composer, and in a conversation it opens from the model icon under the composer. The Thinking menu after it, in both places, sets how much that model thinks and is saved for the model. It opens as a menu at the button and lists every model quail can reach by a readable name with its id under it and its lab's logo beside it, the model in use first (In use) and then the loaded one (Loaded), each with its lab, local or remote, and price. Scrolling (or the arrow keys) loads more rows as you near the end, so every model is in reach; opening it rereads OpenRouter's catalogue when the copy quail has is more than 10 minutes old, so new models show up on their own. It narrows by typing, by Local or Remote, by lab, and by cost (Free, input under $1/M, input under $5/M). The model you pick, on Home or in a conversation, is the one every new conversation opens on, in any mode and after a restart, until you pick another (kept in this browser; Home falls back to the mode's default if the model is no longer offered). Escape or a click outside closes it. Typing `/model` still gives a plain list, which closes the same way, and `/model save` keeps the choice for that mode. In a conversation the composer's footer also holds the mode icon, the Thinking menu (how much the model thinks, from its icon, where one to three filled dots show the level), an Auto-approve switch (auto mode), a Plan first switch in code conversations, and the context meter, and messages you send while quail works wait above the box under "Queued", where a click edits one and ✕ removes it. The box floats over the transcript on frosted glass (solid with Reduce Transparency), says "Message Quail" with `/` and `@` key caps when it is empty, and a "Jump to latest" pill shows above it when you scroll back. Code you type between ``` fences shows as code while you type (the whole box turns monospace while it holds a fence); inside a block Enter adds a line, Tab and Shift+Tab indent and outdent, Escape then Tab leaves the box, and Command+Enter (Ctrl+Enter) sends from anywhere in the box, or allows once while an approval waits. A multi-line paste that looks like code is put in a fence.

The page is built on Meta's Astryx design system in quail's own look, Fjord: cool teal-greys, deep in the dark theme, a plum accent and the terminal's pixel quail, with hairlines instead of shadows. The mode adds a color: Send, the message box's edge when you Tab into it, the mode's icon and the line above a later exchange are plum in Chat, orange in Code, green in Work and gold in Ask, and a recent conversation has a dot in its mode's color. Each page has its own color in the sidebar and beside its title. Everything has rounded corners, controls included. Each of quail's turns sits on a faint tint, its tool steps on a timeline with an icon for each kind, each new exchange starts with a divider showing its time, and code blocks number their lines (Copy never takes the numbers). The top bar names a conversation as a path: its project folder, a slash and its title. While quail works, the egg in the busy line speckles in and the sidebar's quail pecks; a turn that ran a tool and took longer than 20 seconds ends with the egg hatching. A pending approval waits on top of the message box, joined to it, until you answer it. It asks a plain question over the command or change, set as code, and a row of buttons answers it: Allow once (⌘↩, Ctrl+Enter off a Mac), Always allow (for this session), Edit first and No (Esc), with More for always allowing in this project and telling Quail what to do instead. Point at a button for the terminal's exact words for what it grants; on a phone a line under the row says what Always allow grants. Reduce Motion stills all of it.
The home page is a start screen: pick Chat, Code, Work or Ask in the composer (Code and Work also offer a project), type your first message and
press Enter; the + at the left of the box attaches an image. Press an attached image to open it: you can zoom, highlight, write on, black out and crop it before you send it. What you see is what is sent (a black-out is solid black in the image itself); a photo is saved as a JPEG, and a screenshot too large for a PNG shows its slightly wider black-outs before you send it. Home greets you with a different line each visit, and the quail there chirps when you point at it or press it. Behind it is a pixel meadow, with a sun in the light theme and a moon in the dark; Settings, Appearance, Home background turns it off. Projects shows a card for each project (a cloned repository in the browser, a folder you opened in the desktop app): its own quail egg, git branch, how many files changed, its latest three conversations, and New conversation. Search finds a project by its name, path or branch, or by the title of any conversation in it, and chips show only code or work projects. A card's ⋯ menu opens it in the other mode, lists all its conversations, pins it to the top, and forgets it (in the browser, removes the clone). Press a card's egg, or Customize egg… in the menu, to choose its shell, markings and pattern, or let Surprise me pick; Use automatic egg goes back to the one quail draws. The app and quail web each keep their own. On a wide window in the browser the sidebar is a rail of icons: New, Conversations, Projects and Extensions, with the account (sign out) and the gear (Settings, Memory and Health) at its foot. Conversations opens your latest conversations over the chat, by day, pinned ones first, with a link to all of them. The Quail app's sidebar is the full one: the same pages named beside their icons, with your latest conversations listed under them. On a phone the menu's drawer lists them, and in the drawer and the Quail app's sidebar a click on the first day label folds the list. Each one's ⋯ menu (shown when you point at it) is the Conversations page's own: rename it in place, pin it, continue it, preview it or delete it. In chat, ask and code, what quail did on the way to an answer (searches, pages read, edits, commands, thoughts) folds into one line such as "Searched the web 3 times, read 2 pages", or "Edited 2 files, ran 1 command" in code, with a chip for each file it changed under the line; open the line to see every step. A step that failed is counted on the line in red. Work conversations show each step on its own row, and fold a run of three or more tool calls into one line. The Conversations page lists every saved conversation under the day it was last active (or, with Group by, under its project), pinned ones first, with a sentence about each. One search box (press / to reach it) searches titles and messages and shows the line it found; mode chips and a project selector narrow the list. A row's ⋯ menu pins it, renames it in place, continues it, previews it in a panel beside the list (↑ and ↓ move, Esc closes) and, last, deletes it; ticking rows (or Select all) deletes several at once. A conversation that is open is not deleted. The browser remembers the filters and the grouping. On a phone, open the
menu. It follows your device's light or dark setting by default and changes with it; choose Light or Dark under Settings, Appearance, Theme to fix it. Under it, Light theme and Dark theme choose the colours for each: Fjord (quail's own) or GitHub for both; One Light, Ayu Light, Catppuccin Latte, Solarized Light, Gruvbox Light, Rosé Pine Dawn and Everforest Light; Everforest Dark, One Dark, Catppuccin Mocha, Dracula, Nord, Tokyo Night and Gruvbox Dark. Some of a theme's published colours are moved a little so the words in them stay readable. The interface and the conversation are set in SF Pro, the system face; Literata for titles and JetBrains Mono for code ship with quail, so nothing is fetched from another site. The choice is kept in that browser and does not change the terminal's `ui.background`. Settings lists its sections beside the form (a selector above it on a phone), has a search box that finds a setting by name, config key or description, and lets you fold a section from its heading; folds are kept in that browser.

To run it on Fly.io with a remote model, follow docs/web/deploy.md: the image keeps everything on one volume, and in
the cloud `quail doctor` checks the volume, the address and the passkeys.

**One memory.** `quail remote login https://your.address` links this Mac to quail web: it prints a link, you approve
it in a signed-in browser (check the six letters match), and the token is kept in `credentials.json`. Memory then
syncs when the terminal starts, after each capture and on `/memory sync`; `quail remote status` syncs and reports,
`quail remote logout` forgets the token. The cloud is home: when both sides changed one memory, the later change
wins on both and the earlier stays in its history. Changes made offline wait and go at the next sync. The address is
`memory.remote`; with it unset, memory stays on the Mac.

### Web and grounding

`fetch_url` works without any setup, and so does web search: with nothing configured, `web_search` uses DuckDuckGo's
lite page. For better results set one of these (`quail setup search` explains each and tests it); the first one found is used:
- a TinyFish key (TinyFish's search API; its free plan allows 12,000 searches a day, reset at 00:00 UTC)
- `OLLAMA_API_KEY` (Ollama's web search)
- `BRAVE_API_KEY`
- `FIRECRAWL_API_KEY`
- a SearXNG instance set as `web.searxngUrl` in the config

For TinyFish, create a key on the API keys page at https://agent.tinyfish.ai, then run `quail setup tinyfish` and
paste it. quail checks the key with one search and saves it to credentials.json, readable only by you;
`quail setup tinyfish --remove` forgets it. `TINYFISH_API_KEY` in your environment works too, and wins over a saved key.

To pick one outright, set `provider` under `[web]` to `tinyfish`, `ollama`, `brave`, `firecrawl`, `searxng` or
`duckduckgo`. Set `provider = "none"` to turn web search off.

`fetch_url` asks before reaching this machine or your local network, even in auto mode and with `autoApproveNetwork`
on: localhost, private, link-local and CGNAT addresses, single-label names, and names under `.local`, `.internal`,
`.home.arpa` and `.test`. A public page that redirects there, or a public name that resolves there, is refused; ask
for the local address directly to approve it. Redirects are followed for at most 5 hops.

Once search works, the model uses `web_search` and `fetch_url` itself when a question needs real-world facts, and cites what it read. In ask and chat mode, `/web` cycles through three settings:
- `auto` (the default): the model decides when to search.
- `always`: before each answer, quail plans a search from the words you typed (for a custom command, the line you typed) and reads the top pages, and the answer cites them as [1], [2]. Use this if your small model makes up facts instead of searching. A question about a market price or a company's figures is the exception: `quote` and `company` answer those, with no search first.
- `off`: no web search.

### Location: where you are, what's nearby, how to get there

In `ask` and `chat` modes quail can answer questions about where you are and where you're going, with four tools. None needs an API key:

| Tool | What it answers | Data |
| --- | --- | --- |
| `location` | Where am I? Where is X, what time is it there, how far away is it? | OpenStreetMap (Nominatim), Open-Meteo |
| `places` | Coffee, pharmacies, Thai food, EV chargers, parks… near you or near a place, with distance, address, hours, phone and website | OpenStreetMap (Nominatim, Overpass as a fallback) |
| `route` | Distance, travel time and turn-by-turn directions by car, bike or on foot; for a bike ride or a walk, how much you climb and descend | OpenStreetMap routing (OSRM), Open-Meteo |
| `weather` | Current conditions and up to 7 days of forecast, shown as a weather card (1 day for "what's the weather like", 3 for the next couple of days, 4 for the next few, 7 for next week), or the hours of part of a day ("this morning", "the rest of the day", "tomorrow afternoon") | Open-Meteo |

Your location comes from `location = "Town, State"` in the config if you set it (any address works). Otherwise quail uses an approximate, city-level location from your IP address (ipwho.is). quail web asks which town you mean instead, since its server's address says nothing about where you are. With `assistant.on = true` quail also sends the `location` you set to OpenStreetMap (Nominatim) and its position to Open-Meteo every 3 hours, for the weather; it never looks up your IP address for that. Units follow your system locale (miles and °F for en-US). Travel times assume normal speeds: there is no live traffic or public transit, and there are no ratings.

Places and routes are drawn on a map in the page (quail web and the desktop app): numbered markers, the route's line, and a legend with each place's distance and direction that opens it in Apple Maps. A turn shows one map: that of its newest search or route. A place found by `places` also shows its kind, address, today's hours (open them for the whole week), phone and website, as far as OpenStreetMap knows them; clicking a marker scrolls to its row. Hours quail can't put in words are shown as OpenStreetMap writes them, and it never says "open now", because the data misses holidays. Pan and zoom by dragging, with two fingers, Ctrl and the wheel, or the arrow and plus/minus keys. OpenStreetMap streets are drawn under it. The engine (quail web's server, or the desktop app) fetches the tiles from tile.openstreetmap.org, sends only signed-in browsers a tile, and keeps each one in `~/.local/share/quail/tiles` for seven days, so the page itself talks to no other site. If the tiles can't load, the places still show on a grid. In the terminal, a place or route result ends with an "Open in Maps" link.

In the page, a route's steps open under its map, each with an arrow for its turn and its distance: the first 25, with a line that says how much of a longer route is not listed. A bike or foot route also draws its elevation, with the climb and descent, which the terminal shows as a line ("↑ 240 m ↓ 180 m"). The heights come from Open-Meteo, which is sent up to 100 points along the route and nothing else. Over about 20 km those points are too far apart to see every hill, so the card says "at least". The heights include buildings (Open-Meteo puts Times Square at 135 m, and the street is at 16 m), so a route whose heights go steeply up and back down within a few hundred metres shows no climb. That leaves it out among towers, and on some steep hill walks too. If the heights can't load, the route shows without them.

A forecast is drawn as a weather card. In the page, quail's pixel quail stands out in today's weather (an umbrella in the rain, snow on its head, the moon at night), over the temperature now, the wind, sunrise and sunset, and a bar from the day's low to its high, colored by temperature; a longer forecast adds a row a day, every day's range on one scale. Ask about part of a day and a tile for each hour takes the place of the bar, with its icon, temperature and, from 20%, its chance of rain or snow: morning is 6 AM to noon, afternoon noon to 6 PM, evening and tonight 6 PM to midnight, and the rest of the day starts at the current hour, all in the place's own time. It moves only while it's on screen and holds still under Reduce Motion. The terminal draws the same icon in half-block characters, with a row a day, or a column an hour with a word for its weather.

### Results on cards

What a tool brings back is often easier to see than to read, so quail draws these results as cards, in the terminal and in the page (quail web and the desktop app):

| Result | The card |
| --- | --- |
| Rows from an MCP tool | A table. In the page, press a column's name to sort by it |
| A calculation | The sum typeset, with fractions and roots, beside its result |
| Formulas you ask a chat to graph | The curves on one pair of axes (see [Graphs](#graphs-of-formulas)) |
| A page `fetch_url` read | Its title and description, the site, its date and how long it takes to read |
| Todos, notes and memories | The list. In the page you can tick a todo off, or untick it, on the card |
| The time in another place | Both clocks and how far apart they are. Ask "what time is it in Tokyo?" |
| `grep` and `code_nav` | The matches by file, with the matched text marked |
| A command's compiler errors and warnings, and a file's diagnostics | Each problem with its file and line |
| `git log`, and JSON a command prints | A table, or a tree you can open |

A card about the code or a command sits inside its tool row. In the terminal, press `ctrl+o` to see it. In the page, open the row; **Show output** switches to the text behind the card, except in a reopened conversation, which no longer has that text on the page. In the page, a file this turn changed is a link to its changes.

A card shows only what quail can read with certainty: when a command failed for a reason that can't be placed in a file, you get its plain output instead. A long list says how much was left out, and a search that stopped early says "200+ matches", not a total. The model still works from the text; the card is for you. A reopened conversation shows each card as it was, so a todo you ticked since shows open there.

### Graphs of formulas

In a chat, ask for a graph: "graph sin(x) and x^2/4 from -5 to 5". Up to four formulas of the form `y = f(x)` share one graph, and x runs from -10 to 10 unless you say otherwise. Formulas are written as for the calculator (`sqrt(x)`, `ln(x)`, `2^x`), and `2x` and `(x+1)(x-1)` work too. `1/2x` means half of x. A circle is two halves: `sqrt(4-x^2)` and `-sqrt(4-x^2)`.

In the page (quail web and the desktop app):

| To | Mouse | Touch | Keyboard |
| --- | --- | --- | --- |
| Move | Drag | Two fingers | Arrow keys |
| Zoom | ⌘ or Ctrl and scroll, or the buttons | Pinch | `+` and `-` |
| Read the values | Point | Tap, or slide sideways | Shift and ← or → |
| Go back to the start | The reset button | The reset button | `0` |

The terminal draws the same graph in dots, and it stays as it was drawn. quail can't graph equations such as `x^2 + y^2 = 1`, surfaces or data from a file.

### Markets: quotes and companies

In `ask` and `chat` modes quail answers questions about markets and companies with live numbers, through two tools. Neither needs an API key:

| Tool | What it answers | Data |
| --- | --- | --- |
| `quote` | How is Apple doing? The price of gold, oil or wheat, EUR/USD, bitcoin, the S&P 500; one to four at a time, over a day, 5 days, a month, 6 months, this year, a year, 5 years or all time | Yahoo Finance |
| `company` | What a company does, its market cap, P/E, EPS, dividend yield, margin, head count, next earnings date, and revenue and earnings by year and quarter | Yahoo Finance |

Say the name as you would: "apple", "gold", "euro to dollar", "S&P 500". quail looks the symbol up, with a built-in list for commodities, the main indices and the two largest cryptocurrencies, so "gold" is the gold future and not a company with gold in its name. The answer names the symbol it used, so a wrong match is easy to spot; give the ticker ("AAPL", "7203.T") to be exact.

A quote is drawn as a card: the price and its change (with ▲ or ▼, not color alone), the day's range, the 52-week range and a chart. In the page (quail web and the desktop app) the card has tabs for a day, a month, a year and five years, and the pointer or the arrow keys read a date and price off the line. Two to four symbols are drawn together as percent change from the start of the range. A company is drawn with its figures in a grid and bars for revenue and earnings. The terminal draws the same cards, with the chart in braille dots. A quote card says when its price is from and whether the market was open, and calls a change "today" only while that is true: a card you reopen later says "that day". A reopened conversation shows the numbers as they were, with when they were fetched.

Yahoo Finance's data is unofficial: it can be delayed, and it can stop working without notice, in which case quail says so and you can ask again or let it search the web. quail reports figures, with no analyst ratings or price targets, and is told not to advise buying or selling. News about a company still comes from web search.

### Shell: `??`

```sh
echo 'eval "$(quail shell-init zsh)"' >> ~/.zshrc
```

Type `?? find png files bigger than 5MB` and press Enter. The line turns into the command, ready to edit. Press Enter again to run it; the suggestion never runs as part of the first keypress.

### Custom commands

Drop Markdown prompts in `~/.config/quail/commands/` or `.quail/commands/`:

```markdown
---
description: Review staged changes
model: gpt-oss:20b
---
Review this diff for bugs and risky changes. Focus: $ARGUMENTS
!`git diff --cached`
```

`/review error handling` runs it. `$ARGUMENTS` is replaced with what you type after the command, `$1`…`$9` with its individual words (split on spaces; quotes don't group them), and `$$` or `\$` with a literal `$`, so write `$$5` for a price. Each `` !`cmd` `` is replaced with the command's output. Shell parts can read the full arguments from `$ARGUMENTS` and the words from their positional parameters; arguments are never spliced into shell code.

A project command's shell parts stay off until you trust the project with `/trust` or `quail trust`; the rest of the prompt still works. Trust covers the exact command files, so changing, adding or removing one asks again. Until then a project's command also runs on your conversation's model, not the one it names. Commands in your own config directory need no project trust.

### Skills

A skill is a folder holding a `SKILL.md`, in the same format as Claude Code's skills, so you can copy one in as it is:

```markdown
---
name: release
description: Cut a release: bump the version, update CHANGELOG.md, tag it
---
1. Read CHANGELOG.md and decide the next version from the Unreleased section.
2. Run scripts/bump.sh <version> (it's in this skill's folder).
…
```

quail reads skills (`<folder>/<name>/SKILL.md`) from these folders, in order:

- yours: `~/.config/quail/skills`, `~/.claude/skills`, `~/.agents/skills`
- the project's, once you trust it with `/trust`: `.quail/skills`, `.claude/skills`, `.agents/skills`

So skills installed for Claude Code or other agents work as they are. When two of your folders (or two of the
project's) hold a skill with the same name, the earlier folder wins; a project skill replaces one of yours with the
same name. A skill linked into more than one folder counts once, and folders whose names start with `.` are ignored.
Other files in a skill's folder (scripts, references) belong to the skill.

- **The model uses them on its own.** In code, work and chat mode it sees each skill's name and description, and before
  a task that matches one it loads the instructions with the `skill` tool, which can also read the skill's other files.
  Only the names and descriptions are always in its prompt; the list is read when the session starts, so a new skill
  appears in the next session.
- **You can run one yourself:** `/release 2.1.0`. Skills appear in `/help` and tab completion marked "(skill)", and in
  the `/` menu of quail web and the Quail app under Skills (a project's once you trust it). A built-in or custom
  command with the same name wins; `quail doctor` says when one hides a skill.
- **Trust.** A project's skills stay off until you trust the project, and changing, adding or removing a project
  `SKILL.md`, or any other file in a skill's folder (its scripts, references and assets), needs `/trust` again. Reading a secret
  file (such as a `.env`) through a skill counts as reading a secret, so later network calls ask first.
- **Limits.** A `name` is lowercase letters, digits and dashes; a description is cut to one line of 200 characters;
  a `SKILL.md` over 256 KB is skipped. `quail doctor` lists skipped skills and why. Benchmarks and `quail eval` don't
  load your skills, so their results stay comparable.
- **Turned-on Claude Code plugins** add their skills after your three folders. The Extensions page lists every skill,
  turns each on or off, and writes your own (see "Extensions").

### Extensions

The Extensions page, in the sidebar of quail web and the Quail app, lists everything quail can load into a conversation: skills, MCP
servers and Claude Code plugins. A search box filters all three.

- **Skills** are grouped by folder: yours in `~/.config/quail/skills`, then `~/.claude/skills`, `~/.agents/skills`,
  each turned-on plugin, and the project. In the Quail app you can add, edit and delete your own skills (delete
  moves the folder to `~/.config/quail/skills/.trash`); skills elsewhere open read-only. Turning a skill off lets the
  next folder's skill of the same name load instead.
- **MCP servers** come from `[mcp.servers.<name>]` in config.toml and from turned-on plugins. The Quail app adds,
  edits and removes config.toml servers, keeping comments outside the server's own block (a comment inside it is
  lost). A save reaches the running servers when you press **Restart servers**: servers whose settings didn't change
  keep running, so open conversations keep their tools. Write a secret as `$NAME`, read from quail's environment;
  the form warns when a value looks like a pasted token. A server it can't show one argument per line (an argument
  with a line break) is left for you to edit in config.toml.
- **Plugins** are the Claude Code plugins in `~/.claude/plugins` (`installed_plugins.json`). They are off until you
  turn one on here, because a plugin can bring commands and MCP servers that run programs. A turned-on plugin's
  skills, commands (`/<plugin>:<command>`), agents (`<plugin>:<agent>`) and MCP servers (`<plugin>-<server>`) count
  as your own; its servers never run tools without asking, and a server in your config.toml wins a name clash (a table
  there without `command` or `url` only holds settings for the plugin's server, see "MCP servers").
  quail ignores plugin hooks, and skips a plugin MCP server that uses `${VAR}` in its command line or url, a bare
  `$NAME`, or a `${VAR:-default}` form, because quail would expand it differently from Claude Code. The page says
  which and why.
- **Switches.** A config.toml server's switch is its `enabled` key. Every other switch is kept in
  `~/.config/quail/extensions.json`; if that file is broken, the page says so and won't overwrite it.
- **When changes apply.** A conversation that is already running keeps its tools and skills (they are part of its
  cached prompt), so every change applies to your next conversation.
- **The Quail app starts your MCP servers** when it opens and waits at most 30 seconds for them before the first
  conversation; a server still starting shows as starting and joins conversations opened after it is up.
- **quail web** shows the lists read-only, with env and header values, command arguments and server errors hidden.
  The cloud engine runs no MCP servers.

### Screen control (macOS)

In chat and code mode the model has a `screen` tool for working in your Mac apps:

- `look` lists the controls of an app's front window as numbered lines, like `12 button "Save"`; `click` acts on one of
  those numbers, or on a point in a screenshot.
- `type`, `key` (such as `cmd+s`) and `scroll` act on the app the model last looked at or names; `focus` brings an app
  to the front, and keys and clicks only reach the app in front. `apps` lists running apps.
- `screenshot` sends an image of the window, to a local model that can see images (llama-server with a vision
  projector, or an Ollama vision model). Any other model is told to use `look`. Once more than three screenshots
  collect, the older ones are dropped from the conversation to keep prompts small.

**Permissions.** Turn on Accessibility (to read and control apps) and Screen Recording (for screenshots) for the
terminal app you run quail in, under System Settings → Privacy & Security, then restart that terminal. The first use
builds a small helper with the Xcode command line tools (`xcode-select --install`). `quail doctor` checks all of this.

**Approvals.** Looking, listing apps and screenshots run without asking, but count as reading something private, so
later network calls ask first. Every click, keystroke, scroll and focus asks first like a shell command, and the
dialog shows exactly what will happen (`type "hello" into TextEdit, then presses Return`). Auto mode runs them without
asking, except that typing, keys and clicks in a terminal, an editor with a terminal (VS Code, Cursor, Windsurf, Zed),
Script Editor, Automator or Shortcuts always ask, since there they amount to running commands. quail never focuses or
sends input to the terminal it runs in, and refuses terminals altogether when it can't tell which one that is. The
screen tool isn't available to `quail serve` clients.

### Web pages, documents and a second opinion

- **[Web pages in a browser](docs/guide/browser.md).** On the Mac, quail can open a page in a Chrome window of its own,
  click, type and look at it. It asks once per site, and you fill in passwords yourself.
- **[Documents and pictures](docs/guide/hosted-tools.md#documents-and-pictures-read_file).** `read_file` opens PDF, Word,
  Excel, PowerPoint and picture files.
- **[A second opinion](docs/guide/hosted-tools.md#a-second-opinion-ask_expert).** `ask_expert` sends one question, with
  up to 5 files, to a hosted `models.heavy`.
- **[Pictures for hosted models](docs/guide/hosted-tools.md#pictures-that-tools-take).** What quail's tools take a
  picture of stays on this Mac until you turn on **Share tools’ pictures** in `/settings`.

### 3D parts: `view3d`

In chat and code mode the model has a `view3d` tool for looking at a 3D part with you. Ask "open bracket.step and
show me the underside", or type `/view3d bracket.step` yourself.

- **Formats.** STEP (`.step`, `.stp`), IGES (`.iges`, `.igs`), BREP, STL (text and binary), OBJ, PLY, 3MF and glTF
  (`.glb`, or a `.gltf` with its data inside it; export without Draco or meshopt compression). CAD files
  keep the faces their author drew; for mesh files quail groups triangles into faces where the surface bends by less
  than 30°. Files up to 500 MB and 5 million triangles open; a large STEP file can take a minute or two.
- **Names.** Every face, edge and vertex gets a short name, `f12`, `e40`, `v7`, the same each time the file is
  opened. The model uses them and so can you ("colour f12 red").
- **What the model can do.** `open` a file and read its size and largest faces; `view` from the front, back, left,
  right, top, bottom or an isometric corner, or at any angle; `zoom` and `pan`; `clip` the part along x, y or z to
  see inside; `color` faces or the whole part; `select` faces, edges and vertices by name or by a point in the
  picture; `flag` a piece with a note; `reset`; and `snapshot`, which sends it a 1024×768 picture with the pieces
  numbered if it asks, and a list of what is visible.
- **The viewer.** In the Quail app and quail web the part appears in a pane beside the conversation. In the
  terminal, `/view3d` opens a viewer window in your browser, served to this Mac only. In quail web the part is a file
  on the server, such as one in a repository cloned there; there is no upload. Drag to turn the part, scroll
  to zoom, right-drag to pan; click to select pieces (Face, Edge or Vertex), turn on Clip to cut it, and use Add
  flag to pin a note to the selected piece. What you select is told to the model with your next message.
- **Flags.** A flag is a numbered note with a line to the piece it is pinned to. Flags show in the viewer and in
  every snapshot; a flag whose piece is hidden from the current view is drawn dimmed with a dashed line. When many
  flags crowd a picture, some show only their number; the model still gets every flag's text in words.
- **Pictures need a viewer.** The viewer draws the snapshots. With no viewer open (a `-p` run, `quail serve`), the
  model can still open a part, read its faces and change the scene, but `snapshot` answers that the viewer is not
  open. Pictures go to a model that can see images; once more than three collect, the older ones are dropped from
  the conversation.
- **Rules.** Opening a part is a file read: your read `allow`, `ask` and `deny` rules apply, and a part a deny rule
  covers is never drawn or described. A resumed conversation opens its part again with its view, colours and flags.

### Mockups: `mockup`

In chat and code mode the model has a `mockup` tool for sketching a piece of UI before anyone writes it for real.
Ask "show me three versions of a settings row with a toggle", and the model makes versions A, B and C of one set,
says how they differ and asks which to keep.

- **What a mockup is.** One self-contained HTML page per version, with its CSS inline, at phone (390 px), tablet
  (820 px) or desktop (1280 px) width. It is a sketch to decide with, not your project's code: once you've chosen,
  ask the model to build it in your stack. A set holds up to three versions; a version is up to 256 KiB, and a
  conversation keeps up to 2 MiB of mockups (the oldest set goes first) and saves them with the conversation.
- **The Mockups pane.** In the Quail app and quail web the set appears in a pane beside the conversation. Switch
  between A, B and C; **Compare** lays the versions side by side over the conversation (Esc closes it); **Use this**
  tells the model which one you chose; turn on **Point** and click an element ("this button") to tell the model
  what to change. In the terminal the model's first mockup opens the pane in a browser window, served to this Mac
  only and shared with the 3D viewer; `/mockup` brings it back and lists the sets, and `/mockup clear` removes them.
- **The model checks its work.** Each time it shows or looks at a version it gets an outline of the page (headings,
  buttons, links, labelled fields, images, and anything wider than the page) and, if it can see images, a picture
  the pane draws, at most 1024 px on its longer side. With no pane open the version is saved but not drawn. Safari
  won't let quail read the picture, so there the model gets the outline only.
- **Keep.** **Keep…** saves the version you're looking at as an HTML file in the conversation's folder, by default
  `mockups/<set>-<letter>.html`. It asks before replacing a file, and refuses paths outside the folder, places that
  run code later (git hooks, `.envrc`, launch agents and, in a chat in your home folder, any dot folder,
  `Library` or `bin`) and anything your `write_file` deny rules cover. `/undo` takes it back; in code mode `/rewind`
  asks before removing a kept file.
- **Sealed off.** A mockup runs in a sandboxed frame that can't reach quail, the page around it, your cookies or the
  network: its own scripts run, but fetches, links, forms, nested frames and WebRTC are blocked. Nothing a mockup
  does can pick, keep or write for you; only the pane's own buttons can.

### Images: `/image`, `generate_image` and MCP pictures

On a Mac, quail draws pictures itself with an uncensored model (Qwen-Image-2.1 Omni). Nothing leaves the Mac, nothing
filters what you ask for, and it costs nothing. [Pictures](docs/guide/pictures.md) has the set-up and the settings.

- **`/image <what to draw>`** gives the image model your exact words. `--best`, `--portrait` or `--landscape` go before
  them, and `@photo.png` names a picture to edit; in the app, attach one. The chat model sees neither the words nor the
  picture.
- **The Pictures page** in the Quail app draws, edits and keeps every picture made on this Mac.
- **Ask for one in a conversation** ("draw a diagram of the sync flow", "make an icon for this app") and the model
  describes it and calls its `generate_image` tool, which saves the picture in the project too.

About the pictures that a conversation makes:

- **Where pictures go.** Each picture is saved as `.quail/images/<date>-<id>.png` in the conversation's folder
  (`.jpg`, `.webp` or `.gif` when that is what its bytes are), and the model is told the path, so it can use the file
  in later steps. In a chat in your home folder that is `~/.quail/images/`. A `.quail` or `.quail/images` that is a
  symlink is refused: the picture isn't saved, and the result says why. A command that only reads a picture there
  (`cp .quail/images/<name>.png assets/logo.png`, `open .quail/images/<name>.png`) runs without asking in auto mode;
  a command that writes, moves or deletes anything under `.quail`, pictures included, still asks.
- **Where you see them.** In the terminal, a link under the tool opens the file. In quail web and the Quail app, a
  thumbnail under the tool opens the image viewer. A reopened conversation still shows them, and a picture whose
  file has since been deleted shows "Image not found".
- **Editing a picture.** Name an image ("make the background of logo.png transparent") and the model passes its path
  as `image`. That file gets the same checks as `read_file`: your deny and ask rules for `read_file` cover it, and a
  secret-looking path always asks.
- **With OpenRouter.** quail web on a server, and a Mac with `images.local = false`, make pictures with an OpenRouter
  image model instead. Each one costs money, so it asks first unless auto mode is on. It needs an OpenRouter key
  (`OPENROUTER_API_KEY`, or `quail setup openrouter`). `imageModel` picks the model; the default is
  `google/gemini-3.1-flash-image`. With local drawing on, quail never falls back to it.
- **Pictures from MCP tools.** When an MCP tool returns an image, quail saves it in `.quail/images/` the same way and
  shows it to you. The model gets the image too when it can see images (PNG and JPEG only); otherwise it gets the
  saved path. An image that can't be read, or is over 20 MB, is named in the result and not saved.

### Local API: `quail serve`

`quail serve` starts an HTTP API on 127.0.0.1 (port 4317, or `--port <n>`) and prints a token. Start it in the directory
you want sessions to work in: a session's `cwd` must be that directory or inside it.

- `POST /sessions` with `{mode, cwd, model, auto}` creates a session and returns `{id, mode, model, auto, settingsProblems}`; `settingsProblems` lists the rules, hooks and checks it can't use, as texts.
- `POST /sessions/:id/messages` with `{input}` streams the turn as server-sent events.
- `GET /sessions/:id` returns the transcript; `DELETE /sessions/:id` stops and removes the session.

Every request needs `Authorization: Bearer <token>`, and a request with a body needs `Content-Type: application/json`:

```sh
curl -X POST http://127.0.0.1:4317/sessions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"mode":"code"}'
```

The token is random on each start unless you set one with `QUAIL_SERVE_TOKEN` (better: other processes can't read
it) or `--token <t>`. The server refuses requests from browsers (any `Origin` header) and any `Host` other than
127.0.0.1, localhost or [::1], so a web page can't reach it. Every route needs the token except `GET /health`, which
answers `{"status":"ok","version":"…"}` and nothing more, so a script can check the server is up.

Tool calls that would need approval are declined, because there is nobody to ask. A session created with `auto: true`
approves its own edits and commands within the usual permission rules and the sandbox; the server allows that only
when started with `quail serve --auto`.

Limits: request bodies must be JSON objects under 5 MB, a session can run one turn at a time (a second gets 409),
a server holds at most 32 sessions (then 429: `DELETE /sessions/:id` ones you're done with), and a session idle for
30 minutes is dropped. `mode` must be `ask`, `chat`, `code` or `work` (default `code`).

### Ask something at set times: `quail schedule`

```sh
quail schedule add "weekdays 8:00" today                      # the morning briefing
quail schedule add "mon,thu 18:00" "What is due this week?"   # or any question
quail schedule                                                # the list, with each one's next and last run
quail schedule run 1                                          # start one now
quail schedule rm 1                                           # remove it
```

The time is `hourly`, `daily 8:00`, `weekdays 8:00`, `weekends 9:30` or days such as `mon,thu 18:00`, on the 24-hour
clock. `/schedule` does the same in the terminal and the desktop app, and the app's Settings ▸ Scheduled questions lists,
adds, runs and removes them and opens the last answer; quail web has none. Each answer is a new chat
conversation, with a notification when it is there or why it failed. Nothing has to stay open, and a run the Mac slept
through happens when it wakes. Run a new schedule once while you are at the Mac, because macOS may ask whether node may
use Calendar, Reminders or a folder.

A run only looks things up: it can't change files, run commands or save anything, whatever you have allowed. `@file`,
`/command` and `!command` in the prompt do nothing. Hooks in your own config.toml still run; a folder's don't.

So that nothing private leaves the Mac, a run opens only web addresses that are in your prompt or in its own search
results, and no links on a page. It makes at most ten searches and opens at most ten pages. Once it has read a file, it
stays off the network. Put an address in the prompt if you want that page read.

The Mac holds one large model at a time. A different model counts as in use while another quail runs a turn, a command or
a model load on it, and for 15 minutes after the last one ended; after that a run takes its place, and that conversation
loads its model again with your next message. While it is in use, the run waits up to ten minutes, then fails and tells
you which model it was.

A run doesn't see keys that only your shell has: save them with `quail setup`. A schedule runs the quail it was made with,
so rebuilding a linked checkout changes what the next run executes. `quail doctor` says why one doesn't run.

### What quail does by itself: `quail assistant`

```sh
quail assistant setup          # say what you want from it, then turn it on
quail assistant                # what waits for your answer, and what quail did today
quail assistant yes 12         # show the whole card and ask you; no 12 turns it down, edit 12 changes it first
quail assistant did            # the last 20 things quail did; did 41 shows one whole
quail assistant back 41        # undo it
quail assistant may            # what it may do without asking; may allow reminders, may end 5
quail assistant pause 1h       # or pause 8:00; pause alone lasts until you type resume
quail assistant off
```

The assistant is still being built. So far it follows your calendar, your reminders, your mail and the weather, and starts
nothing by itself. A card waits for you only after you had quail ask again for something that was not done, with
`quail assistant again 41`. It works while the Quail app is open, or while `quail keep` runs in a terminal. A Quail app
that is open already hears that you turned it on when your Mac wakes, when you save a setting in it, or when it next
starts.

`/assistant` does most of this inside quail, while a turn runs too. `setup`, `on`, `off`, `edit` and `reply` are for the
shell. In quail web and the Quail app it opens the Assistant page.

**The Assistant page**, in the sidebar after Projects with the number of what waits for you, shows in one place what
waits for your answer, what is about to go out (with the time left, Stop and Send now), what quail can't tell was done,
and everything it did, by day, with Undo, Undo all, This was wrong and a search. Pause and Resume are at its top. A long
mail is folded and can't be sent until you open it, and a button pressed the moment it appears, or a key held down, does
nothing. From a browser you can answer, stop, undo and pause; a standing yes ("Do it, and from now on", "Let quail do
this by itself") is given only in Quail on the Mac.

In Quail on the Mac, **Turn on the assistant** at the top of the page sets it up: the model it uses, then two questions,
each saying what a yes gives (with "Only with the model on this Mac" when the model is hosted). The mail question shows
the mail form first when no account is set up. **Turn on** comes once nothing is missing. In a browser the page says to
turn it on in Quail on your Mac. Below, the page says what quail does by itself (each standing yes with its uses and end,
with **End**, **Keep it** in its last 14 days, **Go on** and **Allow it again**), what it looks at (each source with its
health and **Look now**), what of yours goes to which model, and what it spent today. Turning on a source or sharing
from a browser asks for your passkey.

Whatever allows something shows you all of it first and then asks you at the terminal. A script or a pipe can look, say
no, undo, pause and switch off, but it can't say yes, and it can't end a pause sooner. When quail can't tell whether
something was done, look there yourself and type `quail assistant settle 41 yes` or `no`. If you stopped it halfway, quail
first looks itself, some minutes after the longest it could take. While the assistant is off or paused, it does so only
once you have opened the Quail app again.

When quail asks in a chat before it adds an event, a reminder or a note for you, the card shows all of what it will do
(the calendar, the time and how long, or the whole text) in place of the tool's arguments, and offers no "always". The
row after it says what came of it, also when you open the conversation again: in Quail.app and quail web it has **Undo**,
or **Stop** while it waits for its time, and in the terminal it ends in `undo: /assistant back 41`. A row that was put
back says so and has no button.

While the assistant is on, the Quail app tells you when something waits for you (`Quail is waiting for you`, at most once
in ten minutes) and when it is about to do something that you allowed it to do by itself, with **Stop** and **Open**. A
notification can stop something, never allow it, and if Stop comes too late it says so. In `assistant.quietHours`
(`22:00-7:30`) only the second kind shows, without a sound. A notification names nothing unless you set
`assistant.noticeDetails = true`. The menu-bar icon's menu has **Pause the Assistant** (and Resume), and the icon is a dot
while something records. All of the assistant's interruptions share one limit: at most six in 24 hours, none in quiet
hours, and none while you are in a meeting. Only something about to go out is always told, silently at night. An act you
allowed by a trusted standing yes shows in the menu bar instead, as `Going out at 14:32` with **Stop**. `quail keep`
shows them too, without buttons and naming nothing. What quail has to tell you by itself waits for your next pause
(unless it can't wait) and comes once; its notification has **Later** (back in two hours, or in the next summary) and
**Not this kind** (keeps things like it, from that sender when quail can tell who wrote it, for the summary). Mail you
already read or put away on your phone doesn't interrupt you, and for two minutes after the Mac wakes quail tells you of
nothing but what is about to go out. An act you allowed waits while your Mac is locked or asleep, and once you are back it waits a
little longer so you can stop it. `assistant.openAtLogin = true` opens the app in the background when you log in, with
`~/Library/LaunchAgents/fly.quail.open.plist`; setting it back to false removes that file. For Stop and Open on screen,
set Quail to Alerts in System Settings, Notifications.

With `assistant.initiative` on, quail also speaks up by itself, with no model: `Leave by 13:20 for Dentist.` for an
event you accepted, once when a meeting moves or is no longer in your calendar, and once when two overlap. Changes you
or quail made say nothing, and a second word on the same thing replaces the first notification without a sound. For
leaving times set `assistant.travelBy` (`car`, `bike` or `foot`) and `assistant.travelFrom` (`quail config set
assistant.travelFrom "Storgatan 1"`); without a start address quail says when a thing starts, not when to leave. It sets
out from the event before when that ends less than two hours earlier. Only the place of an event you said yes to, and
the start address, go to OpenStreetMap, at most 20 times a day; traffic and public transport aren't counted. The summary
also says when nobody answered your question in three working days and when a mail came back, naming who it bounced
from. New mail is sorted by `models.fast` (a hosted one needs `share.mail`) into now, the summary or left out; sorting
never interrupts you, trusts a sender only when the mail proves that address, and the Assistant page says when it can't
sort. `quail assistant did` counts what was sorted today. A mail that matters then gets a closer look by
`models.assistant` (or by the chat model when only that one runs on this Mac and `share.mail` is off): quail reads it
and its thread, says what it is in one line ("Ana asks if Thursday at one works"), and when the answer is clear drafts
it as a card for you to send. Nothing goes out without your yes; without a model that may read the mail it gets a
summary line only. The assistant can also archive mail, mark it read, or label it (or move it to a folder you already
have), each on a card naming the sender and how many, with Undo that puts back exactly what it changed. It never
deletes and makes no labels, and on a mail server that can't move mail without deleting it, it leaves the mail where it
is. A standing yes for one sender is the starter "Archive mail from one sender" or "Label mail from one sender"; a card
still asks for more than five mails at once, for someone you write to, and for mail that looked urgent or wasn't
sorted.

`/tell-me-when the invoice from vattenfall.se comes, by 8 January` has quail watch for one mail. A box shows what it
understood (from whom, how loud, until when), and it keeps nothing until you say yes. It tells you when the mail comes,
or that it hasn't by the end of that day. Name an address or a domain when you can: then only mail proven to come from
there counts, and only then can "at once" wake you at night. Without one, a model decides which mail you mean, and the
wish stays open until the mail comes from somebody you know or its time is up. It needs the assistant,
`assistant.initiative` and your mail, and works in the terminal and the Quail app, not in quail web from a browser.
quail keeps up to 30 wishes, for about 90 days each. Days and "at once" are read in English only, and
`quail assistant watching` lists the wishes, `unwatch 3` ends one.

**What quail told you.** `quail assistant told` lists what quail said by itself that you haven't answered, and `quail
assistant why 31` says why it told you, and why then. `done 31` clears it, `later 31` brings it back, and `draft 31` has
quail write an answer that waits for your yes. `quiet 31` keeps mail like it from that person for the summary; add
`--anyone` for that kind from everyone, or `--never` to not hear of it at all. Each tells you the number to undo it
with, `loud 4`, and then what held before holds again. `unread ana@example.com` stops quail reading that person's mail
and deletes the text it kept of it; taking that back doesn't bring the text back. `unread @example.com` does it for a
whole domain, after asking, and not for one where anybody can have an address, such as gmail.com. An answer to them that
you had planned waits for your yes again. `watch "…"` is `/tell-me-when` from a shell. All of these work after
`/assistant` too. `draft`, `watch` and taking back a `quiet` need you at a terminal on your Mac, not a script.

At the times in `assistant.digests` (`"8:00, 18:00"`; empty means none) quail makes a summary: what the day holds
(from 14:00 on, what tomorrow holds), what needs an answer, what is still open, what quail did by itself, what it held
back, what it gave up and what it couldn't read. It needs no model. One that was missed while the Mac slept comes once
when you are back, and it waits for quiet hours and meetings to end, so a time inside your quiet hours never comes. The
first summary also says how many people wait for an answer from the two weeks before you set up mail, at most ten. The
notification gives the number of things in it, and `quail assistant summary` prints all of it.

On your phone, quail web's Assistant page shows what the Mac waits on, whole, and when the Mac was last heard. Add it to
the Home Screen on the iPhone, open it from there and press **Allow notifications** so quail rings the phone when it
needs you; the push only opens the page. **Yes** asks for your passkey; **No**, **Stop** and **Pause** don't. The cards
live only in the server's memory; what stays on its disk is each phone's push address and keys, until you sign out.
To set it up, run `quail remote login`, then `quail assistant phone`: it asks about each passkey quail web has
("Believe a yes from this passkey? iPhone, made on 12 December 2026."), then turns on `assistant.phone`. A yes from the
phone counts only from a passkey you believed at the Mac, and the Mac checks the signature itself against its own card.
The phone rings only while you are away, or the Mac is locked or asleep, and not in quiet hours.

With the assistant on, a new chat also has the tool `assistant`: it says what waits for your answer and what goes out
soon, stops something held before it goes out, and writes a mail you ask for, shown to you on a card first. A rule that
denies or asks for `mail` covers the mail it writes too. Whether a chat has it is decided when the chat starts.

### Your mail account: `quail mail`

```sh
quail mail setup         # connect your account
quail mail test          # sign in again and say how it went
quail mail test --send   # and send yourself a mail, after asking
quail mail remove        # forget the account, its password and the mails quail kept
```

This is for the assistant that is still being built. Setup knows the servers of Gmail, iCloud and Fastmail by your
address, and asks for those of any other provider. These three want an app password, not the one you sign in with; setup
says where to make one. It signs in to read and to send, looks at the senders of your newest mails to see whether your
server says who a mail is really from, and saves nothing unless both work. It marks, moves and sends nothing.

With `sources.mail = true` and the assistant on, the Quail app or `quail keep` then follows your Inbox and what you send.
It doesn't tell you about it yet. It begins with the last two weeks, at most 1,000 mails in each of
the two, and then reads each mail as it comes. It marks, moves and deletes nothing at the server. The mails are kept in
quail's database: their text goes after 30 days, and all of it when you type `quail mail remove` or set up another
mailbox. When the server keeps refusing to let quail in, quail stops trying, so that your account isn't locked:
`quail mail test` says what is wrong, and after `quail mail setup` it goes on.

The assistant can answer a mail, send a new one or leave a draft. In a chat started with the assistant on, ask it
("answer Ana that Thursday at one works"). Each mail is shown to you
whole first (who gets it, the subject and all of its text), and nothing is sent before your yes. Who gets a reply comes
from the mails in your Inbox, never from what the model wrote: a new mail goes to addresses, or to people you have
written with by name, at most 10. quail looks in Sent before it sends, so a mail goes out once even when the connection
breaks; if it can't look, it sends nothing. An account with no Sent folder keeps no copy, and then quail can't tell
afterwards whether a mail went out. A draft that quail leaves can be taken back.

A mail or a draft can take files along ("send Dana the contract, it's in Documents"): up to 10, and 18 MB together. The
card shows each one's name, size and folder, and quail always asks, whatever else you allowed. When a file has changed
since your yes, nothing is sent. quail refuses files in private places, files named like logins (`.env`,
`credentials.json`), folders, files with a second hard link, and names with characters that don't show or with `=?` in
them. A rule that denies reading a file keeps it from being mailed too, and so does one such as
`mail(~/Private/**)` under `deny`.

A mail can go out later: say "send it tomorrow at eight". The card shows the time with the time zone, at most 60 days
ahead. Until then it stands under **Going out** on the Assistant page, with Stop. It goes only while the assistant is on
and the Quail app or `quail keep` is open; when the Mac slept, it goes about two minutes after it wakes, and when it is
over 4 hours late quail asks you again. An answer first waits until quail has looked for new mail, and asks again when
the other person has written since. When a planned mail doesn't go out at its time, a notification says so.

The assistant can also invite people to an event: "Invite Ana for Thursday at one". The card shows who gets it (at most
10, by address, or by name for people you have written with) and everything it tells them, and quail always asks. They
get a mail that their mail program shows as an invitation, and their answers come to you as ordinary mails. It can't be
undone, and moving the event later tells nobody. quail adds nothing to your own calendar with it: that is a separate
step, with its own Undo. When somebody was already invited to an event of the same title less than six days away, the
card says that the earlier invitation stays. With the assistant off, quail can't invite people and says so.

The account goes to `[mail]` in config.toml, and the password to `~/.config/quail/mail-password`, which only you can
read. quail signs in over an encrypted connection or not at all, except to a server on this Mac. The password is only for
the address and the servers it was saved with: after changing one of them in config.toml, run `quail mail setup` again.
An app password still works at the provider after `quail mail remove`, until you delete it there.

### MCP servers

quail can use tools from [MCP](https://modelcontextprotocol.io) servers, local (stdio) or remote (streamable HTTP). Add them to the config, or from the Extensions page in the Quail app (see "Extensions"):

```toml
[mcp.servers.notes]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/Users/you/notes"]
# env = { GITHUB_TOKEN = "$GITHUB_TOKEN" }   # what the server needs from your environment ($NAME is read from it)
# inheritEnv = true           # pass your whole environment, every exported key and token (default false)
# trust = true                # run its tools without asking
# enabled = false             # keep it here but don't start it
# startup_timeout = 30        # seconds to answer at start (default 10), for a slow first npx download
# sandbox = false             # let it read quail's own files and your mail; for a server that starts a browser
# permissions = "quail"       # give it the permissions macOS gave quail, such as your calendar or screen

[mcp.servers.remote]          # a server over streamable HTTP
url = "https://example.com/mcp"
headers = { Authorization = "Bearer $REMOTE_MCP_TOKEN" }   # $NAME comes from the environment
```

The servers start with quail and each tool appears as `<server>_<tool>` (`notes_read_file`). In code mode they sit in
the long tail with the other extra tools, so they don't crowd the prompt; the model finds them with `tool_search`.
Tools the server marks read-only (and not also destructive) run straight away; the rest ask first unless the server
has `trust = true`. A tool whose name is already taken, by one of quail's own tools or another server's, is skipped
with a warning; rename the server to use it. `/mcp` lists the servers with their tools, resources and prompts, and
`quail doctor` checks that each one starts.

**What a local server is kept from.** A server is somebody else's program, so on a Mac quail starts it without the
permissions macOS gave quail or your terminal, such as your calendar, your screen or Full Disk Access; it has to be given
its own. When quail can't do that, it doesn't start the server and says so. The server also runs in a sandbox:

- It can't read or change quail's own folders, or those in `~/Library` that hold your messages, mail, browsing, contacts,
  calendars, reminders, notes and calls.
- It can read, but not change, what decides which programs quail runs: the Quail app or quail's code, the folders on your
  PATH, git's and your shell's settings, and the commands and servers of your Claude Code plugins. Nor can it make a
  folder that is missing above one of these, such as `~/.bun` when `~/.bun/bin` is on your PATH. The
  `node_modules/.bin` and `.venv/bin` of the project quail runs in stay open, for installs.
- The rest of your disk is open to it, `~/.ssh` too.

`permissions = "quail"` gives one server quail's permissions. `sandbox = false` starts one outside the sandbox: a server
that starts a browser needs it, and so does one that lives in a quail folder or installs programs into a PATH folder.
`quail doctor` lists each server that has it, and quail tells you when a tool seems to have failed for lack of it. For a
plugin's server, put either key, or `enabled = false`, in a `[mcp.servers.<plugin>-<server>]` table without `command` or
`url`.

**Resources.** When a server offers resources (documents, records, files), the model gets two more long-tail tools:
`list_resources` lists each server's resources and URI templates, and `read_resource` reads one by its URI. Listing
and reading run without asking, except that reading a file (a `file:` URI, a bare path, or anything from a server that
looks like a file server) asks first unless the server has `trust = true`. Such a read also counts as reading a
secret for the network-after-secrets guard, since quail can't see what the file holds.

**Prompts.** Each prompt a server offers is a slash command, `/<server>:<prompt>`, listed in `/help` and the
completer and run in the terminal, the Mac app and quail web. Give its arguments in order, or as `key=value` (quote a
value with spaces or an `=`); the last argument takes the rest of the line. A missing required argument shows the
usage, `/github:foo <owner> <repo> [state]`. The prompt's text becomes your message.

#### Useful servers

These four work with quail as written. The two browser servers overlap, so keep the one you use and set
`enabled = false` on the other. Both start a browser, which can't run in the sandbox of MCP servers:

```toml
[mcp.servers.playwright]        # drive a browser through its accessibility snapshot (25 tools)
command = "npx"
args = ["-y", "@playwright/mcp@latest"]
sandbox = false                 # it starts a browser
startup_timeout = 60            # the first run downloads the package

[mcp.servers.chrome]            # Chrome DevTools: pages, console, network, performance traces, Lighthouse (37 tools)
command = "npx"
args = ["-y", "chrome-devtools-mcp@latest"]
sandbox = false
startup_timeout = 60

[mcp.servers.github]            # GitHub's hosted server: repositories, issues, pull requests, Actions
url = "https://api.githubcopilot.com/mcp/"
headers = { Authorization = "Bearer $GITHUB_TOKEN", X-MCP-Toolsets = "repos,issues,pull_requests,actions" }

[mcp.servers.context7]          # current library docs: resolve a library, then fetch its docs
url = "https://mcp.context7.com/mcp"
# headers = { CONTEXT7_API_KEY = "$CONTEXT7_API_KEY" }   # optional: higher rate limits
```

GitHub needs a token in `GITHUB_TOKEN` (`export GITHUB_TOKEN=$(gh auth token)` in your shell profile works); without
it the server fails to start and says the variable isn't set. `X-MCP-Toolsets` keeps its tool count down; drop it for
GitHub's defaults. Every tool these servers add is another name in `call_tool`'s description, which is part of the
cached prompt, so turn off the servers you don't use.

A stdio server does not see your environment. It gets `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`,
`TMPDIR` and `TERM`, plus what its `env` table names, so an API key exported in your shell reaches only the servers
you hand it to. If the server quits and a `$NAME` in its `env` isn't set, the error names the variable. Set
`inheritEnv = true` for a server that needs the whole environment. Language servers quail starts for `code_nav` and
edit checks get the same minimal environment.

### Health check: `quail doctor`

`quail doctor` (or `/doctor`) checks Node, the config file (unknown keys, wrong types, values out of range), the
model server (llama-server, or Ollama for Ollama model names), every model your roles use, hosted providers' keys, MCP
servers, skills, voice input, git, the sandbox, web search and the terminal, and says what to do about anything that's
wrong. It is the first thing to run when something doesn't work.

### Troubleshooting

Run `quail doctor` first; it names most of these. The common ones:

- **"llama-server isn't installed (not on PATH)".** `brew install llama.cpp`, or set `[local] start = false` and run a
  server yourself.
- **"The models folder … doesn't exist" or a `local/<name>` model that isn't found.** Put the GGUF in a folder under
  `[local] models` (`~/models/ornith-35b-gguf/…gguf` is `local/ornith-35b-gguf`); `quail models` lists what it sees.
- **"llama-server on port … serves one model".** Something else (often a server you started with `-m`) has the port:
  `pkill llama-server`, or change `[local] port`.
- **"llama-server stopped while starting".** The message ends with the server's last log lines; the whole log is
  `llama-server.log` in the data folder. Too little memory for the context is the usual cause: lower `[context]`.
- **A hosted model says the key is missing or rejected.** Export the variable the provider names (`OPENROUTER_API_KEY`,
  `NVIDIA_API_KEY`, `NOUS_API_KEY`) or run `quail setup <provider>`; `quail doctor` checks the key.
- **The desktop app says the engine stopped.** Quail restarts it, and Settings shows its last output (it is also in
  `~/Library/Logs/Quail/engine.log`). After six stops in a minute it stops trying: fix the cause, often a
  config.toml it can't read, then press **Start again**.

### Choosing models: `quail eval`

`quail eval` runs 11 tasks that are checked automatically:
- **code:** fix a bug, add a function, rename across files. The tests must pass.
- **assistant:** save a memory, add a todo, read todos back. quail checks the database.
- **ask:** arithmetic, time math, unit conversion, code, strict JSON.

It prints a pass/time table per model. Your real memories and todos are never touched. Afterwards — or any time with `quail eval --suggest` — quail suggests a model for code, chat and ask when one clearly beats the current choice (higher pass rate, or the same with much less time), with the lines to put in your config. It uses the latest saved eval for each model and task, averages all of that eval's runs, and compares two models only on the tasks both of them ran.

```sh
quail eval --models qwen3.5:4b,nemotron-3.5-bolt:e4b --suite code,assistant
```

`--suite initiative` measures the model behind the assistant's mail: 40 made-up mails to sort (now, summary, left out),
six things to watch for, and ten sentences as typed after `/tell-me-when`. It passes when nothing a person wrote is left
out, at most 3 mails are wrongly "now", all six are found and 9 of 10 sentences are read right. Each miss shows what was
expected, what the model said and what quail made of it. Your own mail is never read. Without `--models` it measures
your fast model on the mails and the assistant's model on the sentences; a hosted model is only asked when you name it.
It runs by itself, without `--tasks` or `--runs`. docs/performance.md has how two local models did.

#### Repeats and comparing two runs

A small model can pass or fail a task by luck on a single run. To see whether a change really helps, run each task several times and compare two saved runs:

```sh
quail eval --suite live --runs 10            # the ten live coding tasks, 10 runs each
quail eval --tasks <a,b>                     # only these tasks of the suites picked
quail eval compare before.json after.json    # saved runs are in ~/.local/share/quail/evals
```

- `--runs K` (default 1) runs every task K times. Run i sends seed i at the temperature in your config, so the runs differ from each other. Ollama doesn't give the same output twice even with the same seed, so rerunning an eval won't reproduce it exactly. The summary shows how many runs of each task passed (k/K), the mean pass rate (pass@1), and the share of tasks that passed every run (pass^K).
- `--suite live` runs the live coding tasks from `quail bench live` (they include the eval's code tasks). It can be mixed with the other suites: `--suite live,ask`.
- `quail eval compare a.json b.json` takes, for each model in both files, every task in both files and averages each task's runs. It reports the mean change in pass rate (b − a) with a 95% interval. When the whole interval is above zero, b is better; when it's all below zero, b is worse; otherwise it says "no clear change". It also lists the tasks that moved. About ten runs per task are needed to tell a real 10-point change from noise.
- `--record <dir>` keeps one JSON file per run, at `<dir>/<model>/<task>/run-<i>.json`. Each file has the result, the conversation (without the system prompt), each tool call with its result, the number of steps, what ended the turn (finished, step limit, timeout, error, refused calls, a watchdog, an empty or cut-off answer, or a call that needed approval), a unified diff of what the model changed, and `check`: whether the hidden check passed and, when it failed, the test command's exit status and the failing tests with their assertion messages (cut to about 3000 characters). Use it to read back why a run failed.

#### Diff quality and the v06 suite

A passing run can still be a messy one, so on coding tasks quail also checks each passing run's final diff. A run is *clean* when it:

- changes nothing outside the task's files,
- leaves the tests alone unless the task asked for them,
- adds no syntax errors,
- leaves no debug output or placeholders behind (`console.log`, `print(`, `debugger`, `TODO`/`FIXME`, `... existing code`).

**Clean pass@1** is the share of runs that pass and are clean. The summary also reports how often each check tripped, including three that don't count against clean: a missing test, bloat (more than 3× the reference solution's changed lines) and whitespace-only churn. `quail eval compare --metric clean a.json b.json` compares clean pass@1 the same way plain `compare` compares pass@1.

`--suite v06` runs 24 coding tasks: the 10 live tasks, 8 in a small JS/TS app with its own conventions, and 6 in Python using `unittest`. Each is checked by hidden tests the model never sees. `--suite v06-small` is a 14-task subset for 4B models. The suites need Node 22.18 or 23.6 or later (TypeScript runs through Node's type stripping), plus `python3` for the Python tasks; nothing gets installed. quail checks both before it starts. A suite's task list is frozen, because results only compare over the same tasks.

`--suite v07-real` runs 6 harder coding tasks drawn from sessions where a local model really failed: a TOML parser too long for one reply, persisting a todo list without touching the real file in tests, four game features asked for at once, a fix buried in a 164-file project, a traceback whose cause is three frames down, and a C++ class declared in a header. Each task allows 40 steps and 15 minutes. It needs `clang++` for the C++ task. Use it to check whether a change to quail helps, since the local models pass the older suites every time.

## Config

`~/.config/quail/config.toml`. Every key is optional. `/settings` (or `quail settings` from the shell) changes the common ones with the arrow keys: enter or space toggles a switch or steps through the choices, ←/→ steps either way, and enter edits a name or a number. Each change is saved to the file at once, with your comments kept, and the page says whether it applies now or the next time quail starts. Settings that would change the model's prompt or tool list wait for the next start, so a running session keeps its cache.

```toml
userName = "Scott"
[models]
chat  = "local/ornith-35b-gguf"
code  = "local/ornith-35b-gguf"
# work = "local/ornith-35b-gguf"   # the model for `quail work`; left out, it follows code
[think]
code = true
[thinking.models]
"openrouter/anthropic/claude-sonnet-5.5" = "medium"   # /think saves these for you
[context]
default = 131072
```

Mistakes are caught when quail starts: an unknown key gets a "did you mean", and a value of the wrong type is ignored in favour of the default. `quail doctor` lists them too.

Other settings worth knowing:

| Setting | Default | |
|---|---|---|
| `assistantName` | `"quail"` | The name the assistant uses for itself |
| `autoApprove` | `false` | Start code and work mode in auto mode |
| `startOllama` | `true` | Start `ollama serve` when it isn't running (also if it stops mid-session); only for Ollama model names |
| `ui.notify`, `ui.notifyAfter` | `true`, `20` | Working/idle in the terminal title; an alert when a turn of 20 s or more finishes, or stops to ask for an approval |
| `ui.notifyStyle` | `"bell"` | `"system"` for a macOS notification with the start of the answer (or what the approval is for), or `"both"`; off macOS `"system"` rings the bell |
| `ui.links` | `"auto"` | Clickable file paths in terminals that support them (`"on"`, `"off"`) |
| `ui.background` | `"auto"` | `"light"` / `"dark"` to choose the palette yourself |
| `ui.preserveScrollback` | `true` | inline mode: when the window gets wider or narrower, quail draws the transcript again and keeps what your terminal held before (the transcript may then repeat above); `false` wipes the scrollback |
| `telemetryDays` | `90` | Days of local telemetry to keep (0 = forever) |
| `checkpointDays` | `30` | Checkpoints of projects untouched this long are deleted (0 = never) |
| `maxSteps` | `30` | Model steps in one turn before quail stops; say "continue" to keep going |
| `warmup` | `true` | Load the model in the background at startup, so the first answer doesn't wait for it |
| `checks.lspDiagnostics` | `true` | Check each edited file with its language server and return the errors with the edit result |
| `escalation` | `"consult"` | What a stuck turn does with `models.heavy`: `"consult"` asks it for advice and keeps your model on the turn (a second failure hands over); `"handover"` hands it the turn straight away |
| `local.slotCache` | `true` | Save llama-server's cache of the system prompt and tools, and load it at the start of the next conversation instead of reading them again. Applies to the server quail starts itself, with one slot (`-np 1`); the 4 most recent caches are kept |
| `prompts.style` | `"auto"` | Code mode's working rules: `"checklist"`, the numbered rules written for small local models, or `"prose"`, a few paragraphs for strong models; `"auto"` gives hosted models prose and local ones the checklist. Chosen once per conversation |
| `tools.surface` | `"core"` | `"core"` declares each mode's core tools and leaves the rest for `tool_search`/`call_tool`; `"all"` declares every tool up front (more for a small model to choose from) |
| `tools.maxOutputTokens` | `4000` | Token cap per tool result; longer output keeps its head and tail and the rest is saved to a scratch file, except when it holds something you don't share under `[share]` |
| `share.toolPictures` | `false` | Let a hosted model see the pictures quail's own tools take: web pages, mockups, 3D views and picture files (see [Pictures that tools take](docs/guide/hosted-tools.md#pictures-that-tools-take)). Only your own config sets it |
| `images.local` | `true` | Draw pictures on this Mac ([Pictures](docs/guide/pictures.md)). Off, `generate_image` uses OpenRouter. Applies after a restart |
| `images.server`, `images.model` | in `~/models-image` | The program that draws and the folder with its model |
| `imageModel` | `"google/gemini-3.1-flash-image"` | The OpenRouter model `generate_image` uses where pictures aren't drawn on this Mac |
| `models.assistant`, `[assistant]`, `[sources]`, `[share]`, `[mail]` | off, but `share.calendar` | For an assistant that is still being built, so they do little you can see yet. `quail assistant setup` asks what you want from it and sets what that needs (see [What quail does by itself](#what-quail-does-by-itself-quail-assistant)). `assistant.on` lets new conversations do more in Reminders and Calendar (see [Assistant mode](#assistant-mode)). With it the Quail app, or `quail keep` in a terminal, also follows what you switch on under `[sources]` and the weather for your `location`, and says nothing about them yet; `sources.mail` needs [your mail account](#your-mail-account-quail-mail). `share.calendar` is explained under [Network after secrets and What you don't share](#permissions-checks-and-hooks). `quail mail` keeps your account in `[mail]`. `/settings` says what each is for. A project's settings file can't set them. In quail web a switch turns off at once, and any other change asks for your passkey, once in five minutes; `assistant.on` and `[sources]` can't be turned on there, and `[mail]` can't be changed. While the assistant is on, changing `models.chat` there asks for your passkey too, also with `/model save`. A `[share]` switch that can't be read, or whose name is mistyped, is off |

### Environment variables

| Variable | What it does |
|---|---|
| `QUAIL_CONFIG_DIR` | Where config.toml, keys, profiles, commands and agents live (default `~/.config/quail`) |
| `QUAIL_DATA_DIR` | Where the database, history, telemetry, checkpoints and caches live (default `~/.local/share/quail`) |
| `QUAIL_DB` | The SQLite database file (default `quail.db` in the data folder; `:memory:` works) |
| `QUAIL_MONEY_DB` | The Money page's database file (default `money.db` in the data folder) |
| `QUAIL_PROJECTS_DIR` | Where `quail web` clones repositories and starts chats (default `projects/` in the data folder) |
| `NO_COLOR` | Set to anything, takes the colours out of what quail prints |
| `QUAIL_DEVICE` | This device's name in the memory journal (default: the host name the memory database first saw) |
| `QUAIL_PROFILES_DIR` | Where `quail profile` keeps model profiles (default `profiles/` in the config folder) |
| `QUAIL_TELEMETRY` | `0` turns off the local request log (`quail stats` and bench then have nothing to read) |
| `QUAIL_SERVE_TOKEN` | The API token for `quail serve` instead of a random one each start |
| `QUAIL_PROFILE_CHECK` | `0` skips checking that the running server matches the pinned profile (emergency override) |
| `OLLAMA_HOST` | Ollama's address, unless `host` in config.toml sets it (default `http://127.0.0.1:11434`) |
| `INK_SCREEN_READER` | `true` for screen-reader output: no header art, spinner or twinkle |

Hooks get `QUAIL_EVENT`, `QUAIL_SESSION_ID`, `QUAIL_TOOL`, `QUAIL_FILE`, `QUAIL_COMMAND` and `QUAIL_PROJECT_DIR` (see Permissions, checks and hooks).

### Local server: llama-server

Every mode defaults to `local/ornith-35b-gguf`, which goes to llama.cpp's `llama-server` on this machine. quail runs
one server for a whole folder of models (llama.cpp's router mode, `--models-dir`), with one model in memory at a time.
The `[local]` table says which folder and how to run it:

```toml
[local]
models = "~/models"      # ~ is expanded; a relative folder is under your home folder
port   = 8080            # on 127.0.0.1
args   = ["-np", "1", "--jinja", "-ngl", "99"]   # for every model
start  = true
```

A model is `local/<name>`: `<name>` is the folder holding its GGUF (`~/models/ornith-35b-gguf/…gguf` is
`local/ornith-35b-gguf`) or, for a GGUF at the top of the folder, its file name without `.gguf`. Folders without a GGUF,
such as MLX models, are skipped, and a vision projector (`mmproj…`) isn't a model of its own. Asking for a model that isn't loaded unloads
the current one and waits while the new one loads (about 5 s for the 35B), and its prompt cache starts cold; so point
every role at the same model unless you mean to switch.

Flash attention is on for every model except those whose architecture Metal has no flash-attention kernel for
(Inkling-2-Mini's `inkling2_loop`): there it would run on the CPU and be several times slower, so quail reads each
GGUF's header and turns it off for just those models, through the preset file `~/.local/share/quail/llama-models.ini`.
Every model gets a 128k window (`ctx-size = 131072`) there too, except those without flash attention, which get 64k:
without it the attention for a 128k window doesn't fit beside the model in GPU memory. Neither can go in `args`,
because a flag there wins over the preset for every model. Put `-fa` or `-c` in `[local] args` to choose for all
models yourself.

Qwen4 models (a GGUF whose architecture starts with `qwen4`, such as Unsloth's Qwen4-35B-A3B) run with Unsloth's
recommended settings. The same preset file loads them with `--load-mode mmap --lazy-mode on -ot
per_layer_token_embd=CPU`, which reads the per-layer token embeddings from the SSD on demand, and makes the
thinking-mode sampling the server's default. It also reads prompts in bigger batches (`-ub 2048`). Each request quail's
agent sends then carries the sampling for how it answers, in place of `[temperature]`: temperature 1.0, top-p 0.95,
top-k 20 and min-p 0 when it thinks; temperature 0.7, top-p 0.8, top-k 20, min-p 0 and a presence penalty of 1.5 when
it doesn't. Restart a running server (`pkill llama-server`) to pick up the load settings.

**Unload.** Press Unload beside the loaded model in the desktop app's model list (Unload all when there are several), or
type `/unload` there or in the terminal. It frees every model on quail's llama-server, stops the servers quail started for
providers, and unloads the models quail uses in Ollama; a server you started for a provider yourself is left alone. Quail
refuses while it can see something using the model. Your next message loads it again, and its prompt cache starts cold.

When the server isn't running, quail starts it in the background, waits up to 180 s for it, and starts it again if it
stops during a turn. It keeps running after quail exits, so the next session starts with a warm cache. Its output goes
to `~/.local/share/quail/llama-server.log`. A llama-server started with `-m` (one model) on the port is refused: stop
it (`pkill llama-server`) so quail starts one for the folder. Set `start = false` to run the server yourself. Only
your own config.toml can set `[local]`; a project's `.quail/settings.toml` can't. A `[providers.local]` of your own
replaces the built-in provider, and quail won't start it. `quail doctor` and `quail models` list the folder's models
and which one is loaded.

**Each model's own values.** `/tune` shows the values of the model you are talking to, in the terminal, quail web and
the Quail app: what applies now, and what the model's maker suggests in its GGUF. Nothing changes until you change it.
The answering values (temperature, top-p, top-k, min-p, presence and repeat penalty) apply from the next request, in
every mode, and keep the prompt cache. The context window and the prompt batch size apply once the model loads again,
which quail offers to do. In a browser on quail web you can change only the answering values. Models on a server of
their own and Ollama models have only those too, and hosted models have none. The values are saved for that model:

```toml
[tune.temperature]                  # also topP, topK, minP, presencePenalty, repeatPenalty
"local/ornith-35b-gguf" = 0.6       # the model as /model names it; wins over [temperature] in every mode

[local.ctxSize]                     # the window llama-server gives it, by its name in the models folder
"ornith-35b-gguf" = 65536

[local.batchSize]                   # how many prompt tokens it reads at a time (-ub)
"ornith-35b-gguf" = 1024
```

A flag for the same thing in `[local] args` (`-c`, `-ub`) still wins, and `/tune` says so.

**Models that need another llama-server.** A model Homebrew's llama.cpp can't load (a new architecture, a patched
build) can run on a server of its own, which quail starts too. Give its provider a `start` command:

```toml
[providers.quokka]
kind    = "llama-server"
baseUrl = "http://127.0.0.1:8091/v1"
start   = ["~/source/llama.cpp-quokka/build/bin/llama-server", "-m", "~/models/quokka/Quokka-Q4_K_M.gguf",
           "--alias", "quokka", "--port", "8091", "--jinja", "-c", "32768", "-ngl", "99", "-np", "1"]
```

When a turn uses `quokka/quokka` and nothing answers on that port, quail runs the command in the background (from
your home folder, output in `~/.local/share/quail/quokka-server.log`) and waits up to 300 s for it. If it stops during a
turn, quail starts it again. The 48 GB Mac holds one large model at a time, so quail first unloads the model in its
own `[local]` server and stops any other server it started this way; a turn on a `local/…` model stops them again. While such a server runs, background jobs (grounding, titles, memory) whose `[models] fast` is a `local/…` model go
to it instead, so a second large model never loads beside it. A
server you started yourself is used as it is and never stopped. The program must be a full path (or `~/…`) and
`baseUrl` must be on 127.0.0.1, or quail says so instead of running it.

**Downloading models.** `quail pull <owner/repo> [quant]` downloads a GGUF from Hugging Face into its own folder in
`[local] models`, named after the repo and the quant: `quail pull ornith-ai/Ornith-1.5-9B-GGUF` gives
`~/models/ornith-1.5-9b-q4_k_m/`, ready as `local/ornith-1.5-9b-q4_k_m`. It picks Q4_K_M unless you name another
quant and shows each quant's size; whether a model fits in memory is left to you. It checks disk space first and
checks every file against Hugging Face's sha256. ctrl+c stops it and keeps what it fetched; run the same command to
resume (press ctrl+c twice to quit at once). `--vision` also fetches the model's vision projector.
llama-server reads the folder only when it starts, so quail restarts its server after a pull when no model is loaded,
and otherwise tells you to run `pkill llama-server` when you're done with the current one. Gated or private repos need
`HF_TOKEN`.

Some Qwen4 repos split each build in two and share the second part, an n-gram table, between every build (ISTA-DASLab's
`Qwen4-35B-A3B-GSQ-RCO-GGUF` keeps it in `ngram/`). `quail pull` treats the table as part of each build, not a quant
of its own: pulling `IQ3_XXS` fetches the build and the smallest table, saved as the build's second part, which is
where llama-server looks for it.

**`/model` does the same from inside quail.** It lists the models in `[local] models` first, with their quant, size,
and whether one is loaded or can see images, then Ollama and hosted models, and ends with **Find a model on
Hugging Face…**: search GGUF repos, read a model's summary, size, context and license, see each quant's size,
and download one (`v` adds the vision projector; esc stops and keeps what was downloaded). Then enter switches to it,
loading it first. → on an installed model shows its details, including its Hugging Face page when quail downloaded
it. quail asks Hugging Face only when you use Find or details, and keeps a repo's details for a day.

Each row of `/model` shows the model's lab, `local` or `remote`, and its price (`free`, or `$input/$output per M`
tokens). Type to filter: `local`, `remote`, `free` or a lab name (`qwen`, `anthropic`…) narrows the list.

**Images.** A model sees images when its folder also holds its vision projector (`mmproj-….gguf`, from the model's
Hugging Face repo, or `quail pull --vision`): llama-server loads it with the model. Restart llama-server after adding
one. `@shot.png` in a prompt attaches the image, in the interactive prompt, with `quail -p` and in quail web and the
desktop app. In the terminal a bare image path (a dragged-in file or a pasted path) attaches too; elsewhere it is left
as text for the tools. A message with an image for a model that can't see images isn't sent: quail says why, and
`quail -p` exits 1. Only what you type is read for `@` mentions and image paths: text piped into `quail ask` and
`quail today`'s briefing never are. An image that looks like a secret (outside the project, or under a secret-looking path)
counts as reading one, as an attached file does, so later network calls ask first. `quail
doctor` marks the models that can see images.

Model names without a `provider/` prefix (`qwen3.5:4b`) still go to Ollama. Semantic memory is off by default,
because its embedding model was an Ollama one; memory still recalls by keyword. Set `models.embed` (for example
`embeddinggemma`) to turn it back on.

Why this model and server: on this Mac, Ornith-1.5-35B-A3B on llama-server finished the bench's live tasks in 6.8 s
each, against 21.9 s for the 9B and 11.7 s on MLX ([docs/performance.md](docs/performance.md)).

### Hosted models (OpenRouter, NVIDIA NIM, Nous Research)

Any model written as `<provider>/<model>` goes to that provider's OpenAI-compatible API instead of Ollama. You can use it anywhere a model goes: `[models]`, `/model`, or `-m`.

**Connect OpenRouter** (hundreds of hosted models): create a key at https://openrouter.ai/settings/keys, then either

- run `quail setup openrouter` and paste it, or
- type `/connect openrouter` in quail (or pick "Connect openrouter…" in `/model`) and paste it there.

The key is checked with OpenRouter before it's saved, to `~/.config/quail/credentials.json`, which only you can read.
`export OPENROUTER_API_KEY=…` works too, and wins over a saved key. `quail setup openrouter --remove` forgets it, and
`quail doctor` checks that the key still works and shows the credit left.

**Pick a model:** once connected, `/model` lists OpenRouter's whole catalog next to your local models, with context
size and price per million tokens. Type to filter (`claude sonnet`, `qwen coder`, `free`). Models that can call tools
come first; the rest are marked *chat only (no tools)* and can't edit files or run commands in code mode. From the
shell, `quail models openrouter <words>` prints the same list. `/model save` makes the model you're using the
default for the current mode (it edits just that line of `config.toml`).

**Claude's prompt cache.** A conversation with a Claude model through OpenRouter asks Claude to cache what was sent, for
5 minutes after each message. If you often pause longer, keep it for an hour. Storing then costs 2 times the input price
in place of 1.25 times, also for titles and summaries, which nobody reads again:

```toml
[providers.openrouter]
body = { cache_control = { type = "ephemeral", ttl = "1h" } }
```

**Connect NVIDIA NIM** (NVIDIA's hosted models with a free development quota): create a key at
https://build.nvidia.com/settings/api-keys, then run `quail setup nvidia` or `/connect nvidia`, or
`export NVIDIA_API_KEY=…`. The key is checked without using any of the quota, and `quail doctor` checks it again.
Model names keep NVIDIA's own prefix, so they read `nvidia/<org>/<model>`, as in `nvidia/nvidia/nemotron-3.5-bolt-e4b`.
`/model` and `quail models nvidia` list the chat models. Embedding, safety and detector models are left out. NVIDIA
marks only some models as able to call tools, so a model with no mark may still call tools: try it in code mode.

```sh
quail setup nvidia                           # NVIDIA NIM: paste your nvapi-… key
quail -m nvidia/nvidia/nemotron-3.5-bolt-e4b
quail setup openrouter                       # paste your key
quail models openrouter qwen coder           # find a model
quail code -m openrouter/qwen/qwen3-coder    # use it
export NOUS_API_KEY=...                      # Nous Research: https://portal.nousresearch.com
quail -m nous/Hermes-4-70B
```

```toml
[models]
heavy = "openrouter/nousresearch/hermes-4-405b"   # escalate to a hosted model, no local GPU needed
[providers.openrouter]
models = ["nousresearch/hermes-4-405b", "qwen/qwen3-coder"]   # listed in /model
[providers.myserver]          # any other OpenAI-compatible endpoint
baseUrl = "http://localhost:8000/v1"
apiKey = "..."
```

quail reads providers when it starts, so restart it after you edit them.

For models in Ollama, use their plain names instead of a provider at Ollama's `/v1` address. quail can't set the context window through that address, and Ollama drops the start of a conversation that is too long there without saying so.

`quail models` shows each provider and whether it's connected.

## Built for small models

- Each mode has only a few tools, with flat argument schemas.
- If a model writes a tool call as text instead of using the server's tool field, quail recovers it.
- Arguments a model sends as strings, like `"3"` or `"true"`, are converted to the right type.
- Calls shaped like another agent's tools still run. A tool named `bash`, `Read` or `str_replace` runs `run_command`, `read_file` or `edit_file`, and the result says which. An argument named `file_path`, `old_str` or `cmd` is read as `path`, `old_string` or `command`. A command sent as a list of words (`["bash", "-lc", "npm test"]`) runs as that command line, and a path with a line number (`src/app.ts:42`) is read from near that line.
- Tool results say what to do next when a small model is likely to go wrong. A missing file names the project files it probably meant. A grep pattern that isn't a valid regex is searched as plain text, and one with no matches is tried again ignoring case. A lone `cd` says it doesn't carry over to the next command, `python` points to `python3`, and a server that times out in the foreground points to `background=true`. Commands can't open an editor, so `git commit` without `-m` fails at once instead of hanging.
- Edits that match except for indentation are applied anyway, and the replacement is re-indented to fit.
- When the model repeats the same call over and over, quail steps in. If the reply is interrupted, quail records that in the conversation so the model doesn't pick it back up later.
- When 78% of the usable context is full, older turns are summarized automatically. Near the limit, older tool output is replaced with a short digest the model writes of it (call the tool again for the full text), and turns that have to go are folded into the summary rather than lost.
- When a turn keeps failing, quail asks the heavy model (`models.heavy`) for advice, and hands it the turn if it fails again. By default it is the same model as the others, so set it to a bigger one to use this. A turn on a hosted model is never handed to a local one: with a local heavy model, a hosted model's turn simply isn't escalated.
- Grounding answers in the web keeps factual answers honest.
- The context window (`num_ctx`) and how long a model stays loaded (`keepAlive`) are set per model. `keepAlive` is for Ollama models: 30 minutes by default, and `"gpt-oss:20b" = "3m"` under `[keepAlive]` unloads that one 3 minutes after its last use. A hosted model (OpenRouter, NVIDIA or any OpenAI-compatible provider off this machine) takes its window from what the provider reports, from OpenRouter's and NVIDIA's catalogs or the provider's `/models` listing; a `[context]` entry for the model overrides it. You need one only for local models or a provider that doesn't say.

### Compiler and test feedback

Feedback from the compiler and tests improves a small model more than anything else, so quail closes the loop without any setup:

- **After every edit**, the file's language server checks it. Errors come back with the edit result, so the model fixes them on its next step. For C#, a resident server such as `csharp-ls` gives Roslyn diagnostics in well under a second, with no msbuild run.
- **Before a turn that changed files can finish**, quail runs the project's build. It detects the build command: `tsc --noEmit`, `cargo check`, `go build`/`go vet`, `dotnet build`, `pyright`/`mypy` or `cmake --build`. If the build fails, the condensed errors go back to the model, for up to `maxRounds` tries. Set `checks.auto = "test"` to run the tests as well: the `package.json` test script, `cargo test`, `go test`, `dotnet test`, `pytest`, or `python3 -m unittest` for Python projects with `test_*.py` files. Your own `checks.verify` command always takes priority.
- **Four optional checks**, all off by default and set in `config.toml`:
  - `checks.finishGate = true`: a code-mode turn that changed files is sent back once before it finishes. The model checks each requirement against the code, tries any new behaviour with a short inline command, checks the edge cases the task names, and follows the project's own logger, errors and helpers. It runs after `verify` passes, and `verify` runs again on any fix it leads to.
  - `checks.tryIt = true`: a code-mode turn that changed UI files (`.tsx`, `.jsx`, `.html`, `.css` and other style files, `.vue`, `.svelte`, `.astro`, `.swift`, `.xib`, `.storyboard`, `.xaml`, `.razor` and the like; test files don't count) is sent back once, after `verify` and the finish gate. The model starts what it built with `run_command background=true` and uses it like a user would: web pages through your MCP browser tools (Playwright, say), Mac apps through `screen`, and with neither, what it can check from the command line. Then it fixes what it finds, stops the background job and says what it tried and what it saw. Only your own `config.toml` can turn it on, not a project's `.quail/settings.toml`. A UI file a subagent or a shell command changed doesn't count.
  - `checks.continueOnAnnounce = true`: a reply that ends by saying what it will do next ("Let me check the logger.") without making a tool call is sent back to take that step or finish, at most twice a turn.
  - `checks.stuckNudge = true`: when a command fails again after the model edited the same file before both failures, that result asks the model to find what failed, re-read the file and say in one line what is wrong before editing again, once a turn. Built for small models that loop edit → fail → edit.

  They all work in auto mode with no extra prompts, and the transcript shows a "Finish check", "Continue" or "Try it" line when they fire.
- **Detected commands run code from the project**, so they ask once, the same as `run_command`. In auto mode they run inside the sandbox.

### Code intelligence

- **`code_nav`** asks the language server for a symbol's definition (with its code), references, hover type, implementations, diagnostics or a file outline. The model gives a name and a file; quail works out the position. Servers are found automatically, and set per extension under `[lsp]`:

  | Language | Servers |
  | --- | --- |
  | TypeScript | the project's TypeScript 7 `tsc --lsp`; typescript-language-server or vtsls when the project has an older `typescript`; otherwise the TypeScript 7 quail ships with |
  | Python | basedpyright, pyright, pylsp |
  | Go | gopls |
  | Rust | rust-analyzer |
  | C# | csharp-ls, roslyn-language-server, OmniSharp |
  | C/C++ | clangd |
  | Others | jdtls, ruby-lsp, intelephense, lua-language-server, zls |

  A server supplied by the project (`node_modules/.bin`, or a `PATH` entry inside it) starts only after `/trust` or `quail trust`, and a changed binary needs trust again. quail prefers an otherwise available system server until then. In a project without its own `typescript` package, quail checks TypeScript with the TypeScript 7 it ships with; plain `.js` files are type-checked only when the project turns on `checkJs`. Without a tsconfig.json or jsconfig.json, quail shows only high-confidence errors after an edit (syntax errors, unknown names, wrong argument counts, missing exports or relative imports, missing properties); add a tsconfig.json to see every error. Language servers get a minimal environment (`PATH`, `HOME`, locale and the like) plus where toolchains live (`DOTNET_ROOT`, `JAVA_HOME`, `GOPATH`, `GOFLAGS`, `CARGO_HOME`, `RUSTUP_*`, `VIRTUAL_ENV` and similar), never your keys or tokens. If a language server fails to start, quail says so once per folder. Without a server, `code_nav` falls back to the repo map and plain-text search, and says so.
- **The repo map** is built with tree-sitter (the Aider approach). It holds every definition with its signature, and files that the rest of the code uses most come first, within a fixed budget. Languages: TS/JS, Python, Go, Rust, C#, Java, C/C++, Ruby, PHP and Bash.
- **Exact API reference (`api_docs`)**: point `[apiDocs] paths` at .NET XML doc files (the SolidWorks interop `*.xml` files next to the DLLs, for example), `.json`/`.jsonl` dumps or markdown notes. You can also drop them in `.quail/apidocs/`. Docs for API names in your message are added to it automatically (`auto = false` under `[apiDocs]` turns that off). When the compiler says a type has no such member, the closest real members are added to the error. Fine-tune a model for style; look up the facts.

### Fast on local hardware

In an agent loop every tool step resends the whole conversation, so on a local GPU most of the wall-clock time goes
to re-reading the prompt (prefill), not to writing the answer. quail is built so the server can reuse its KV cache:

- **One request assembler.** The system prompt and tool list are frozen at the session's first request; history is
  append-only and serialized canonically (tool-call arguments keep the order the model wrote them in, because the chat
  template renders them that way). Clock, git status, plan and job notices ride on the newest message. Each request
  extends the previous one byte for byte — including across plan mode, compaction summaries and subagents.
- **Same `num_ctx` everywhere.** On Ollama a different `num_ctx` reloads the model and empties its cache; every call
  for a model (including memory, grounding and compaction) sends the same value, or none with a pinned profile.
- **Compaction that keeps the cache.** It triggers at 78% of the *usable* context and compacts to ~35%, at most once per
  few requests (`trigger`, `target` and `cooldownSteps` under `[compaction]`). The summary is a continuation of the
  conversation on the same model (a cache hit), and comes back as pinned facts — task, constraints, decisions, files,
  progress — kept verbatim. Older tool output in the kept turns becomes a short digest written in a separate small
  request; if the model stalls on one, quail removes the output instead and asks for no digests for a few steps.
- **Subagents share the parent's prefix,** so their first request is mostly cached; results come back structured.
- **Thinking where it helps.** The router thinks after your message and after failures, not when carrying on after a
  successful read (`policy = "fixed"` under `[thinking]` turns the router off). Some templates (gpt-oss) re-read the
  whole prompt when thinking switches; quail notices, remembers it per model and keeps thinking fixed for that model
  only (`quail doctor` lists them). When the router's own switch caused it, quail web and the desktop app show a small
  "Thinking changed" chip with the details in its tooltip; when your switch did, they say so in full. A watchdog (a time
  limit, `watchdog.requestSec`, three times as long while a hosted provider signals that it is still busy, a decode
  cap and a loop detector) cancels runaway requests and retries once without
  thinking. The decode cap (`watchdog.maxTokens`, 32768, plus the reasoning budget at low or medium thinking) applies to
  local models only: a hosted model thinks as long as its provider allows. The loop detector reads tool-call arguments
  too, so a `write_file` that repeats one block is stopped long before the cap.
- **Bounded tool output.** Each tool result has a token cap; the rest is saved to a scratch file the model can read.

The status bar shows how much of the session came from the cache (`↻ 96% cached`). Under each answer, in the terminal,
quail web and the desktop app, a stats line gives tokens, tok/s, time to first token, prefill time, cached share and the
request count (in the page it sits beside the answer's time and shows when you point at the turn); ctrl+o in the terminal, or pressing the line in the page, breaks it down per request (time to first token,
prefill and decode speed, model load, speculative drafts accepted). `/perf` sums it for the session. Everything is also logged locally, one JSON line per request
(`~/.local/share/quail/telemetry/`, `telemetry = false` to turn off); `quail stats` summarizes it per model. The log holds counts, timings, costs and hashes, not your prompts; each request's
hash is an HMAC under a random key kept in `~/.local/share/quail/telemetry.key` (readable only by you), so a shared
telemetry file can't be checked against a guessed prompt.

If the model has to reload in the middle of a turn because another program is using Ollama with a different model
(an eval, another chat app), quail says so once per session and names that model: each step reloads while both run.
Close the other program, or set `OLLAMA_MAX_LOADED_MODELS=2` if both fit in memory. `quail stats` splits reloads by
cause: another program, quail's own model switches (handing a turn to the heavy model, the fast model, embeddings), or
unknown.

#### Measure: `quail bench`

```sh
quail bench run -m ornith-1.5:9b          # forced replay of recorded sessions + 10 live coding tasks
quail bench verify                        # every request must extend the previous one (rendered on llama-server)
quail bench context                       # how deep the model still finds facts → the compaction budget
quail bench resume                        # what a subagent costs the parent (slot eviction)
quail bench compare bench/baseline.json ~/.local/share/quail/bench/results/<new>.json
```

Forced replay sends recorded sessions verbatim with one generated token per request, so cache and prefill numbers
compare exactly across settings and servers. Live mode runs real tasks at temperature 0 and checks them. Changes are
judged by wall-clock time per task with no drop in success. Measurements and the decisions taken from them are in
[docs/performance.md](docs/performance.md).

#### Pin it: `quail profile`

```sh
quail profile pin ornith-1.5:9b --ctx 131072     # a pinned tag + profile: digest, template, num_ctx, KV, slots
quail profile use ornith-1.5-9b-128k
quail profile check                              # compare with the running server (loads the model)
```

With an active profile quail never sends `num_ctx` (it lives in the pinned Modelfile) and refuses to start when the
server has drifted — a different context size, template or model build silently throws the cache away. `quail
profile llama` profiles a running llama.cpp server, and `quail profile serve` launches one from a profile.

#### llama.cpp's server

```toml
[providers.llama]
kind = "llama-server"            # exact cache counters, /tokenize, /apply-template, template kwargs
baseUrl = "http://127.0.0.1:8080/v1"
[models]
code = "llama/ornith"
```

### Edits, not rewrites

- `edit_file` replaces exact text and accepts several edits per call. They are applied all together or not at all.
- When `old_string` doesn't match, the error shows the closest lines in the file, with line numbers, so the model can copy them exactly.
- A successful edit echoes the changed lines, so the next edit doesn't need another read.
- Placeholders such as `// ... existing code ...` are rejected.
- `write_file` won't overwrite an existing file longer than `edits.maxRewriteLines` (40 by default), or one the model hasn't been shown in full.
- `write_file` with `append: true` adds to the end of a file, so a long new file can be written in parts. It asks for approval exactly as a plain write does.
- A long failing test run (vitest, jest, node:test, pytest, unittest or cargo) reaches the model as each failing test's name, first error and first stack frame in your project. The full output is saved to a file named in the result.
- Aider-style `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` blocks written as text are applied as edits.

## Desktop app

Quail.app runs quail's engine on this Mac and shows quail web's pages in native windows, so a conversation there has
what the terminal has here: the local model on llama-server, the MCP servers in config.toml, any folder in your home
folder, screen control, Reminders, Calendar and the sandbox. It uses your usual config.toml, keys, sessions and memory. There is
no sign-in and nothing listens on a network port. It is a personal build for this Mac, never notarised or distributed.

```sh
npm run desktop:app                      # builds dist/Quail-darwin-arm64/Quail.app
open dist/Quail-darwin-arm64/Quail.app
node scripts/desktop-smoke.mjs           # checks a build without a window: prints "smoke: ok"
npm run desktop                          # runs the app from the checkout, without packaging
```

Make the "Quail Local Signing" certificate once in Keychain Access ([docs/desktop/app.md](docs/desktop/app.md) has the
steps) and every build is signed the same way, so macOS keeps Quail's Screen Recording, Accessibility and Reminders
permissions across rebuilds. Without it the build signs ad hoc, warns, and macOS asks again after each rebuild.

Open a folder with ⌘O, Open Recent, Home's folder picker or Projects, or drop it on the Dock icon or a window. Files
dropped on a conversation are mentioned in the message box (`@notes.md`), up to 20 at a time, and pictures are
attached; quail reads the files when you send.
Closing a window never stops its conversation: an approval waits for you, the Dock badge counts the approvals
waiting in every conversation, and a notification (following `ui.notify` and `ui.notifyAfter`) names the folder,
never a file, a command or the model's words. ⌘Q asks first while a turn runs. Settings can change the machine
settings a browser can't (`local.*`, auto-approve, the sandbox, permissions and your mail account), shows where
config.toml is, and shows the engine's last output whenever it has stopped unexpectedly. `/say` reads answers aloud, and
macOS Dictation types for you.

**Sidebar.** The sidebar has no logo: its top row holds the window's buttons and a round sidebar button that hides
it (the same button after the window's buttons brings it back, and Quail remembers which). On macOS 26 and later it is
real Liquid Glass, the system's own glass panel floating in the sidebar's column: `npm run desktop` and
`desktop:app` build the small native add-on that draws it (`dist/desktop-glass.node`, with the Mac's clang). On an
older Mac, or if the add-on can't load, the sidebar is a dark frosted tint instead.

**Markdown.** Quail is also a Markdown reader and editor. A `.md` file opened from Finder, with `open`, Open With or
File ▸ Open File… (⌥⌘O) gets a window of its own showing it rendered; Edit puts an editor beside a live preview and
⌘S saves. Closing with unsaved changes asks first, and a file another app saved meanwhile is never overwritten
without asking. To make Quail the Mac's default app for Markdown, build it, then run `npm run
desktop:default-markdown` once; it stays the default across rebuilds.

**Money.** The Money page keeps your accounts, spending, budgets, bills and investments, from statements you download
from your bank (CSV, OFX or QFX). A preview shows what an import adds, and it can be undone. You can also ask about it in
a chat, which then stays on this Mac. [Money](docs/guide/money.md) has the details.

**Mac integration.** While a turn runs in any conversation the app keeps the Mac from idling to sleep (the display
may still sleep), and a logout or shut down quits without asking, saving everything. A menu-bar icon shows idle, busy,
waiting for you (with the count) or a reply ready while you were away, and its menu lists those conversations: click one
to go there. The Dock icon's menu has New Conversation and your five latest folders. Control-Option-Space brings Quail forward to its
message box from any app; Control-Option-D does the same and starts or stops dictation. Settings' theme sets the
app's title bars, menus and glass too. Settings ▸ Keys stores API keys (`OPENROUTER_API_KEY`, `FIRECRAWL_API_KEY` and
the other keys quail reads) encrypted with your login Keychain in `~/Library/Application Support/Quail/keys.json`; a
stored key reaches the engine at once and wins over your shell's. Image files copied in Finder paste into the message
box, and the + under it offers Screenshot…, which attaches a picture of a window or screen (it needs Screen
Recording). [docs/desktop/app.md](docs/desktop/app.md) has the details.

**Terminal.** View ▸ Terminal (⌃`) or the terminal button in a conversation opens your login shell (`$SHELL -l`) in
the conversation's folder, beside the transcript. It is Ghostty's terminal core (libghostty-vt, built for the web as
[ghostty-web](https://github.com/coder/ghostty-web)) drawn in the window; the shell is run by the app, never by the
engine, and quail never types in it. ⌘C copies a selection, ⌘V pastes, ⌘K clears. **Attach to message** (⌘⇧A while the
terminal has focus) puts the selection, or the screen and up to 200 lines of scrollback, into the message box as a
`text` block for you to trim and send. Closing the pane or the window ends its shell, and ⌘Q asks first while a
command is running in one. The terminal opens on Home too (⌃` or the terminal button after the Model picker), in the
project you picked or, with none, the folder a new conversation would use; when your first message starts the
conversation, the pane moves into it with the same shell still running. quail web has no terminal.

**Changes.** In code and work conversations, the button in the top-right corner, `/diff` on its own, or View ▸ Changes
(⌃⇧G) in the app opens a pane beside the transcript with the patch of what the conversation changed in its folder, the same ground
`/diff` covers. **This session** compares with the conversation's first checkpoint and **Last turn** with the start of
the latest turn; with no checkpoints it compares the working tree with git's `HEAD`. The pane follows the changes as
they happen: it reads them again every two seconds while the window is in view (mid-turn edits and ones made in an
editor show up without a Refresh), when a turn ends, and when you press Refresh. Each file folds and shows its +/− counts and old and new line numbers. A patch too
large to send whole shows its first files and says the rest were left out; `/diff` in the terminal shows them all. quail
web has the pane too, and there the chips under a turn's steps open it at the file they name.

**Find any action.** Press ⌘P (View ▸ Find Action…) to find a page, a command or something the window does by its name;
Enter does it, and each row shows its shortcut or `/command`. Words from a title find that conversation, however old. What
you were writing stays in the message box, and an approval that waits stays unanswered. quail web has it too, on ⌘P or
Ctrl+P.

**Right-click and keys.** Right-click text for spellings, Look Up and Copy, a link or a picture to copy it, and a
conversation for its menu (in the browser too). ⌃⌘S hides or shows the sidebar, ⌘[ and ⌘] go back and forward, and ⌥⌘↑ and
⌥⌘↓ go to the conversation above and below. Help ▸ Keyboard Shortcuts (⌘/) lists them all.

**Find.** Edit ▸ Find… (⌘F) searches the conversation or document in the window, marks every match and counts them;
⌘G and ⇧⌘G step through and Esc closes it. Text in a folded step is not searched until you open the step.

**Keeping several conversations going.** The sidebar marks a conversation that is running with a ring and one that
waits for your answer with a diamond, whether or not a window shows it. What you typed in a message box is kept, until you
quit, when you open another conversation. Esc stops the turn when nothing else is open to close; a message that was
queued behind it then has a Send button. Home opens in the mode and folder you last started in.

The SwiftUI Mac app it replaces (`npm run mac:app`, [docs/desktop/swift-app.md](docs/desktop/swift-app.md)) stays
buildable until it is removed.

## iPhone app

A native Swift app in `ios/` that shows quail web's own page full screen, so the interface is the one you know. A
deploy updates it the next time the page loads; swipe the app away and open it again to get it at once. It talks to
the cloud engine at https://quail.fly, not to the Mac's. You build it with Xcode and install it on your own phone, which
needs iOS 26; a free Apple account is enough.

1. In Xcode › Settings › Apple Accounts, add your account; under Manage Certificates, add an Apple Development
   certificate if there is none. Its Organizational Unit in Keychain Access is your team's ID.
2. Copy `ios/Config/Local.example.xcconfig` to `ios/Config/Local.xcconfig` (git ignores it) and fill in that ID. If
   Apple refuses the bundle id `fly.quail.app`, set your own in the same file.
3. Open `ios/Quail.xcodeproj`, pick your iPhone and press Run. The first time, turn on Developer Mode on the phone
   and trust your certificate under Settings › General › VPN & Device Management.
4. In the app, press **Sign in with Safari**, use your passkey in the sheet and press **Sign in the app**.

A free account's build stops opening after about a week: press Run in Xcode again, and you stay signed in. The app
appears as "iPhone app" under Signed-in devices in quail web's Settings, where you can sign it out.

- **Server address.** iOS Settings › Apps › Quail. It must be `https://` and a host, or `http://localhost:port` for the
  simulator.
- **Links** to other sites, phone numbers and email addresses open in Safari, Phone and Mail when you tap them. The
  app itself never leaves quail's address.
- **When the server doesn't answer** the app says "Can't reach quail" and keeps your sign-in; press Try again.
- **What the assistant may do** takes your passkey to change, which the app can't use: open quail in Safari for that.
  Turning something off works in the app too.
- **Left out for now:** notifications and an icon badge (they need Apple's paid program), the share sheet, widgets,
  saving files from the page, and iPad.

## Develop

```sh
npm run build      # esbuild → dist/quail.js and the web client
npm run build:all  # every artifact: the CLI, the web client and, on a Mac, the desktop app
                   #   --check runs `npm run check` first, --no-mac skips the app, --swift adds the SwiftUI app
npm run web        # quail web at http://localhost:4318
npm run check      # Biome, tsc and the full test suite
npm run ios:test   # the iPhone app's rules (Swift, not part of check)
npm run ios:build  # build the iPhone app for the simulator
npm run deploy     # check, then deploy quail web to Fly.io
```

[docs/building.md](docs/building.md) lists every command, from building to deploying.
