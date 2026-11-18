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
| `quail -c` / `quail code -c` | Continue the last session in this directory |
| `quail models` | List models and which role each one plays |
| `quail memory [list\|add\|rm]` | Manage what quail remembers |
| `quail config` | Create the config file and print its path |

**In the app:** `/help`, `/model`, `/heavy`, `/think`, `/auto`, `/clear`, `/compact`, `/resume`, `/undo`, `/memory`, `/todos`, `/config`.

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

`/undo` reverts the last file change.

quail also reads `QUAIL.md`, `AGENTS.md` or `CLAUDE.md` from the project root as project instructions.

### Assistant mode

quail saves lasting facts you tell it ("I prefer metric units") to long-term memory and brings them into every new chat. Notes and todos live in the same local SQLite database (`~/.local/share/quail/quail.db`). Write free-form instructions for its personality in `~/.config/quail/persona.md`.

### Web

`fetch_url` works without any setup. Web search needs one of these:
- `OLLAMA_API_KEY` (Ollama's web search)
- `BRAVE_API_KEY`
- a SearXNG instance set as `web.searxngUrl` in the config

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
- The context window (`num_ctx`) and how long a model stays loaded (`keep_alive`) are set per model. For example, the 27B model unloads quickly so it doesn't keep 18 GB of memory tied up.

## Develop

```sh
npm run build      # esbuild → dist/quail.js
npm run typecheck
npm test
```
