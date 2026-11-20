# quail

A terminal harness for small local LLMs running on [Ollama](https://ollama.com). It has three modes: ask questions, write code, and talk to a personal assistant that remembers you.

```
╭──────────────────────────────────────────────────────╮
│     ╭╮    quail v0.1.0                               │
│    ▟◉▶    code · qwen3.5:4b                          │
│   ▟██▛    ~/repos/my-app                             │
│    ╹╹     shift+tab: auto mode · /help for commands  │
╰──────────────────────────────────────────────────────╯
```

## Install

```sh
npm install
npm run build
npm link          # puts `quail` on your PATH (undo with: npm unlink -g quail)
```

Requires Node 22.13+ and a running Ollama.

## Use

| | |
|---|---|
| `quail` | Personal assistant: memory, notes, todos, web |
| `quail code` | Coding agent in the current directory |
| `quail ask "…"` | One-shot answer. Pipe input in: `git diff \| quail ask "review this"` |
| `quail today` | Morning briefing: calendar, Apple Reminders, todos, weather |
| `quail cmd "…"` | Suggest a shell command. Better: the `??` widget (below) |
| `quail code --auto -p "…"` | Headless run for scripts, cron or git hooks. The answer goes to stdout, tool activity to stderr |
| `quail eval` | Benchmark your models on quail's own tasks |
| `quail -c` / `quail code -c` | Continue the last session in this directory |
| `quail models` | List models and which role each one plays |
| `quail memory [list\|add\|rm]` | Manage what quail remembers |
| `quail config` | Create the config file and print its path |

**In the app:** `/help`, `/model`, `/heavy`, `/think`, `/auto`, `/web`, `/rewind`, `/undo`, `/clear`, `/compact`, `/resume`, `/sessions <search>`, `/copy [code]`, `/export`, `/memory`, `/todos`, `/config`, plus your own commands.

To attach an image, drag it into the terminal or paste its path. This needs a model with vision, such as qwen3.5 or nemotron.

**Keys:**
- `enter` sends.
- `shift+enter`, `alt+enter`, `ctrl+j` or a trailing `\` adds a new line.
- `esc` interrupts a reply.
- `shift+tab` toggles auto mode.
- `↑`/`↓` scroll through history.
- `ctrl+c` twice quits.

### Code mode and auto mode

Code mode can read, search, edit and write files and run commands. Reading is always allowed. Edits and commands show a diff or the command first and wait for your OK. You can approve each one, approve that tool for the rest of the session, or decline and tell quail what to do instead.

**Auto mode** (`shift+tab`, `/auto` or `--auto`) approves edits and commands automatically. Some things still ask first, even in auto mode:
- `rm -rf`
- `sudo`
- `git push`, `git reset --hard`, and other destructive git commands
- piping `curl` into a shell
- `kill`
- writes outside the project

In auto mode, commands quail approves on its own run in a **macOS sandbox** (`sandbox-exec`). They can write only inside the project, temp folders and package caches. Network access stays on so installs work.

**Checkpoints.** quail snapshots the project before every code turn into a private git repo. Your own `.git` is never touched. `/rewind` restores the files *and* the conversation to before any turn, and deletes files created since then. `/undo` reverts just the last edit.

**The heavy model takes over.** If the small model keeps failing within one turn (tool errors, failing commands, repeated calls, empty replies), quail unloads it, hands the turn to `models.heavy`, then switches back for the next turn. Set how many failures it takes with `escalateAfter`. Use `/heavy` to switch manually.

quail also includes a **code map** in its context: top-level functions and classes per file, so the model knows where things are without reading everything.

quail also reads `QUAIL.md`, `AGENTS.md` or `CLAUDE.md` from the project root as project instructions.

### Assistant mode

Assistant mode has memory, notes, todos and **Apple Reminders**. "Remind me at 5pm to call mom" creates a real reminder that syncs to your phone.

quail saves lasting facts you tell it ("I prefer metric units") to long-term memory and brings them into every new chat. Memory search uses meaning, not just keywords (`embeddinggemma`, combined with keyword search). quail checks new facts against old ones: a duplicate is skipped, and an update replaces the old fact ("moved to Lisbon" replaces "lives in Porto"). When you leave a chat, it suggests anything worth remembering for you to approve. Notes and todos live in the same local SQLite database (`~/.local/share/quail/quail.db`). Write free-form instructions for its personality in `~/.config/quail/persona.md`.

### Web and grounding

`fetch_url` works without any setup. Web search needs one of these (`quail setup search` explains each and tests it):
- `OLLAMA_API_KEY` (Ollama's web search)
- `BRAVE_API_KEY`
- a SearXNG instance set as `web.searxngUrl` in the config

Once search works, **grounding** checks facts before answering. In ask and chat, the fast model decides whether a question depends on real-world facts. If it does, quail searches, reads the top pages, and the answer cites them as [1], [2]. Small models make up facts confidently, and this is the fix. `/web` cycles through `off`, `auto` and `always`.

### Shell: `??`

```sh
echo 'eval "$(quail shell-init zsh)"' >> ~/.zshrc
```

Type `?? find png files bigger than 5MB` and press Enter. The line turns into the command, ready to edit and run.

### Custom commands

Drop Markdown prompts in `~/.config/quail/commands/` or `.quail/commands/`:

```markdown
---
description: Review staged changes
model: qwen3.8:27b-mlx
---
Review this diff for bugs and risky changes. Focus: $ARGUMENTS
!`git diff --cached`
```

`/review error handling` runs it. `$ARGUMENTS` is replaced with what you type after the command, and each `` !`cmd` `` is replaced with the command's output.

### Choosing models: `quail eval`

`quail eval` runs 11 tasks that are checked automatically:
- **code:** fix a bug, add a function, rename across files. The tests must pass.
- **assistant:** save a memory, add a todo, read todos back. quail checks the database.
- **ask:** arithmetic, time math, unit conversion, code, strict JSON.

It prints a pass/time table per model. Your real memories and todos are never touched.

```sh
quail eval --models qwen3.5:4b,nemotron-3.5-bolt:e4b --suite code,assistant
```

## Config

`~/.config/quail/config.toml`. Every key is optional:

```toml
userName = "Scott"
[models]
chat  = "qwen3.5:4b"
code  = "qwen3.5:4b"
heavy = "qwen3.8:27b-mlx"
[think]
code = true
[context]
default = 16384
```

## Built for small models

- Each mode has only a few tools, with flat argument schemas.
- If a model writes a tool call as text instead of using Ollama's tool field, quail recovers it.
- Arguments a model sends as strings, like `"3"` or `"true"`, are converted to the right type.
- Edits that match except for indentation are applied anyway, and the replacement is re-indented to fit.
- When the model repeats the same call over and over, quail steps in. If the reply is interrupted, quail records that in the conversation so the model doesn't pick it back up later.
- When the context window is 75% full, older turns are summarized automatically.
- When a turn keeps failing, the 27B model takes over for that turn.
- Grounding answers in the web keeps factual answers honest.
- The context window (`num_ctx`) and how long a model stays loaded (`keep_alive`) are set per model. For example, the 27B model unloads quickly so it doesn't keep 18 GB of memory tied up.

## Develop

```sh
npm run build      # esbuild → dist/quail.js
npm run typecheck
npm test
```
