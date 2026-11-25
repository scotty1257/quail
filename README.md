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
| `quail code --auto -p "…"` | Headless run for scripts, cron or git hooks. The answer goes to stdout, tool activity to stderr. Add `--output-format json` or `stream-json` for machine-readable output |
| `quail code --worktree[=name]` | Work in an isolated git worktree on branch `quail/<name>` |
| `quail code --plan` | Start in plan mode: investigate read-only, then approve a plan |
| `quail trust` | Trust this project's `.quail/settings.toml` (hooks, checks, allow rules) |
| `quail eval` | Benchmark your models on quail's own tasks |
| `quail -c` / `quail code -c` | Continue the last session in this directory |
| `quail models` | List models and which role each one plays |
| `quail memory [list\|add\|rm]` | Manage what quail remembers |
| `quail config` | Create the config file and print its path |

**In the app:** `/help`, `/model`, `/heavy`, `/think`, `/auto`, `/plan`, `/agents`, `/jobs`, `/permissions`, `/trust`, `/web`, `/rewind`, `/undo`, `/clear`, `/compact`, `/resume`, `/sessions <search>`, `/copy [code]`, `/export`, `/memory`, `/todos`, `/config`, plus your own commands.

**In the input box:**
- `@path` attaches a file, or a folder's listing, to your message. Tab completes paths using fuzzy matching.
- `!cmd` runs a shell command yourself and adds its output to the conversation, so you can say "fix that" next.

To attach an image, drag it into the terminal or paste its path. This needs a model with vision, such as qwen3.5 or nemotron.

**Keys:**
- `enter` sends.
- `shift+enter`, `alt+enter`, `ctrl+j` or a trailing `\` adds a new line.
- `esc` interrupts a reply.
- `shift+tab` cycles through ask first → auto → plan mode (code mode).
- `tab` completes slash commands and `@paths`. `↑`/`↓` choose from the list.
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

**Plan mode** (`shift+tab` twice, `/plan` or `--plan`) is read-only. quail investigates, then shows you a numbered plan. You can approve it and let quail edit freely, approve it but still review each edit, or send it back with changes. Small models often write the plan as plain text instead of calling the tool; quail treats a numbered list as the proposed plan either way.

**The plan tool.** For tasks with three or more steps, the model writes a plan and ticks steps off. quail shows the plan back to the model on every step (it isn't saved into the conversation), so a small model doesn't lose track. Progress appears in the status line (`▤ 2/5`) and above the input while quail works.

**Subagents.** The `task` tool gives a job to an agent that works in its own fresh context and returns only a short report. A codebase search can fill a 16k context in a few calls, and this keeps it small. The built-in agents are:
- `explore`: read-only search that answers with `path:line` locations.
- `general`: can edit and run commands, with the same approvals and sandbox as the main session.

To add your own agent, put a Markdown file in `~/.config/quail/agents/` or `.quail/agents/`. The file body is the agent's prompt. Frontmatter sets the rest:

```markdown
---
description: Reviews a diff for bugs
tools: read_file, grep, run_command
model: qwen3.8:27b-mlx
---
You are a careful reviewer. …
```

Subagents use the session's current model, so nothing has to swap in. To use a different one, set `models.agent` or `model:` in the agent file.

**Background commands.** `run_command background=true` starts dev servers and watchers without blocking the turn. The model reads their output and stops them with the `jobs` tool. You can do the same with `/jobs`, `/jobs <n>` and `/jobs kill <n>`. When a background job ends, the model is told on its next step. Jobs are stopped when quail exits.

**Worktrees.** `quail code --worktree` (or `--worktree=name`) creates `.quail/worktrees/<name>` on branch `quail/<name>` and works there, so your checkout is never touched. That folder is added to `.git/info/exclude`. On exit, a worktree with no changes is removed. One with changes or commits is kept, and quail prints how to merge or discard it.

**Fresh git status.** The code-mode system prompt never changes during a session, so Ollama can keep reusing it from its cache. The current branch and `git status` are sent with your message instead, and only when they've changed.

### Permissions, checks and hooks

All three go in `~/.config/quail/config.toml`, or per project in `.quail/settings.toml` (same keys):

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

- **Rules** are `tool` or `tool(pattern)`. For files, the pattern is a glob on the project-relative path. For `run_command` it's the command, and a compound command (`a && b`) is allowed only if every part matches. Commands with `$(…)`, backticks or redirects are never allowed automatically. When quail asks for approval, "always allow … in this project" saves a narrow rule such as `run_command(npm run*)`. Dangerous commands still ask.
- **Checks** are how quail verifies the model's work. If `afterEdit` fails, the errors go back right away. If `verify` fails, the model can't finish: it gets the failure output and has to fix it, up to `maxRounds` times.
- **Hooks** get event JSON on stdin and `QUAIL_TOOL`, `QUAIL_FILE`, `QUAIL_COMMAND` and `QUAIL_PROJECT_DIR` as environment variables. What the exit code does:
  - **0:** for `UserPromptSubmit`, stdout is added to the prompt.
  - **2:** the hook blocks the action. A `PreToolUse` hook stops the call, a `PostToolUse` hook sends its stderr to the model as feedback, and a `Stop` hook makes the model keep going.
  - **Anything else:** quail shows you a warning and carries on.
- **Trust:** a project's `.quail/settings.toml` can run commands, so its hooks, checks and allow rules only apply after you run `/trust` or `quail trust`. Changing the file means you have to trust it again. Its deny and ask rules always apply.

### Status line

The status line shows:
- the permission mode (ask first, auto or plan)
- the git branch, or the worktree's branch
- the model and whether thinking is on
- plan progress and running background jobs
- tokens/s and how full the context is

Set `statusLine = "some command"` to show your own text on the right. The command gets the session as JSON on stdin.

### Scriptable output

`-p` with `--output-format json` prints a single object at the end: `result`, `is_error`, `session_id`, `model`, `tool_calls`, `usage`, `duration_ms`.

`--output-format stream-json` prints one JSON event per line as things happen (`start`, `text`, `assistant`, `tool_start`, `tool_progress`, `tool_end`, `plan`, `notice`), then a final `result` line.

`--allow` and `--deny` add permission rules for a single run:

```sh
quail code -p "run the tests and fix failures" --allow "run_command(npm test*)" --allow "edit_file(src/**)" --output-format json
```

The exit code is 0 on success, 1 on an error, and 2 if a call was skipped because it needed approval.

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
