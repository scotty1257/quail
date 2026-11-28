# Changelog

All notable changes to quail. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- NVIDIA NIM as a hosted provider: `quail setup nvidia` or `/connect nvidia` (the key is checked without using quota), its chat models in `/model` and `quail models nvidia`, and a key check in `quail doctor`. Use models as `nvidia/<org>/<model>`.
- Mouse-wheel scrolling in fullscreen (`ui.mouse`; hold Option/Shift to select text). Ink drops mouse reports, so they are taken out of stdin first.
- Live progress: the spinner shows elapsed time, tokens so far and tools run, and stays up while writing; a running tool shows its elapsed time and latest output line (`run_command`, `!cmd`, subagents).
- The stats line shows the whole turn's time; the terminal title shows working/idle, and the bell rings after a long turn (`ui.notify`, `ui.notifyAfter`).
- `ctrl+r` searches input history, which is now kept across sessions (`history.jsonl`).
- `esc esc` clears the input when idle (`↑` brings it back); `ctrl+l` redraws.
- `/retry` runs your last message again after undoing that turn (files restored from its checkpoint).
- `/diff` (this session), `/diff turn` and `/diff git`: coloured changes with a per-file summary.
- `/context`: where the context goes, by kind, with the largest items.
- `quail doctor` / `/doctor`: Node, config, profile, data directory, Ollama, models, providers, MCP servers, git, sandbox, web search and terminal, with fixes.
- Config validation: unknown keys (with suggestions), wrong types (the default applies), enums, ranges, hooks.
- `ctrl+v` pastes an image from the clipboard (macOS).
- Chat saves facts about the people, pets and places in your life, also ones mentioned in passing (the remember-fact eval went from about 59% to 10/10 on ornith-1.5:9b).
- `/say` reads answers aloud with macOS `say` (`[voice]`).
- MCP client: stdio servers from `[mcp.servers]`, their tools as `<server>_<tool>` in the long tail, `/mcp`.
- `quail eval --suggest`: a model per mode from eval history.
- quail starts `ollama serve` when the local server isn't running (`startOllama`), and offers to pull a missing model with a progress bar.
- Large pastes collapse to a `[pasted #N · L lines]` chip; the full text is sent.
- Long code blocks, thinking and tool output fold in the transcript; `ctrl+o` expands or folds them all, and `/output` shows the last tool's whole output.
- `/rename`, and `quail sessions [list | search | rm | prune]`.
- Fullscreen: `shift+PgUp`/`ctrl+Home` and `shift+PgDn`/`ctrl+End` jump to the top and bottom.
- `quail models`, `/model` and `quail doctor` flag models too big for this machine's RAM.
- MCP servers over streamable HTTP (`url`, `headers` with `$ENV` references).
- "Reading 3.9k tokens of prompt" while a large uncached prompt is prefilled.
- `ui.notifyStyle = "system"`: a macOS notification with the answer when a long turn ends.
- Housekeeping once a day: telemetry older than `telemetryDays` (90) and checkpoints of projects untouched for `checkpointDays` (30) are removed; large checkpoint repos are packed.
- `ctrl+z` suspends quail; `fg` resumes it as it was.
- If Ollama stops mid-session, quail starts it again and redoes the step once.
- `↑` in an empty input while busy takes back the last queued follow-up.
- `/copy <n>` and `/copy list` for code blocks.
- `quail doctor` shows how much disk quail uses and how to reclaim it.
- The terminal title names the project (`quail · repo`), shows when quail is waiting for your approval, and is restored on exit. A long turn that stops to ask rings the bell (or notifies).
- `ctrl+g` writes the message in `$EDITOR`.
- Pickers (`/model`, `/resume`, `/rewind`) filter as you type.
- Clickable file paths (OSC 8) in tool lines and `/diff` (`ui.links`).
- Edit a shell command before approving it (`e` in the approval dialog); the model is told what actually ran.
- A light palette, picked automatically on light terminal backgrounds (`ui.background`).
- Connect OpenRouter from quail: `quail setup openrouter` or `/connect openrouter` takes a key (masked), checks it with OpenRouter and saves it privately (`credentials.json`, mode 600). `/model` then lists OpenRouter's whole catalog with context and price, tool-capable models first, filterable; `quail models openrouter <words>` lists it in the shell; `quail doctor` checks the key and credit.
- `/model save` makes the current model the default for this mode, editing only that line of `config.toml` (comments kept).
- Backend adapter layer (`src/llm/backend.ts`): one `Backend` interface with capability flags (`cachedTokenCount`, `tokenize`, `renderPrompt`, `thinkingBudget`, `thinkingLevels`, `templateKwargs`, `hostPromptCache`, `unifiedKv`) and per-request `RequestMetrics` (prompt, cached and evaluated tokens, prefill/decode time, load time and reloads, reasoning and draft tokens, time to first token).
- `OllamaBackend` reads `prompt_eval_cached_count` (Ollama 0.40+) for exact cache reuse, and falls back to a timing-based estimate calibrated per model on older builds.
- `LlamaServerBackend` for llama.cpp's server (`kind = "llama-server"` on a provider): exact `timings.cache_n`, `/tokenize`, `/apply-template`, `/props`, `chat_template_kwargs`, and `reasoning_content` replay.
- `quail profile`: pin a model's build, chat template, context size and server settings per machine. `pin` creates an Ollama tag (sharing the original's weights) with num_ctx and draft parameters in its Modelfile and records its digest, template hash, Ollama version and the server's KV/flash-attention/slot settings; `llama` profiles a running llama-server; `check` compares the live server (including the runner's real context, GPU split and KV cache type); `use` activates one; `diff` shows upstream template changes; `serve` launches llama-server with a profile's flags. With an active profile quail never sends num_ctx and refuses to start against a server that doesn't match (`QUAIL_PROFILE_CHECK=0` overrides once).
- Per-request telemetry (`src/telemetry.ts`): one JSONL record per model call in `~/.local/share/quail/telemetry/` with step type, cache reuse, prefill/decode timings, reloads, parse failures, recovered tool calls, template and request hashes, and the exact message index where a request stopped extending the previous one (`prefixBreak`). Local only; `telemetry = false` or `QUAIL_TELEMETRY=0` turns it off.
- `/perf`: cache reuse, prefill and decode for the session, plus how much prefill time the cache saved. The status line shows session cache reuse (⚡ 96%) and each turn's stats line shows its cached share and prefill time.
- Headless `--output-format json` usage now includes `cached_tokens` and `prefill_ms`.
- `quail bench`: a replay suite for performance work. `forced` replays recorded sessions verbatim (one generated token per request) so cache reuse and prefill compare exactly across runs, settings and backends; `live` runs ten real coding tasks at temperature 0 against scratch projects and checks them mechanically; `run` does both; `record` saves live runs as fixtures (`bench/fixtures/`); `export` turns your own sessions into private fixtures; `compare` shows deltas judged by wall-clock time per task.
- Thinking router (`thinking.policy = "router"`, the default): with thinking on, the model thinks on the first step after a user message, after a failed tool call or check, and when a subagent's result comes back — but not when carrying on after a successful tool call. A model whose template re-renders history when the flag changes is detected from its cache numbers and left on fixed thinking.
- Watchdog (`[watchdog]`): every request gets a stall limit (300 s without a new token, so a long but healthy generation is never cut off) and a decode cap (8192 tokens), and a loop detector watches the stream. A runaway request is cancelled — closing the stream stops the server decoding — logged, and retried once without thinking; a second runaway ends the turn with a clear message.
- Token accounting (`src/tokens.ts`): exact counts through llama-server's `/tokenize` (cached by content hash); elsewhere characters-per-token by content kind (code, JSON, prose), calibrated per model from the prompt counts the server reports for real requests, with 15% headroom.
- Tool output policy: every tool result has a token cap (`tools.maxOutputTokens`, 4000; per tool via `maxOutputTokens`). Longer output keeps its head and tail with a marker naming the omitted lines and how to get them (`read_file` with offset/limit, a narrower grep, …), and the full output is saved to a scratch file whose path, size and line count are in the result. Binary output is replaced by a note. Scratch files older than a week are swept at startup.
- `quail bench` live results report decode speed and speculative-decoding acceptance (drafted vs. accepted tokens, from llama-server timings or Ollama's draft counters); `compare` shows both.
- `/perf` also shows context use against the usable budget (measured or num_ctx) and the facts pinned through compaction.
- `quail bench context [--depths 8k,16k,32k,64k]`: effective-context eval. Facts (one of them two-hop) are planted early in contexts of each depth built from real material — recorded sessions and source code — and asked for at the end. The deepest depth whose answers hold is saved per model and becomes the budget compaction runs against, instead of num_ctx.
- `quail bench resume`: what a subagent costs the parent — how much of the shared prefix the child reuses, and how much history the parent re-processes when it resumes (slot eviction).
- Telemetry flags a *full re-read* — the server re-processed a prompt that had only grown since the last request (slot eviction, expired keep-alive, or a hybrid model without a checkpoint near the divergence) — and counts it in `/perf` and `quail stats`.
- `quail stats [--days 7]`: per-model cache reuse (overall and on tool steps), prefill vs. model time, decode speed and reasoning share, reloads, prefix breaks, watchdog trips and the tool-call parse-failure rate, from local telemetry.
- `quail bench verify`: prefix verification. On servers that render prompts (llama-server) every pair of consecutive requests in each fixture is rendered and tokenized, and request N must be a prefix of request N+1 except at the generation seam; a divergence is shown with the text on both sides. On Ollama it checks that each forced-replay request evaluated only its new tokens.
- Tool surface (`tools.surface = "core"`, the default): code mode declares a fixed core tool set plus `tool_search` (returns schemas as a tool result, which stays cached) and `call_tool` (runs a long-tail tool after validating its arguments against the real schema, through the normal permission flow). The long tail — `jobs`, `web_search`, `fetch_url`, `calculate` — is listed by name in the system prompt and can still be called directly. `"all"` declares every tool up front.
- `reasoning.replay` config (per model, `preserve` | `drop`): whether earlier reasoning is sent back with assistant messages.
- A backend contract test suite that every adapter passes (streaming, tool calls, thinking, cancellation, error mapping, metrics).
- Firecrawl web search (`FIRECRAWL_API_KEY`; `web.provider = "firecrawl"` to prefer it).
- Location tools in ask and chat, all keyless: `location` (where am I, where is X, local time), `places` (what's nearby, with distance, address and hours), `route` (distance, time and directions by car, bike or on foot) and `weather` (now and up to 7 days). From `location` in the config, or an approximate IP lookup.
- A big model directing a small one: with `models.agent` set to a smaller model, the `task` tool tells the main model to give its subagents narrow jobs and check their reports, and each subagent's line names its model.

### Changed
- A livelier look: the header is a floating gradient card with a pixel-art California quail and a twilight-gradient wordmark; the spinner label flows through the gradient, thinking twinkles, a running tool shimmers, and the input bar pulses while quail works. The status bar sits a line below the input, with coloured mode pills and a context meter (`ctx ▰▰▱▱▱ 34%`); top-level headings and rules take the gradient.
- The code-mode system prompt puts its static instructions first and this project's details (working directory, date, files, repo map) last, so different sessions share a longer cached prefix.
- Resumed transcripts show the tool behind a `call_tool` call.
- Subagents start from the parent's frozen prefix — the same system prompt and tool schemas, byte for byte — so their first request reuses the server's cache (measured on ornith-1.5:9b: 2,741 of 2,776 prompt tokens reused, ~135 ms instead of a cold prefill). Their role and allowed tools travel in the first user message, and tools outside that set are refused. The result comes back in a fixed shape (conclusion, evidence, files) via one more cached turn of the child's conversation, capped before it reaches the parent.
- Compaction rewritten with hysteresis (`[compaction]`): it triggers at 78% of the usable context (the measured effective context or num_ctx, minus room for the reply) and compacts to about 35%, at most once per 4 requests — near-full within that cooldown it only drops older tool output, without a model call. The summary is requested as a continuation of the current conversation on the same model (a cache hit up to the instruction) and comes back as JSON pinned facts — task, constraints, decisions, files, progress — that are merged across compactions and kept verbatim at the start of history. The latest turns stay as they are, minus older tool output. Previously a separate model summarized a lossy transcript.
- Requests are assembled by one pure function, `buildRequest` (`src/agent/request.ts`), from a prefix frozen at the session's first request (system prompt + tool schemas) and an append-only, canonically serialized history. Every request now extends the previous one byte for byte, so the server's KV cache is reused instead of re-reading the conversation.
- Plan mode no longer swaps the tool list (which forced a full re-read of the conversation on every switch); it refuses writes and commands instead.
- Compaction summaries live at the start of the history instead of in the system prompt, so the system prompt stays cached across compactions (older saved sessions are converted on load).
- `run_command` no longer drops the middle of long output: the cap above keeps all of it in the scratch file.
- Invalid tool arguments get a short structured error — what was wrong, the tool's expected signature, and that nothing ran — instead of a one-line message.
- Tool results are normalized before they enter history (LF line endings, no terminal escapes or control characters).
- Assistant messages are stored with their reasoning; `reasoning.replay` decides whether it is sent back. Tool-call arguments are kept as objects in the order the model wrote them — the chat template renders them in that order, so sorting them would break the cached prefix.
- A session that runs past midnight gets the new date as a reminder instead of a changed system prompt.
- Cancelling now also stops an Ollama request that is still waiting for the model to load.

### Fixed
- `/undo` won't overwrite edits made after the one it undoes. A failed `/undo` says why, and you can run it again.
- Edits refuse binary and non-UTF-8 files, keep a file's byte order mark (even two), and write atomically, so a crash never leaves half a file. Editing a writable file in a folder quail can't create files in works, and a read-only file is reported to the model instead of ending the turn.
- The repeated-call guard no longer stops the normal "run the tests, edit, run them again" loop. It stops a call repeated with nothing changed in between, or one run more than 6 times in a turn.
- A turn goes to the heavy model only after failing steps in a row. Two unrelated failures far apart no longer hand it over.
- In code mode, the first turn's system prompt includes the full repo map, and the prompt stays byte-identical across turns.
- The "re-reads the conversation when thinking is toggled" notice no longer shows up wrongly after switching to the heavy model or after a subagent.
- A summary or subagent report from a server that stops answering is cancelled after the watchdog's stall limit instead of hanging the turn.
- Checkpoints work when your git config signs commits. If one can't be saved, quail tells you once, with git's error, and starts saving again once it's fixed.
- A key added or changed with `/connect` or `quail setup` is used on the next request, without restarting quail.
- The model loaded at startup uses the same context size as the first turn, so that turn doesn't reload it.
- A hosted model's error that only mentions tools (a rate limit or a too-long prompt) no longer turns tools off for that model for the rest of the session. A too-long prompt now suggests `/compact`.
- Reasoning that some hosted models send inline as `<|channel>thought … <channel|>` is shown as thinking, not printed as part of the answer.
- Errors from APIs that put their message in `detail` (NVIDIA NIM) now show that message instead of the raw JSON.
- Memory fit budgets two thirds of RAM (macOS's default Metal limit) instead of 60%, so a 13.8 GB model on a 24 GB Mac is no longer flagged too big.
- Background calls (memory extraction, grounding, shell suggestions, compaction) sent their own num_ctx (4096/8192/16384). When they used the same model as the conversation — the default with one local model — Ollama reloaded the model at the new size and threw away the conversation's KV cache. Every request now sends one consistent num_ctx per model.
- `keep_alive = "-1"` (keep loaded forever) is sent as a number, which Ollama accepts.
- `quail serve`: the local HTTP API is rebuilt on `node:http` (it imported Express, which was never a dependency, and did not type-check). Turns stream as server-sent events; tool calls that need approval are declined unless the session was created with `auto: true`.
- A shell-style line in `config.toml` (`KEY=value`, often an API key pasted into the wrong file) no longer stops quail from starting: it is skipped with a warning (value hidden) saying where it belongs.
- A config parse error no longer prints API keys from the offending line, and explains shell-style lines (`KEY=value`); `quail doctor` still runs on a broken config.
- Resumed chat sessions no longer show the per-turn `<context>` block in the transcript.
- The `!cmd` spinner timed from the previous turn instead of the command.
- Sessions were titled from the raw first message (`<context> Current time: …`); they now use what you typed, and old titles are repaired.
- The approval dialog drew long diffs whole, pushing the options off a fullscreen terminal; the preview now fits and scrolls (PgUp/PgDn).
- `ctrl+←`/`ctrl+→` moved one character instead of one word.
- A retry (watchdog or reconnect) ran the new answer straight on from the cut-off text; the partial text is now closed off first.
- Messages quail sends in the user role (plan approval, failed checks, stop hooks) were taken for yours by `/retry`, resumed transcripts, `/export`, titles and `/context`.
- `/retry` dropped `@file` attachments.
- Inline mode: `ctrl+l` and resuming after `ctrl+z` erased the terminal's whole scrollback.
- A wheel report split across two reads lost its tick; big pastes no longer go into `history.jsonl`.
- MCP over HTTP: a reply stream that closes without the answer fails at once instead of after the timeout; a 401 names unset header variables.
- Fullscreen used ~27% CPU just waiting on a command, because every spinner tick re-measured the whole mounted transcript; finished items are now pre-rendered and only visible rows are drawn (~8%).
- quail ran React's development build; `dist/quail.js` is now a launcher that sets `NODE_ENV=production` before loading the app (`dist/app.js`), and code highlighting loads on first use.

### Security
- Writes that go through a symlink out of the project, and writes into `.git/`, `.husky/`, `.quail/` or a `.envrc` (at any depth), always ask, even in auto mode and under an allow rule. A deny rule still wins.
- Reading a secret file (`~/.ssh`, `~/.aws`, `credentials.json`, …) always asks, from `read_file`, `grep`, `code_nav` and `list_dir`. A `list_dir` wildcard like `.s*h/*` or `**/*` asks when it could reach a secret folder, and matches reached through a symlink that leads outside the folder are left out.
- `quail serve` requires a token: it prints a random one at startup, or uses `--token`/`QUAIL_SERVE_TOKEN`; send it as `Authorization: Bearer <token>`. It refuses browsers (any `Origin` header), DNS rebinding (a `Host` other than 127.0.0.1, localhost or [::1]) and bodies not sent as `application/json`. Sessions work only in the directory `quail serve` was started in or below it, and `auto: true` needs `quail serve --auto`. Before, any local program or web page could start a session that ran commands with nobody approving them.
- `fetch_url` asks before reading a local or private address (localhost, 127.x, 10.x, 192.168.x, the 169.254.169.254 cloud metadata service, `.local` names and the like), even in auto mode. A public page that redirects there, or a public-looking name that resolves there, is refused, so a prompt-injected page can no longer make quail read your local services.
