# quail — plan

A local-first harness for local models, run through llama.cpp's `llama-server`, with three ways to use it:

| Mode | Command | What it does |
|---|---|---|
| Ask | `quail ask "..."` / `cat f \| quail ask "..."` | One-shot Q&A, streams the answer, exits. Pipe-friendly. |
| Chat / assistant | `quail` (or `quail chat`) | Interactive REPL with a persona, persistent memory, and personal tools (notes, todos, time, files). |
| Code | `quail code` | Agent loop in the current directory: reads files, proposes edits, runs commands, with your approval. |

All three share one core: a model client (llama-server, Ollama or OpenRouter), a tool registry, an agent loop, and a
SQLite store. The terminal, `quail web` and the desktop app are front ends to it.

---

## 1. Design principles (small models are the constraint)

Small models (2–9B) fail in specific ways. The harness should compensate rather than expect a frontier model's behaviour:

1. **Few tools per mode.** Give each mode 4–8 tools at most. Small models choose badly from long tool lists.
2. **Short, strict schemas.** Flat arguments, enums where possible, clear one-line descriptions.
3. **Forgiving tool-call parsing.** Use Ollama's native `tools` field, but fall back to pulling JSON out of plain text when a model writes the call in prose or a code fence.
4. **Structured output when it matters.** Use Ollama's `format` (JSON schema) for anything the harness has to parse, like memory extraction or plans.
5. **Simple edit format.** Use SEARCH/REPLACE blocks, not unified diffs. Retry with the error message when a search block doesn't match.
6. **Check the work.** In code mode, run the project's tests or linter after edits and feed failures back to the model.
7. **Manage context carefully.** Set `num_ctx` explicitly per model, count tokens, and summarize older turns before the limit instead of silently dropping them.
8. **The human approves risky actions.** File writes and shell commands need confirmation, with an allowlist for safe ones.

---

## 2. Tech stack (decided)

- **TypeScript on Node 22.13+** (Node 26 here), bundled with **esbuild** into `dist/quail.js`.
- **Ink 8** (React for terminals) for the UI. Finished output goes into `<Static>`, so only the live reply re-renders.
- A custom **Markdown → ANSI** renderer built on `marked`'s lexer: syntax-highlighted code blocks, box-drawn tables, themed lists and quotes.
- **`ollama`** (ollama-js) for streaming, tools, thinking and abort.
- **zod 4** for tool schemas (`z.toJSONSchema`) and argument validation.
- The built-in **`node:sqlite`** with FTS5 for sessions, memory, notes and todos. There is no native addon.
- **smol-toml** for the config, and **vitest** for tests.

Paths:
- Config: `~/.config/quail/config.toml`, plus `persona.md`
- Data: `~/.local/share/quail/quail.db`
- Per project: `QUAIL.md` / `AGENTS.md` / `CLAUDE.md`

## 3. Models (measured on the 48 GB Mac, 2026-12-11)

| Role | Default | Why |
|---|---|---|
| ask, chat, code, heavy, fast | `local/ornith-35b-gguf`: Ornith-1.5-35B-A3B Q4_K_M on llama-server | 6.8 s per live bench task, 10/10, 86 tok/s (docs/performance.md, "48 GB Mac"). The router keeps one model in memory, so every role shares it and nothing swaps. |
| embeddings | off (`embed = ""`) | The old default was an Ollama model. Memory recalls by keyword; set `models.embed` to turn semantic search back on. |

The server is configured in `[local]` and started by quail (src/models/llamastart.ts). Bare model names still go to Ollama;
`<provider>/<id>` goes to a provider. Switch models with `/model <name>` in the REPL and `-m` on the CLI.

---

## 4. Architecture

docs/architecture.md has the layer map, the dependency rules (enforced by test/layering.test.ts), the prefix freeze,
and recipes for adding a tool, config key, slash command, desktop frame or backend.

## 5. Status

**Done (v0.1):**
- Phases 0–5: project setup, `ask`, the chat app with saved sessions, tools and the agent loop, code mode with approvals, auto mode and `/undo`, and the assistant with memory, notes and todos.
- Web tools: `fetch_url` always works, and web search works with an Ollama, Brave or SearXNG key or URL.
- Tested end to end in a pseudo-terminal. qwen3.5:4b, nemotron-3.5-bolt:e4b and the LFM2.5 coding model each fixed a failing test in auto mode.

**Done (v0.2):**
- **The heavy model takes over** when a turn keeps failing: tool errors, failing commands, repeated calls or empty replies. The small model is unloaded first and comes back for the next turn.
- **`quail eval`**: 11 tasks that are checked automatically, across code, assistant and ask, with results saved as JSON.
- **Grounding answers in the web**: the fast model decides whether a question needs a search, then quail searches, reads the top pages and cites them. `quail setup search` walks through providers.
- **Checkpoints**: a hidden git repo per project snapshots each turn, and `/rewind` restores files and the conversation together.
- **The `??` shell widget** (`quail cmd`, `quail shell-init`).
- **A code map**: regex symbol extraction for about 12 languages, added to code mode's context.
- **Semantic memory**: `embeddinggemma` combined with keyword search. A fast-model judge spots duplicates and updates, and you approve suggested memories at the end of a chat.
- **Images**: drag a file in, with a check that the model has vision.
- **Custom slash commands**: `$ARGUMENTS` and `` !`shell` `` expansion, plus per-command model and think settings.
- **Headless mode** with `-p`.
- **Loading the model in the background** at startup.
- **Apple Reminders as a tool**, and **`quail today`**: calendar, reminders, todos and weather.
- **Sandboxed auto mode** using macOS `sandbox-exec`, which allows writes only in the project, temp folders and caches.
- **Polish**: resumed sessions show proper tool labels, plus `/copy`, `/export`, `/sessions <search>`, and blocking commands that change state mid-turn.
- **Agent-loop tests** against a fake Ollama server: escalation, approvals, interrupts and rewind.

**Done (v0.3):**
- **Subagents**: a `task` tool with the built-in `explore` (read-only) and `general` agents, plus custom agents from `.quail/agents/*.md`. Each runs in a fresh context, and the parent sees only the report.
- **Plan mode**: read-only, with an approval dialog (approve with auto mode, approve with ask first, or send back with changes). A plan written as plain text is accepted too, since small models often skip the tool call.
- **The plan tool**: the plan is shown to the model on every step without being saved into the conversation, and its progress appears in the UI.
- **Background commands**: `run_command background=true`, the `jobs` tool, `/jobs`, and a note to the model when a job exits.
- **Permission rules**: allow, ask and deny globs, compound commands checked part by part, approvals saved per project, and `--allow`/`--deny` on the command line.
- **Hooks**: PreToolUse, PostToolUse, UserPromptSubmit and Stop, using Claude Code's exit-code conventions.
- **Automatic checks**: `afterEdit` and `verify`, with up to `maxRounds` fix rounds.
- **Project settings**: `.quail/settings.toml`, which needs trust (by content hash) before its hooks, checks or allow rules run.
- **Input**: fuzzy `@path` completion and attachment, `!cmd` shell mode, and a selectable suggestion list.
- **`--worktree`**: isolated branches under `.quail/worktrees/`, removed automatically on exit if nothing changed.
- **Fresh git status** with each turn, so the system prompt stays the same and can be cached.
- **A richer status line**, plus a custom `statusLine` command.
- **`--output-format json|stream-json`** for scripts.

**v0.4 — working list** (each item: implement, test, commit to main, tick here):
- [x] Mouse-wheel scrolling in fullscreen and live progress (tokens, tools, per-tool time, command output).
- [x] Turn total time in the stats line, and a bell + terminal title when a long turn finishes (`ui.notify`).
- [x] `ctrl+r` reverse search through input history (kept across sessions in `history.jsonl`).
- [x] `esc esc` clears the input when idle; `ctrl+l` redraws the screen.
- [x] `/retry`: drop the last exchange and run the same message again.
- [x] `/diff`: show what changed in the working tree (or since the session started), coloured.
- [x] `/context`: where the context goes — system prompt, tool schemas, history, pinned facts.
- [x] `quail doctor` / `/doctor`: Ollama reachable, models pulled, config valid, git, sandbox, terminal.
- [x] Config validation: unknown keys and wrong types are reported at startup with their path.
- [x] Paste an image from the clipboard (`ctrl+v`, macOS).
- [x] `/say`: read replies aloud with `say` (voice output).
- [x] MCP client: stdio servers from `[mcp.servers]`, their tools as long-tail tools, `/mcp` to list them.
- [x] Model routing from `quail eval` history: `quail eval --suggest` recommends a model per mode.

**v0.4 — second batch:**
- [x] Start Ollama automatically when it isn't running (local host, `ollama` installed).
- [x] A missing model offers to pull it (with progress) instead of exiting.
- [x] Large pastes collapse to a `[pasted N lines]` chip in the input; the full text is sent.
- [x] `ctrl+o` shows the last tool's full output in the transcript.
- [x] `/rename <title>`, and `quail sessions` (list, rm, prune old ones).
- [x] Fullscreen: `shift+PgUp`/`shift+PgDn` jump to the top/bottom of the transcript.
- [x] Memory fit: `/model` and `quail doctor` flag models too big for this machine's RAM. Removed 2026-12-12: quail shows sizes and leaves fit to the user.
- [x] MCP over HTTP (`url =`, streamable HTTP transport).
- [x] "Reading the prompt" while a large uncached prompt is prefilled, with its size.
- [x] macOS notification (not just the bell) when a long turn ends (`ui.notify = "system"`).

**v0.4 — third batch:**
- [x] Approval dialog: long diffs fit the screen (the options stay visible); PgUp/PgDn scroll the preview.
- [x] Telemetry keeps 90 days (`telemetryDays`) instead of growing forever.
- [x] Checkpoint housekeeping: drop shadow repos of projects unused for 30 days; compact big ones.
- [x] `ctrl+←`/`ctrl+→` move by word in the input.
- [x] `ctrl+z` suspends quail to the shell; `fg` brings it back intact.
- [x] If Ollama dies mid-session, restart it and retry the request once.
- [x] `↑` in an empty input while busy takes back the last queued follow-up to edit.
- [x] `/copy <n>` copies the n-th code block of the last answer; `/copy list` shows them.
- [x] `quail doctor` reports how much disk quail uses and how to reclaim it.
- [x] Faster startup: measure time to first frame and lazy-load what the first frame doesn't need.

**v0.4 — fourth batch (hardening):**
- [x] Messages quail adds as the user (plan approval, automatic checks, stop hooks) are no longer taken for yours by `/retry`, resumed transcripts, titles or `/context`.
- [x] Mouse reports split across two reads are reassembled instead of leaking into the input.
- [x] Input history skips huge entries (big pastes) instead of filling `history.jsonl`.
- [x] The terminal title names the project (`quail · repo`), so several quail tabs can be told apart.
- [x] Review every change in this round for leaks and edge cases; fix what turns up.

**v0.4 — fifth batch:**
- [x] `ctrl+g` writes the message in `$EDITOR` (for long prompts), then puts it back in the input.
- [x] Type to filter the pickers (`/model`, `/resume`, `/rewind`).
- [x] File paths in tool lines and diffs are clickable (OSC 8 hyperlinks) where the terminal supports it.
- [x] Edit a proposed shell command before approving it (`e` in the approval dialog).
- [x] Readable on light terminal backgrounds: detect the background and use darker greys.

**v0.4 — sixth batch:**
- [x] Fullscreen CPU while busy: finished items are rendered to text once and only the visible rows go to Ink; the spinner ticks at 120 ms (≈27% → ≈8% CPU while waiting on a command).
- [x] Waiting for an approval shows in the title ("⏸ … waiting for you") and rings/notifies once the turn has run past `notifyAfter`; the original title is now really restored on exit.
- [x] Chat remembers facts about the people and pets in your life, also when mentioned in passing (remember-fact eval: ~59% → 10/10).
- [x] A shell-style line in config.toml (`KEY=value`) is skipped with a warning instead of stopping quail from starting.
- [x] Connect OpenRouter and choose a model: `quail setup openrouter` / `/connect` (key checked, saved privately), the full catalog in `/model` and `quail models openrouter`, a key check in `quail doctor`.
- [x] README covers everything added in v0.4 (and the image/vision sentence is back where it belongs).
- [x] Checked inline mode, idle CPU and resizing with the new viewport (all fine); row selection is a tested pure function.

**v0.5 — engineering programme.** Run lead-led and subagent-produced (CLAUDE.md, "Engineering workflow"). Each
phase finishes before the next starts, apart from items marked parallel. IDs refer to the audit findings of
2026-11-27: SEC (tools and permissions), AGENT (agent loop and backends), UI (terminal UI and CLI), MISC (store,
config and the remaining modules), and the architecture report's steps (A, S, C).

*Phase 0 — foundations (done):*
- [x] Uncommitted work committed as logical commits: Firecrawl, location tools, planner/worker subagents, memory fit, the new look.
- [x] Biome for formatting and lint (120 columns), `npm run check` / `npm run fix`, `biome ci` in CI, `.git-blame-ignore-revs`.
- [x] Every recommended lint finding fixed, except the hook-dependency warnings (all four reviewed: intentional).
- [x] CLAUDE.md: the definition of done, the workflow and the gotchas.
- [x] vitest and Biome see only this checkout (agent worktrees had added 2,192 duplicate tests).
- [x] The hooks example in the generated config.toml is valid TOML; a test parses every example.

*Phase 1 — security (wave 1 running in parallel):*
- [x] SEC-1/2/3: one shell-line analyser for `classifyCommand` and the permission rules. Today a newline, `&`, `env`, `rg --pre`, `find -fprint` or `git diff --output` makes a command "safe" or slips past deny rules.
- [x] SEC-4: `quail serve` needs a bearer token, checks Host and Origin, needs JSON, gets auto mode only with `--auto`, and keeps cwd inside the launch directory.
- [x] SEC-6: writes that go through a symlink out of the project, and writes to `.git/`, `.quail/`, `.envrc` or `.husky/`, always ask; reading secret files (`~/.ssh`, `~/.aws`, credentials.json, …) always asks.
- [x] SEC-9: `/undo` refuses to overwrite later edits; edits refuse binary and non-UTF-8 files, keep a BOM and write atomically.
- [x] SEC-7/8/11 + UI-6: project slash commands' `` !`cmd` `` needs trust; trust is keyed by project and hash; LSP binaries from the repo need trust; bash `??` no longer runs the command at once; custom-command `$` handling and argument expansion.
- [x] SEC-5: `fetch_url` asks for local and private addresses and refuses redirects or DNS answers that lead into them.
- [x] Wave 2: SEC-13 (SIGKILL after SIGTERM), SEC-10 (no PATH directories writable in the sandbox; refuse $HOME as the project), SEC-12 (path rules on the real path, `~`, all read tools), SEC-8 rest (hooks and checks sandboxed in auto mode), SEC-14 (deleting memories, notes or todos asks), SEC-15 (data files 0600, directories 0700).
- [x] Phase 1 leftovers (the home-folder startup notice came with UI wave A): headless `quail -p` runs the permission sweep; `@`-mentions go through read rules; `code_nav` hover and the repo map leave out files deny rules cover.

*Phase 2 — correctness:*
- [x] AGENT-1/5/9/10/12/13 (agent loop; wave 1): the repeat guard resets after a successful write, strikes count consecutive failures, the prefix is frozen after the repo map, there are no false thinking-toggle detections, compaction and reports have a watchdog, and checkpoints work when commits are signed.
- [x] AGENT-2/3/4/7/8/11 (backends; wave 1): a stale key after `/connect`, warmup at the wrong num_ctx, "tool" in a 4xx disabling tools, truncated streams accepted as complete, timeouts reported as "can't reach Ollama", and tool-call wrappers in text.
- [x] AGENT-6: a progress event for tool-call deltas, so the watchdog never cuts off a long healthy call.
- [x] Test isolation: no test touches the real ~/.config/quail or ~/.local/share/quail (paths are read at import time, before the tests set QUAIL_DATA_DIR).
- [x] UI wave A (terminal state and safety): UI-1 (an explicit shutdown, cleanup on signals), UI-2 (`/exit` aborts the running turn), UI-3 (the approval dialog ignores type-ahead and ctrl/meta keys), UI-4 (`/resume` keeps `--allow`/`--deny`, plan mode and think), UI-10 (no leaked worktrees), UI-11 (non-TTY paths).
- [x] UI wave B (input and transcript): UI-5 (slash arguments keep their whitespace), UI-7 (the queue drains after `/compact` and `!cmd` and keeps model, think and images), UI-8 (editing by grapheme; forward Delete), UI-9 (tabs in pastes), UI-13 (the banner after `/clear`), UI-14 (`/diff` with `---` lines and quoted paths), UI-15 (`tildify`, `duration`, width-aware truncation).
- [x] Agent-loop leftovers: a manual `/compact` whose summary stalls says "Nothing to compact yet"; `/context` before the first turn freezes the prefix early (with the regex repo map).
- [x] UI-12: render only the rows the viewport needs; memoise completion; highlight only the tail of a live code block.
- [x] MISC findings (audit redone 2026-11-28; the first list was lost):
  - ~~Batch A~~ (done) (store, memory, credentials, config): MISC-1 (high) the DB handle is cached before its schema is made and there's no busy timeout, so a second quail process can poison or crash it; MISC-8 unescaped `LIKE` in `sessions rm` (`%%%%` deletes every session) and `-r`; MISC-5 a `userName` with regex characters breaks memory saving; MISC-3 a corrupt credentials.json is overwritten and writes aren't atomic; MISC-4 `OLLAMA_HOST` isn't normalised (`127.0.0.1:11434` breaks profile checks); MISC-12 one failed embed call turns semantic memory off for the session; MISC-13 embeddings of different lengths compared; MISC-17 an out-of-range config value is kept; MISC-16 config.toml rewrites aren't atomic or private.
  - ~~Batch B~~ (done; a snapshotted file that later grows past 50 MB is still included) (long-lived processes): MISC-2 an HTTP MCP reply that fails mid-body crashes quail, and MCP requests never time out; MISC-18 a failed LSP start is cached forever; MISC-15 `quail serve` keeps reading an oversized body and never expires sessions; MISC-14 checkpoints snapshot ~/Downloads-style folders and big media.
  - ~~Batch C~~ (done) (input, network, macOS): MISC-6 `@/dev/zero` or an unreadable file breaks the send; MISC-7 today's events sorted as text in 12-hour locales; MISC-10 impossible reminder dates roll over; MISC-11 a bad search-hit URL fails the turn; MISC-9 profile and bench requests have no timeout; MISC-19 eval/bench wipe tables without checking the DB is a temp one; MISC-20 the apidocs index build is quadratic.

*Phase 3 — architecture and readability (behaviour-preserving, one step per commit, `npm run check` after each):*
- [x] C1: `src/paths.ts` (directories as functions). This breaks the config → providers → credentials cycle and removes every import-time `DATA_DIR` read.
- [x] A shared sandboxed spawn (`src/sandbox.ts`), so settings.ts no longer imports tools/shell.ts.
- [x] Shared helpers in `src/util/` (format, text, json, hash), one `USER_AGENT`, one `completeFast`.
- [x] session.ts S1–S10 (run() ~680 → 88 lines; session.ts 1,604 → 1,227 — the rest is call sequencing tied to private state, kept for readability): events.ts, report.ts, `continuation()`, `TurnState`, `Watchdog`, `RequestRecorder`, compaction, the tool-call pipeline, `finishStep()`, `AutoCheckGate`. Target ~450 lines, `run()` ~150.
- [x] app.tsx A1–A11 (2,143 → 466 lines; slash.ts at 761 and turn.tsx at 521 could split further, e.g. the /model picker): status bar, clipboard, deduplicate `bottom`, mentions, `useTranscript`, `useViewport`, `useTerminalChrome`, `TurnView`, a slash-command registry, submit/keys, connect box. Target ~500 lines.
- [x] cli.tsx C0 (a headless test: done, test/headless.test.ts), C2–C5: headless.ts, `src/cli/*` commands, typed args with an "unknown command" error, interactive.tsx.
- [x] Layering (done, including src/agent):
  - session.ts imports `resolvePath` from `../pathutil` and `todayString` from `../clock`; then drop the re-exports in tools/fs.ts and tools/personal.ts.
  - DEFAULTS copies in session.ts: `compaction ?? {…}` (two places), `watchdog ?? {…}`, `tools?.surface ?? 'core'`, `thinking?.policy ?? 'router'`, `tools?.maxOutputTokens ?? 4000`.
  - `normalizeText` moves out of src/agent/request.ts (into src/util/), so tools/output.ts stops importing the agent layer.
  - `risk` on `tool_call`/`tool_result` events, so `toolRisk` in ui/turn.tsx and the `'exec'` fallback in ui/transcript.ts stop guessing.
  - Accepted exceptions to "nothing outside src/ui imports it": interactive.tsx, cli/setup.ts and cli/memory.ts (Markdown printing), pinned in test/layering.test.ts.
- [x] The rest: location, lsp, mcp, apidocs, bench and doctor split by responsibility (done); no fallbacks that copy `DEFAULTS` and a shared `test/helpers.ts` (done outside src/agent); code-mode prompt as arrays of lines (done). Dead exports done (the three named, `repoIndex`/`invalidateRepoIndex`, and 58 file-local helpers un-exported; src/agent left for the owner). Left: the re-exports of `formatDiagnostics` (lsp.ts) and `missingMemberHints` (apidocs.ts) once session.ts imports the submodules.

*From real use (2026-11-28), done:*
- [x] Plain `quail` in a git repo starts code mode; `/code` and `/chat` carry the conversation across; the status bar names the mode; `-c` continues the newest session in any mode. (Users ran chat mode in project folders and got "I can't build that".)
- [x] The `/` list reaches every command (it showed 10 of ~37), scrolls, and matches help text.
- [x] Memory extraction skips technical details of the work; prompts never ask for secrets and do the work instead of handing out steps; reading shell startup files asks.
- [x] Heavy default `gpt-oss:20b` (13 GB; the 27B ran out of GPU memory on 24 GB). Checked at a 26K-token prompt.
- [x] Thinking routing per model: quail detects and remembers models whose template re-reads the prompt when thinking switches (2 hits, 30-day expiry), so `policy = "fixed"` isn't needed. Live: ornith tool steps 0 reasoning tokens, 97–99% cached.
- [x] `quail stats` shows which tools fail and why (`tools` on each telemetry record).

*Phase 4 — features (proposed; the order is the owner's call):*
- [x] Voice input with whisper.cpp (push-to-talk in the input box; `[voice]` config).
- [x] Network egress after secrets: once a turn has read a secret or an outside-the-project file, network tools ask (closes the read-then-exfiltrate path that SEC-5 leaves open by default).
- [x] `/undo` and `/rewind` conflicts show a diff of what would be lost, with an explicit "overwrite" choice.
- [x] `quail` with a mistyped subcommand says "unknown command" and suggests the nearest one, instead of starting a chat.
- [x] A fail-closed option for PreToolUse hooks (`failClosed = true`): a hook that crashes or times out blocks the call.

**v0.6: coding ability and diff quality** (charted on the wayfinder map, scotty1257/quail#1; terms in GLOSSARY.md).
Every item must move a number on `quail eval --suite v06` (ornith-1.5:9b, the primary model) or `v06-small`
(qwen3.5:4b), judged with `quail eval compare` on the same build and seeds. gpt-oss:20b is checked for no regression.
A lever may add at most +30% wall-clock per task and must never break the cache prefix.

Baseline (levers off, 3 runs, 2026-11-30): ornith 83% pass@1, clean 83%; qwen 88%, clean 88%. Diffs are nearly
always clean: **task success on multi-file changes is the gap**, not diff quality.

Measured noise: qwen ran twice with an identical effective setup and moved −10 points (95% interval −20 to +1).
At 3 runs × 14 tasks, only a change of about 15 points or more is believable for qwen; use `--runs 6` or more for it.

Done:
- [x] Eval suite v06 (24 tasks: 10 single-file, 8 multi-file JS/TS with conventions, 6 Python), repeats with seeds,
  paired `compare` with a 95% interval, mechanical diff-quality checks (clean pass@1), `--record` transcripts.
- [x] **TypeScript diagnostics in projects without `typescript`** (fix, c5858b3). typescript-language-server could
  not start without a workspace typescript, so checks after edits were silently off. quail now falls back to its own
  TypeScript 7. Measured with the config override that does the same: app-add-handler 0% → 67% (the model now sees
  `Cannot find name 'NotFoundError'` and adds the import), ornith +4 points overall (−3 to +11), wall-clock unchanged.

Shipped-build check (2026-11-30, 3 runs): ornith 81% (the override arm with the same diagnostics, minus the noise
filter, got 88%; −7, interval −14 to 0, mostly run-to-run noise — ornith's 3-run noise is about ±7 too). Pooled over
the two diagnostics arms (6 runs) against levers off: app-add-handler 0/3 → 3/6, overall ≈ +1.5 points. The mechanism
is verified (the model reads `Cannot find name` and adds the import); the overall gain is small because the runs that
now import correctly then fail on **semantic** mistakes the `check` field shows: sign-in checked after the lookup
(404 instead of 401), a partial update dropping the body, the query string kept in a log message. gpt-oss:20b with
diagnostics off → on: 79% → 90% (+12, interval −3 to +27): no regression.

Work list, in order:
1. **Type-check plain JS after edits.** Half done. TypeScript 7's language server has no setting for implicit
   `checkJs` (probed: initializationOptions, workspace/configuration, didChangeConfiguration), and even with a
   jsconfig the app-add-error mistake (`users.has(email)` against `has(field, value)`) isn't reported: `users` comes
   from an untyped parameter, and JS parameters are optional. Shipped instead: in projects without a tsconfig, only
   high-confidence errors are shown (unknown names, argument counts, missing exports, syntax), dropping the strict-mode
   noise the eval saw. Open: app-add-error needs a different lever (it never runs a test of the duplicate case);
   `// @ts-check` prepended to what quail sends the server would catch unknown names in `.js` at the cost of shifting
   positions for code_nav.
2. [x] **Record the hidden check's output** in `--record` (which assertion failed). Failure analysis currently
   needs the hidden tests re-run by hand. No eval number; it makes every later item cheaper.
3. [x] **Retry once when the backend can't parse a tool call** (Ollama's `XML syntax error … unexpected EOF`
   ended a qwen run after one step), as quail already does for a reply cut off mid-stream. Number: no runs end
   with `error` on v06-small across 6 runs.
4. **Semantic misses on multi-file changes** (now the largest category, readable from the `check` field): the
   model edits correctly but misreads part of the request. The finish check (a self-review) didn't help, so the next
   candidates are cheaper and mechanical: restating the request's numbered requirements in the plan step, or asking
   for one new test per stated rule before finishing. Specify with 6-run ornith data; judge on the app tasks.
   Planned in detail as v0.7 item 1.
5. **Flailing to the step limit** (qwen implement-lru and app-add-error, 2–3 runs per arm): a decomposition or
   re-read-before-edit lever, specified after items 1–4 with `--runs 6` data on qwen. Planned as v0.7 item 2.

Measured and kept off (switches stay for later experiments):
- `checks.finishGate` (the finish check): ornith +1 (−6 to +9), qwen −2 (−11 to +6), and wall-clock **+114%** /
  +62%. The model followed it but it caught nothing the tests didn't; it breaks the cost ceiling.
- `checks.continueOnAnnounce`: fired 0 times in 72 runs; no evidence either way.

Not in v0.6: a code-in-JSON vs fenced-block edit A/B (edit-match loops: 1 in ~400 runs), best-of-n (over the cost
ceiling), an LLM judge for diff quality (clean pass@1 isn't the gap), a retrieval corpus (one convention miss).

**v0.7 status (2026-11-30):** shipped on main: item 1a (egress: a script the model just wrote to a temp folder,
after three security reviews narrowed it to one exact line shape), item 2's switch (`checks.stuckNudge`, off),
item 3 (fetch_url failure reasons), item 4 (compact on the current model before a handover; never summarize on an
overflowing context), item 5 (reload notice and causes). Not done: the eval runs that judge 1a and the stuck nudge
(both need the GPU free of other Ollama clients: 6-run ornith v06 off/on for 1a, 6-run qwen v06-small off/on for
the nudge), then item 1b (`checks.requirements`), specified from the post-1a failures.

**v0.7: finish the coding levers, and fixes from real use** (planned 2026-11-30). Items 1–2 carry v0.6 items 4–5;
items 3–5 come from `quail stats` over the owner's last 7 days. The v0.6 rules hold for 1–2: judged with
`quail eval compare` on one build and seed set, at most +30% wall-clock per task, the cache prefix unchanged
(`quail bench verify`), gpt-oss:20b checked for no regression. Each item ships behind its own commit with a test.

*Order and how to run it.* Evals use the GPU and their wall-clock is part of the result, so nothing else runs on the
GPU or runs `npm run check` while an eval arm runs. That sets the order:
- **Phase A (code only, one parallel wave, disjoint files):** item 3 (`src/agent/failures.ts`, `src/tools/web.ts`)
  and item 5 (`src/llm/`, `src/telemetry/index.ts`, a notice in the session). No eval needed.
- **Phase B (GPU, short):** item 4, reproduced and checked with `quail bench`, not the eval.
- **Phase C (GPU, long, ~8 h):** item 1. Implementers may write code between arms, not during them.
- **Phase D (GPU, ~4 h):** item 2, on the build that carries item 1's decision.

1. **Semantic misses on multi-file changes** (ornith-1.5:9b, the v06 app tasks).
   - *Evidence.* On the shipped build the failing runs edit the right files but miss one rule of the request: sign-in
     checked after the lookup (404 instead of 401), a partial update dropping the body, the query string kept in a
     log message. The finish check (a free-form self-review) caught none of these and cost +114% wall-clock.
   - *Step 1, specify (~2 h GPU).* `quail eval --suite v06 --runs 6 --record` on ornith with today's defaults. Sort
     every failing run by the `check` field into: rule missed, rule misread, edit broken, ran out of steps. Write the
     counts here. If "rule missed or misread" is under half of the failures, stop and re-plan from the largest class.
   - *Step 1 result (2026-11-30, from the existing recordings instead of a new run: the owner had a quail session on
     the GPU).* The shipped arm's 14 failures, read from diff, transcript and `check`: **6 cut off by a declined
     command** (the egress guard counted the model's own `/tmp/debug.mjs` as reading outside the project, so the
     next `node`/`python3 -c` asked, the eval answered no, and a "no" ends the turn; both app-fix-pagination failures
     ended with an empty diff this way); 5 rule missed or misread (update-note ×3 incl. partial update and the owner
     check, log-unknown-route ×2 interpolating instead of the app's structured fields, py-report reading the wrong
     quantity); 2 the model's own new store method disagreeing with its call site (app-add-error); 1 step limit.
     Over all 288 recorded ornith runs, 25 had a declined call and 12 of the 46 failures did (qwen: 3 of 20,
     gpt-oss 0). By the rule above the declined commands come first: **item 1a**, below. The requirements lever
     stays item 1b, judged after 1a ships, since 1a changes the baseline.
   - *Item 1a: a file the conversation itself wrote doesn't taint.* A path written by a truncating redirect (`>`)
     earlier in the same command, or by an earlier call whose file is unchanged since (same inode, size, mtime),
     counts like a project file: its content is what the model's own command printed, which it could have seen on
     stdout anyway. `>>` onto an existing file, secret paths and `.env` files still taint. Judged by: no declined
     calls on v06 caused by the model's own files, and the off/on pass@1 on the next GPU run.
   - *Step 2 (item 1b), build two variants behind `checks.requirements = "off" | "list" | "tests"`, default `off`.*
     `list`: the code-mode prompt asks the model, in its first plan, to write the request's rules as numbered plan
     items, one rule each; before `finish`, quail shows the plan items still open (once per turn) through the per-step
     plan block, which already sits outside the cached prefix. `tests`: as `list`, and a turn that changed source files
     but added no test asks once for one test per rule. Both reuse the plan tool and the `AutoCheckGate` round limit;
     neither adds a tool or touches the system prompt per turn (the prompt line is fixed, so the prefix stays frozen).
     Messages quail sends are appended with `kind: 'harness'`.
   - *Step 3, judge (~6 h GPU).* Three arms on the same build, `--runs 6`: off, list, tests. Adopt the cheaper variant
     that has app-task pass@1 at least +8 points against off with the 95% interval's lower bound above −5 overall,
     wall-clock within +30%, and `bench verify` clean. Then one gpt-oss:20b off/on pair (3 runs). If neither variant
     qualifies, record the numbers under "Measured and kept off" and leave the switch.
   - *Tests.* The prompt line is present only when the switch is on; open plan items are listed before finish; the
     test-per-rule ask fires at most once and only when source changed without a test; the prefix is byte-identical
     across steps with the switch on.

2. **Flailing to the step limit** (qwen3.5:4b, v06-small).
   - *Evidence.* implement-lru and app-fix-pagination timed out at 240 s and app-add-error spent 120 s before failing
     (2–3 runs per arm). The model keeps editing without re-reading or running anything new.
   - *Step 1, specify (~1 h GPU).* `--runs 6 --record` on qwen with item 1's decision applied. For each run that hits the
     step limit or time limit, count the steps since the last passing command, repeated edits to one file, and
     whether it re-read the file between failed edits. Write the counts here.
   - *Step 1 result (2026-11-30, from the 126 recorded qwen runs over three arms, no new run).* 15 ended at the step
     limit (10 failed, 5 passed on the last step). About 12 loop edit → test fails → edit the same file → fails again:
     implement-lru (4) and config-defaults (1) up to six times, all failed; app-fix-pagination and app-add-error (7)
     across one or two files, some editing tests the prompt said to leave alone. rename-across-files (3, all passed)
     looped on `edit_file` no-match instead. So variant (a) is built first (in progress).
   - *Step 2, build behind `checks.stuckNudge = false`.* Pick by the counts: (a) after two failed edits or test runs
     on the same file in a row, the next tool result asks the model to read the file and state the cause in one
     line before editing again; or (b) after N steps (from the data, likely 8) with no passing command, quail asks
     for a three-line note of what fails, why and the next step. One nudge per turn, carried in tool results or the
     per-step block, never the prefix. It complements the repeat guard (`src/agent/repeats.ts`), which catches
     identical calls, not different edits that fail the same way.
   - *Step 3, judge (~2 h GPU).* off/on, `--runs 6`. Adopt if runs ending at a step or time limit drop by half or more
     and pass@1 isn't lower beyond noise (qwen's 6-run noise is about ±7), wall-clock within +30%. ornith
     no-regression pair, 3 runs.
   - *Tests.* The counter resets on a passing command and a successful read; the nudge fires once; it never fires
     for the first failure.

3. **Say why `fetch_url` fails, then fix the main cause.** 6 of 13 ornith calls failed last week, all recorded
   as `other`, so the cause can't be seen.
   - *Build.* `fetchReadable` throws typed errors. Telemetry gets new failure kinds: `http_status` (4xx/5xx, with the
     code), `timeout` (the 25 s limit; reuses the kind run_command has), `blocked` (a refused private address or
     redirect), `bad_url`. A page that converts to under ~200 characters of text (a script-only page) is now a failure
     of kind `empty_page`, not a success, and its message says the page needs JavaScript and to search for another
     source. A 404's message says the address doesn't exist and to search instead of guessing a URL (small models
     invent URLs). `quail stats` shows the codes.
   - *Tests.* Against a local `node:http` server: 404, 500, slow (timeout shortened through an option), script-only
     HTML, plain text, redirect to a private address. Each maps to its kind and message.
   - *Then.* After a week of the owner's use, read `quail stats`; if one kind is above half the failures and its fix
     isn't covered above, plan it here.

4. **gpt-oss:20b loses its prompt cache in long chats.** It got 59% of prompt tokens from cache last week (other
   models 85–92%), and it's the model hard turns are handed to.
   - *Evidence in telemetry.* Two prefix breaks in chat at about 32K tokens, at messages 56 and 78 (a message far
     back in the history changed), and three full re-reads of short prompts (2.7K–3.2K tokens, 0 cached) in chat
     and code.
   - *Telemetry read (2026-11-30).* Most of the misses are expected cold starts, not breaks: 10 of gpt-oss's 106
     requests reloaded the model (it's the heavy model, loaded on demand) and they account for 45% of its uncached
     tokens; most of the rest are the first request after a compaction (history rewritten on purpose) or a handover.
     The two real breaks both sit next to a compaction at about 32K tokens: at 21:29 a compaction step was followed by
     a 32,273-token request that broke at message 56 with nothing cached, so that compaction didn't shrink the
     history. So step 1 targets compaction near a full context, and the 85% target applies to steps after the first
     request of a handover, not to cold starts.
   - *Cause found (2026-11-30, from code and telemetry; no repro needed).* The small models run with num_ctx 131072,
     gpt-oss with 32768 (budget ≈24.5K). `strike()` hands a failing turn to the heavy model without checking that the
     conversation fits, so 32K+ conversations reached gpt-oss and Ollama silently cut their front off (cache 0, the
     "breaks" at messages 56 and 78). The next step then compacted on gpt-oss as a continuation of that overflowing
     conversation: both such requests ended with `length` at exactly 32,768 tokens (32,384 + 384, 32,087 + 681), so
     the summary was cut off and the history stayed too big. **Fix (in progress):** compact on the current model before
     the handover, down to the heavy model's budget; if that fails, don't hand over and say why; never request a
     summary from a model whose last prompt already overflowed its num_ctx (trim instead). The steps below stay as
     the fallback if the fix doesn't move the number.
   - *Step 1, find the change.* When `prefixBreak` is a number, the recorder writes the old and new version of that
     message to `prefix-breaks.jsonl` in the data folder (from `src/paths.ts`, 0600, the last 20 entries kept),
     clipped to 2,000 characters each. quail has no debug log yet; this file is the smallest thing that shows the
     diff. Reproduce with a 20-turn chat bench on
     gpt-oss (the forced bench where possible), plus a turn that fails a tool and hands back to the small model.
     Likely suspects to check first: compaction or tool-output trimming rewriting an old message, the reasoning
     field of earlier assistant messages being dropped or re-serialised (gpt-oss's template handles past reasoning
     differently), and the 5 reloads that happened on compaction steps.
   - *Step 2, fix* the cause found, with a test that fails before it. Number: on that bench, 0 prefix breaks and 85% or
     more of prompt tokens from cache; `quail bench verify` clean for gpt-oss and ornith.

5. **Say when another program makes Ollama swap models.** On 2026-11-30 the 128k ornith model was reloaded on 13
   tool steps in a row (5–14 s each, once 102 s) while an eval used a different model on the same GPU. Nothing told
   the user. quail's own model switches (handing over to the heavy model, the fast model, embeddings) cause
   reloads too, and those are expected.
   - *Build.* After a reload in the middle of a turn (not the turn's first request) taking over 2 s, quail asks Ollama
     which models are loaded (`/api/ps`). If a model quail didn't send this turn is loaded, it shows one notice per
     session: "ornith-1.5:9b was reloaded mid-turn (8.3 s): another program is using Ollama with qwen3.5:4b. Each
     step reloads while both run. Close the other program, or set OLLAMA_MAX_LOADED_MODELS=2 if both fit in
     memory." Telemetry records the cause (`reloadCause: own | other | unknown`) and `quail stats` splits reloads by
     it, so quail's own switches can be measured separately.
   - *Tests.* With the fake Ollama: a mid-turn reload with a foreign model in `/api/ps` shows the notice once; a reload
     right after quail itself switched models doesn't; a failing `/api/ps` call shows nothing.

Not in v0.7: a different edit format, best-of-n, an LLM judge, a retrieval corpus (reasons under v0.6), and
run_command failures (mostly real test failures, the model doing its job).

**v0.8: llama-server by default, on the 48 GB Mac** (planned 2026-12-11). quail is a personal tool on one 48 GB
Mac (CLAUDE.md). The engine and model were chosen by measurement (docs/performance.md, "48 GB Mac"): llama-server
with Ornith-1.5-35B-A3B, 6.8 s per live task against 21.9 s for the 9B and 11.7 s on MLX. Ollama stays as an option
for bare model names but stops being the default.

1. [x] **A local OpenAI-compatible server needs no API key.** A provider whose `baseUrl` is on this machine
   (localhost, 127.0.0.1, ::1) runs without a key; `listProviders` shows it ready. Found running mlx_lm.server.
2. [x] **`quail bench` exits non-zero when a run fails.** A backend error printed ✗ and exited 0.
3. [x] **llama-server is the default backend.** A `[local]` config table (GGUF path, port, server args, `start`)
   defines a built-in `local` provider of kind llama-server; every mode's default model is `local/…`. When the
   server isn't running, quail starts it in the background from that table (logs in the data folder) and waits for
   `/health`, as `startOllama` does for Ollama; it restarts it when it stops mid-turn. `quail doctor` checks
   llama-server, the model file and the server instead of Ollama for local models. Semantic memory's embedding
   model is off by default (it was an Ollama model).
4. [x] **Docs.** README's setup and models sections, PLAN §3, CHANGELOG.

**Remediation for 0.4.0 (2026-12-11/12): done.** An audit of the whole app found leaks, data-loss paths, unsafe
defaults and docs that described features that didn't exist. Fixed and landed on main, with tests (CHANGELOG
0.4.0 has the user-facing list):
- [x] Release truth: one version (0.4.0) everywhere, nothing machine-specific in `npm pack`, no npm publish.
- [x] Data loss: `/rewind` never reverts the user's own edits, survives `/resume`, restores ignored files quail
  wrote, reports partial failures; a corrupt `quail.db` is moved aside; memory updates are atomic.
- [x] Terminal safety and UI: OSC/C1 stripping, scrollback kept on inline resize, contrast, screen-reader output,
  live accent colours, picker digits, a narrow status bar.
- [x] Security defaults: stdio MCP and language servers get a minimal environment (`inheritEnv` opts in);
  project agents and instructions need `/trust`; text-recovered tool calls always ask; keyed telemetry hashes;
  grep taint; scrubbed checkpoint git; private-redirect pinning.
- [x] Mac app: relaunch resumes conversations, edit a proposed command, notifications follow `ui.notify`,
  transcript memoised, network risk named, capability check, VoiceOver announcements, engine log in Settings.
- [x] Architecture: `classify.ts` out of `shell.ts`, `turn.ts` and `egresspolicy.ts` out of `session.ts`, slash
  handlers in `src/ui/slash/`, agent-loop retries (busy providers, lost servers during summaries), docs/architecture.md.
- Decided against, with reasons recorded: exact token counting in the loop (docs/performance.md 4.1), per-message
  serialization caches (4.6), a separate reminder message (`Session.writeReminder`).

- [x] quail on the web and a memory that knows you (2026-12-12): memory saved as you talk,
  with kinds, people, history, undo, episodes and a profile; one engine process serving many conversations to many
  clients (the hub); `quail web` with passkeys, the browser client and every terminal feature mapped
  (docs/web/browser-contract.md); deployed to Fly.io at https://quail.fly (docs/web/deploy.md); the Mac's memory
  syncs with it (`quail remote login`).
- [x] quail web looks like quail (2026-12-12): the bird, wordmark, egg, palette and motion maths moved to `src/art/`,
  which the terminal and the browser both import; a stepped twilight, a light theme and pixel-frosted glass in the
  one tokenised stylesheet; a left rail, a phone drawer, a terminal-style composer, expandable tool rows and code
  blocks with syntax colour. `src/web/**` and the CSP are unchanged. `npm run icon` regenerates `web/icon.svg`
  from the sprite.
- [ ] Deferred from that work's final review (small, none urgent):
  - `src/web/api.ts` reads a POST body (up to 4 MiB) before checking who sent it; check first, except the two
    device-link steps that have no sign-in.
  - `/api/device/start` caps waiting links at 5 with no per-address limit, so anyone can keep `quail remote login`
    blocked; add the auth rate limiter.
  - A device link may take an existing device's name; revoking one then signs out both. Refuse a name in use.
  - `quail remote login` accepts plain http for addresses other than localhost.
  - Episodes sync by each device's clock; a Mac clock running ahead can skip cloud episodes. Let the server order
    them, as it does events.
  - `looksSecret` checks an episode's title and summary but not its topics.
  - Undo on the web Memory page reverses only the cloud's own changes; say so on the page, or take an origin.
  - A client that disconnects while its open or reopen is in flight joins after detach and keeps the conversation
    from closing when idle; no WebSocket ping, so a dead phone socket does the same.
  - The auth `attempts` and `challenges` maps are never pruned; hub `inFlight` entries leak when `host.handle` throws.
  - Deploy check not yet run live: `fly deploy` during a running turn saves the conversation (the test covers it).
- [x] The desktop app (2026-12-13): an Electron Quail.app replaces the SwiftUI app. One engine in a utility
  process serves every window over MessageChannel ports (no network port); the windows load quail web from
  `quail://app` and the engine trusts them as the operator. Attention covers every conversation (Dock badge,
  notifications), with menus, a quit question and a signed package that keeps its permissions
  (docs/desktop/app.md). Spec and plan: docs/superpowers/specs/2026-12-12-desktop-app-design.md,
  docs/superpowers/plans/2026-12-12-desktop-app.md.
- [x] **A 3D viewer** (2026-12-13). The `view3d` tool and `/view3d` open STEP, IGES, BREP, STL, OBJ, PLY, 3MF and
  glTF parts; the engine names every face, edge and vertex and owns the scene (view, clip, colours, selection,
  flags), and the browser client draws it with WebGL and answers snapshot requests with a numbered, flagged picture.
  A pane in the Quail app and quail web; a loopback viewer window from the terminal. Spec and plan:
  docs/superpowers/specs/2026-12-13-3d-viewer-design.md, docs/superpowers/plans/2026-12-13-3d-viewer.md.
- [ ] Retire the SwiftUI app (the plan's Task 15) once the owner says Quail.app has replaced it.
- [ ] **Talking to quail** (2026-12-14, owner request). Voice in the terminal, the Quail app and quail web: a mic
  button, a hands-free Talk mode, and answers read aloud by a neural voice instead of `say`. Speech is turned into
  text by whisper.cpp on the engine, Mac or Fly container. Spec: docs/superpowers/specs/2026-12-14-voice-design.md.
  1. [x] A whisper model that is really a saved download error is refused, and doctor warns (fd41222).
  2. [x] Kokoro in the engine and the terminal's `/say` (sherpa-onnx-node 1.13.8: 2.x drops words outside the lexicon).
  3. [x] Protocol 1.5 `voice` intents; the host's `say` hook removed; replies to spoken messages written for listening. Speech chunks are ≤ 200 characters (300 overflowed a frame); the client halves a refused chunk.
  4. [x] Browser client: mic button, player, Talk mode, Read answers aloud, CSP (hidden until the engine offers `voice`).
  5. [x] Quail app: microphone permission and entitlement (prompt not yet seen in a packaged app).
  6. [x] Fly image: whisper-cli and both models baked in (not yet built: no Docker on the Mac; check on deploy).
  7. [ ] Tried for real: the mic and Talk in Quail.app (the microphone prompt; whisper-cli and the voice helper
     found by the packaged engine). quail.fly has no voice (item 8).
  8. [x] **Caramel-2 replaces Kokoro** (2026-12-20, owner request). Answers are read with naklecha/caramel-2, a 1.1B
     MLX model run as a persistent Python subprocess (src/voice/quail_tts.py) that streams 48 kHz audio back; two
     voices, six tones, `bestOf` takes. `[voice] engine = "caramel"` is the default; `say` stays the fallback. The
     Fly container no longer speaks (Caramel-2 is Apple-Silicon-only), so the voice capability is off there.
  9. [x] **A designed Qwen3-TTS voice replaces Caramel-2** (2026-12-29, owner request: Caramel-2 sounded bad and was
     silent until each sentence was made). Qwen3-TTS 1.7B Base copies a reference clip designed with VoiceDesign
     (assets/voice/refined.wav), streamed through sox for tempo 1.06, a 0.35 s pause cap and a light polish, at 24 kHz;
     the terminal plays it as it comes. Chosen by ear from a bake-off. Spec and plan:
     docs/superpowers/specs/2026-12-29-qwen3-voice-design.md, docs/superpowers/plans/2026-12-29-qwen3-voice.md.
     Not yet tried with the real model in Talk or Quail.app.
  10. [x] **Spoken progress in Talk, and answers read as a person would say them** (2027-01-01, owner request). Spec and
     plan: docs/superpowers/specs/2027-01-01-spoken-progress-design.md. The real voice made a phrase in 0.5 to 0.75 s
     and whisper heard the address right; not yet tried in Quail.app with a microphone.
- [ ] **A built-in terminal in Quail.app** (2026-12-14, owner request). Ghostty's terminal core (ghostty-web, the
  WASM build of libghostty-vt) in a pane beside the transcript, a login shell from node-pty in the main process, app
  only. Attach to message puts its screen in the composer; the agent never types in it. Spec:
  docs/superpowers/specs/2026-12-14-desktop-terminal-design.md.
  1. [x] Electron side: node-pty manager, sender and folder checks, bridge, View ▸ Terminal, quit question, CSP.
  2. [x] The pane: ghostty-web adapter loaded only in the app, Covey theme, Attach to message.
  3. [ ] Tried for real in a packaged Quail.app (node-pty's spawn-helper signed; vim, htop and colours draw right).
- [ ] **Mockups of UI elements** (2026-12-17, owner request). A `mockup` tool (core in chat and code) shows versions
  A–C of a UI element as self-contained HTML in a sandboxed frame: a Mockups pane in Quail.app and quail web, the
  shared viewer window from the terminal; pick, point, Compare, Keep; the model gets an outline and a picture.
  Spec and plan: docs/superpowers/specs/2026-12-17-mockups-design.md, docs/superpowers/plans/2026-12-17-mockups.md.
  1. [x] Tool and store; frame shell and headers; bridge and pane; pictures and outline; Keep; terminal window.
  2. [ ] Tried for real in Quail.app with Ornith-35B (`will-frame-navigate` and `frame-ancestors quail://app`
     confirmed; pictures match the pane; a three-version set's prompt cost noted) and `quail bench verify` in chat
     and code mode.
- [ ] **Extensions page: skills, MCP servers and plugins** (2026-12-19, owner request). One page (gear ▸ Extensions)
  to create, edit and curate them; Claude Code plugins off until turned on; the desktop engine starts MCP servers.
  Spec: docs/superpowers/specs/2026-12-19-extensions-page-design.md.
  1. [x] TOML writer, MCP restart by reconciling, skill files, plugin discovery and state, loaders, catalog, data
     methods (protocol 1.12), the page and its editors.
  2. [ ] Tried for real in Quail.app: turn a real plugin on (superpowers, github), see its skills in the next
     conversation, add and restart a stdio server, and `quail bench verify` with plugins on.
  3. [ ] Later, if wanted: per-command and per-agent switches; plugin hooks; project skills on the page (it sends no
     conversation, so they don't show); MCP servers in the cloud engine.
- [ ] **Asking the owner a multiple-choice question** (2026-12-20, owner request). An `ask_user` tool (core in code,
  work and chat; never given to subagents) puts one question with 2 to 4 options. It rides the approval route
  (protocol 1.13: a question on `approval.requested`, a `pick` answer), waits in auto mode too, and shows as a box in
  the terminal and a card in Quail.app and quail web. Spec and plan:
  docs/superpowers/specs/2026-12-20-ask-user-design.md, docs/superpowers/plans/2026-12-20-ask-user.md.
  1. [x] Tool and runner; terminal box; protocol and broker; web card; the answer in a reopened conversation.
  2. [ ] Tried for real on Ornith-35B in the terminal and in Quail.app (the model asks when a preference is open, and
     does not ask about what the project answers), and `quail bench verify` in code, work and chat mode.
  3. [x] Ticking several options (2026-12-27, owner request): `multiple` on the question, a `picks` answer (protocol
     1.31), checkboxes on every surface. Ornith-35B sets the flag right in 29 of 31 questions. Spec and plan:
     docs/superpowers/specs/2026-12-27-ask-user-multiple-design.md, docs/superpowers/plans/2026-12-27-ask-user-multiple.md.

- [x] **The Projects page as cards** (2026-12-27, owner request, outside the 1.0 list below). Each project's egg, git state
  and latest conversations, with search, pins and a menu (protocol 1.32). The owner picked the layout from three mockups.
  Design and plan: docs/superpowers/specs/2026-12-27-projects-page-design.md,
  docs/superpowers/plans/2026-12-27-projects-page.md.

- [x] **Eggs you choose for your projects** (2026-12-29, owner request, outside the 1.0 list below). Ten shells, six marking
  colours, five patterns and Surprise me, in a dialog on the Projects page (protocol 1.33). Design and plan:
  docs/superpowers/specs/2026-12-29-project-eggs-design.md, docs/superpowers/plans/2026-12-29-project-eggs.md.

- [x] **Small improvements** (2026-12-27, owner request, outside the 1.0 list below). Thirteen small things for quail web,
  Quail.app and the terminal, picked from a proposal: menus, keys, a reading bar, a dot for new replies, Quote, Unload
  (protocol 1.30). Design and plan: docs/superpowers/specs/2026-12-27-small-improvements-design.md,
  docs/superpowers/plans/2026-12-27-small-improvements.md.
  1. [x] Built, reviewed and tried in a separate copy of the app and the terminal.
  2. [ ] Tried for real, which that copy could not: the menus on screen with the mouse, VoiceOver, a phone, a table pasted
     into Numbers and Excel, and a scheduled question that launchd starts from Settings.

- [x] **Calendar, steering, scheduled runs, forks and cost** (2026-12-27, owner request, outside the 1.0 list below).
  Five features the owner picked from a list of missing ones. Design, with what the reviews changed:
  docs/superpowers/specs/2026-12-26-five-features-design.md.
  1. [x] Calendar in chat: `events` and `add_event` on the `reminders` tool, repeating events included (src/calendar.ts).
  2. [x] `/fork [n]` and a Fork button (src/agent/fork.ts).
  3. [x] What an answer cost on OpenRouter (protocol 1.28; src/agent/spending.ts, src/util/cost.ts).
  4. [x] A waiting message sent into the running turn (protocol 1.29; src/agent/steer.ts).
  5. [x] `quail schedule`: launchd runs that only look things up (src/schedule/, src/models/inuse.ts).
  6. [ ] Tried for real, which only tests have done so far: the Calendar app and its permission question, a paid
     OpenRouter request, steering on Ornith-35B, Fork and Send now in a browser and in Quail.app, and a schedule that
     launchd starts, also after the Mac slept and with another model loaded.

- [ ] **An assistant that acts** (2026-12-27, owner request, outside the 1.0 list below). quail notices things and
  speaks first, earns the right to act by itself one kind of action at a time, works on missions over days, remembers
  what was on the screen, learns a task from being shown it once, and talks live. One kernel decides (`src/autonomy/`),
  one keeper watches, and every act is a row before it happens. Built on the branch `jarvis`, everything off until it
  is switched on. The contract and the six specs are in docs/superpowers/specs/2026-12-27-assistant/, the items and
  their waves in docs/superpowers/plans/2026-12-27-assistant.md.
  1. [ ] The kernel, the keeper, mail, Undo, the Assistant page, summaries, the phone (waves 1 to 16). Waves 1 to 13 are on `main` (2027-01-01):
     the groundwork, the chat tool, cards and Undo on all three surfaces, notifications and Pause in the app, sending
     mail, the Assistant page with its setup, one gate for interruptions, speaking at the right moment, time to leave,
     sorting mail, answering from the phone, the answer drafted, putting mail away, files with a mail, and the
     summary's notification (no surface shows the whole summary before waves 15 and 16). Next: wave 14.
  2. [ ] Missions (waves 17 to 25).
  3. [ ] Recall (waves 26 to 33).
  4. [ ] Watch me once (waves 34 to 39).
  5. [ ] Live voice (waves 40 to 46).
  6. [ ] What only the owner can try: section 5 of the plan.

- [x] **Tune each local model** (2026-12-26, owner request, outside the 1.0 list below). `/tune` in the terminal, quail
  web and Quail.app sets a local model's sampling, context window and prompt batch size, beside what its GGUF suggests
  (protocol 1.27). What the surfaces share is in src/models/tune.ts; a load value reaches a running llama-server by
  reading its preset again, not by a restart. Spec and plan: docs/superpowers/specs/2026-12-26-tune-design.md,
  docs/superpowers/plans/2026-12-26-tune.md.

- [x] **Find any action** (2026-12-25, owner request, outside the 1.0 list below). ⌘P in quail web and Quail.app and
  `ctrl+p` in the terminal search every command, skill, page and pane by name and run the one picked. One ranking
  (src/interaction/actionsearch.ts) and one set of names (src/interaction/commands.ts) serve all three. Spec and plan:
  docs/superpowers/specs/2026-12-25-action-search-design.md, docs/superpowers/plans/2026-12-25-action-search.md.

- [ ] **Hourly weather tiles** (2026-12-25, owner request, outside the 1.0 list below). Asked about part of a day, the
  model passes `part` to `weather` and the card draws a tile an hour, in the terminal, quail web and Quail.app
  (protocol 1.26). Spec and plan: docs/superpowers/specs/2026-12-25-hourly-weather-tiles-design.md,
  docs/superpowers/plans/2026-12-25-hourly-weather-tiles.md.
  1. [x] The tool's hours, the payload and its reader, the terminal's tiles, the page's tiles.
  2. [ ] Tried for real: Muse Glimmer picks the right part and day for five questions with `quail ask` (2026-12-25).
     Ornith-35B and Qwen4-35B are still to try.

- [ ] **Quotes and companies** (2026-12-23, owner request, outside the 1.0 list below). Two keyless tools in ask and
  chat, `quote` and `company`, on Yahoo Finance's unofficial endpoints, with a display-only `finance` payload that
  follows the weather card's path (protocol 1.23): a card with a chart in the terminal (braille) and in quail web and
  Quail.app (SVG, range tabs). Names resolve through a built-in table, currency pairs, then Yahoo's search, so the
  model never needs a ticker. Spec and plan: docs/superpowers/specs/2026-12-23-finance-cards-design.md,
  docs/superpowers/plans/2026-12-23-finance-cards.md.
  1. [x] Payload and reader; Yahoo client and symbol lookup; engine path and protocol; the two tools and the prompts;
     terminal card; web card (variant B of the mockups); shared wording and the market's time zone.
  2. [x] Tried for real with `quail ask` on Ornith-35B and Qwen4-35B (2026-12-24): both pick `quote` or `company`
     unprompted with a sensible range, and answer a price or a P/E in a sentence or two. It took two prompt changes:
     the search decision puts market questions under a first rule (as a clause, Ornith searched for every price, and
     `grounding = "always"` outweighed it), and the tool result's last line asks for a short answer (the old one
     made Ornith describe the card). A comparison still gets a long answer with a table.
  2b. [ ] Seen in the terminal app, quail web and Quail.app with a model driving (the page cards were checked in a
     browser from live payloads, without a model).
  3. [ ] Later, if Yahoo proves flaky: a keyed provider (Finnhub or FMP) for company figures.

- [ ] **Tool results as cards** (2026-12-23, owner request, outside the 1.0 list below). One display-only field,
  `ToolResult.card`, carries eight kinds (table, calculation, page, list, matches, problems, JSON, clock) to the
  terminal, quail web and Quail.app (protocol 1.24); a route's map gains steps and climb. A todo is ticked from its
  card through `todos.set`. The model's text stays as it was, bar one closing line on two lists, one after the open
  todos in chat's context, and place names in English. Plan and mockups:
  docs/superpowers/plans/2026-12-23-tool-cards.md, docs/superpowers/specs/2026-12-23-tool-cards-mockups/.
  1. [x] Payload, builders and reader; engine path and protocol; the tools; terminal cards; page cards; `now` for a
     place; route steps and climb; ticking a todo.
  2. [ ] Tried for real on Ornith-35B in the terminal, quail web and Quail.app: it calls `now` with a place, does not
     read a todo list back, and `quail bench verify` reports the cache prefix as stable.
  3. [ ] Later, if wanted: Show output in a reopened conversation (the engine would replay the saved text); the
     viewer's time zone on quail web, whose server keeps its own; a size limit on location replies.

- [ ] **Graphs of formulas** (2027-01-01, owner request, outside the 1.0 list below). A `graph` tool in chat, and a ninth
  card kind that carries the formulas and ranges; the terminal and the page each work out the points. Spec and plan:
  docs/superpowers/specs/2027-01-01-graph-card-design.md, docs/superpowers/plans/2027-01-01-graph-card.md.
  1. [x] The maths, the tool, the terminal's card and the page's card.
  2. [x] Tried for real with `quail chat -p` on Ornith-9B (2027-01-01). It changed the tool's text: the model drew one
     graph four times, got the sides of a pole wrong and could not write a circle. Now it does all three right, though
     it still drew one of five graphs twice.
  3. [ ] Ornith-35B and Qwen4-35B; the card in the terminal app, quail web and Quail.app with a model driving.

- [ ] **An iPhone app** (2026-12-23, owner request, outside the 1.0 list below). A SwiftUI shell in `ios/` around quail
  web's page, installed from Xcode with a free Apple account: the browser client's third home, not a fourth front end.
  Sign-in goes through Safari's sheet and a one-time code, because a free account can't give a web view passkeys.
  Spec and plan: docs/superpowers/specs/2026-12-23-iphone-app-design.md, docs/superpowers/plans/2026-12-23-iphone-app.md.
  1. [x] The server's sign-in code, the page that asks for it, QuailKit's rules, the app and its sign-in.
  2. [ ] Tried for real on the author's phone, after a deploy: sign in through the sheet, send a message, answer an
     approval, tap an outside link (also with VoiceOver), leave the app during a turn and come back.
  3. [ ] Later, if wanted: push and a badge (the paid program), the share sheet, saving files from the page.

**v1.0: finish, don't add** (planned 2026-12-13). quail has one user and breaking changes are fine, so 1.0 is not a
compatibility promise. It means every surface is fit for daily use: no known way to lose data or run something
unasked, the part on the open internet hardened, a measured coding baseline on the default model, and docs that
match the code. Once 0.5.0 is cut, only the items below and bug fixes land on main until 1.0.

1. [ ] **Cut 0.5.0.** Unreleased holds the web app, the desktop app, the 3D viewer and work mode (over 400 commits
   since 0.4.0). Bump the version, date the CHANGELOG section and tag it; the repository has no tags yet.
2. [ ] **No known safety or data-loss bugs.** Auto mode: #210 (`rm` runs unasked after `hash -p`), #189 (`open` and
   `osascript` start programs outside the sandbox; needs the owner), #214 (deletes your edits after a case-only
   rename). `/rewind` and `/clear`: #212, #213, #215. A freeze: #204 (a huge folder that isn't a git repo). Any bug
   filed before 1.0 joins this list.
3. [ ] **Harden quail web.** Every item in "Deferred from that work's final review" above, starting with the POST
   body read before the sender is checked and `/api/device/start` having no per-address limit.
4. [ ] **A coding baseline on the default model.** Every v0.6/v0.7 number is from ornith-1.5:9b on Ollama; the
   default has been Ornith-35B-A3B on llama-server since 2026-12-11. Run `quail eval --suite v06 --runs 6 --record`
   on it and write the result here, then judge v0.7 item 1a and `checks.stuckNudge` on that build and decide whether
   item 1b (`checks.requirements`) is still worth building. `quail bench verify` stays clean.
5. [ ] **Three surfaces, not four.** Retire the SwiftUI app in `macos/` (above), then close #114, #118 and #138.
6. [ ] **Owner decisions.** #209 (strip a photo's location before sending), #198 (where map tiles come from; #180
   closes with it), #168 (public share links), #77 (project agents need /trust since 0.4.0; a project command
   file's `model:` still doesn't).
7. [ ] **The docs say what is true.** In this file the opening still says "small Ollama models", §3 still carries the
   24 GB machine's model table under the new one, §6 names qwen3.5:4b for the smoke test and §7 says "terminal
   only". README and docs/architecture.md are read through once against the code.
8. [x] **The issue list says what is true.** 2026-12-13: closed 20 issues that had shipped or been decided
   (#16, #42, #49, #88, #103, #105, #163–#167, #170, #171, #173–#176, #179) or no longer apply (#106, #108).
9. [ ] **Release 1.0.0** once 1–7 are done and `npm run check` and CI are green.

Not in 1.0: public distribution (out until the owner decides otherwise), screen control beyond what shipped, the
Covey design system, and more page polish such as #178 (motion).

## 6. Testing

- Unit tests: tool schema generation, tool-call parsing (including malformed and prose-wrapped JSON), SEARCH/REPLACE application, context budgeting.
- Fake model servers (`test/fake-ollama.ts`, `test/fake-openai.ts`) that replay scripted responses, so the agent loop can be tested deterministically.
- Live checks on the default model are run by hand: `quail bench` for speed and the cache prefix, `quail eval` for coding tasks.
- Evals (Phase 6) for model and prompt quality. These are separate from the tests.

---

## 7. Decisions

1. **Interface:** the terminal first, then `quail web` and the desktop app on the same engine.
2. **Network:** allowed. Fetching pages needs no setup, and search is pluggable.
3. **Autonomy:** quail asks first by default. Auto mode is optional (`shift+tab` / `--auto`), and dangerous commands still ask.
4. **Language:** TypeScript.
