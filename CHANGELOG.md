# Changelog

All notable changes to quail. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Backend adapter layer (`src/llm/backend.ts`): one `Backend` interface with capability flags (`cachedTokenCount`, `tokenize`, `renderPrompt`, `thinkingBudget`, `thinkingLevels`, `templateKwargs`, `hostPromptCache`, `unifiedKv`) and per-request `RequestMetrics` (prompt, cached and evaluated tokens, prefill/decode time, load time and reloads, reasoning and draft tokens, time to first token).
- `OllamaBackend` reads `prompt_eval_cached_count` (Ollama 0.40+) for exact cache reuse, and falls back to a timing-based estimate calibrated per model on older builds.
- `LlamaServerBackend` for llama.cpp's server (`kind = "llama-server"` on a provider): exact `timings.cache_n`, `/tokenize`, `/apply-template`, `/props`, `chat_template_kwargs`, and `reasoning_content` replay.
- `quail profile`: pin a model's build, chat template, context size and server settings per machine. `pin` creates an Ollama tag (sharing the original's weights) with num_ctx and draft parameters in its Modelfile and records its digest, template hash, Ollama version and the server's KV/flash-attention/slot settings; `llama` profiles a running llama-server; `check` compares the live server (including the runner's real context, GPU split and KV cache type); `use` activates one; `diff` shows upstream template changes; `serve` launches llama-server with a profile's flags. With an active profile quail never sends num_ctx and refuses to start against a server that doesn't match (`QUAIL_PROFILE_CHECK=0` overrides once).
- Per-request telemetry (`src/telemetry.ts`): one JSONL record per model call in `~/.local/share/quail/telemetry/` with step type, cache reuse, prefill/decode timings, reloads, parse failures, recovered tool calls, template and request hashes, and the exact message index where a request stopped extending the previous one (`prefixBreak`). Local only; `telemetry = false` or `QUAIL_TELEMETRY=0` turns it off.
- `/perf`: cache reuse, prefill and decode for the session, plus how much prefill time the cache saved. The status line shows session cache reuse (⚡ 96%) and each turn's stats line shows its cached share and prefill time.
- Headless `--output-format json` usage now includes `cached_tokens` and `prefill_ms`.
- `quail bench`: a replay suite for performance work. `forced` replays recorded sessions verbatim (one generated token per request) so cache reuse and prefill compare exactly across runs, settings and backends; `live` runs ten real coding tasks at temperature 0 against scratch projects and checks them mechanically; `run` does both; `record` saves live runs as fixtures (`bench/fixtures/`); `export` turns your own sessions into private fixtures; `compare` shows deltas judged by wall-clock time per task.
- Thinking router (`thinking.policy = "router"`, the default): with thinking on, the model thinks on the first step after a user message, after a failed tool call or check, and when a subagent's result comes back — but not when carrying on after a successful tool call. A model whose template re-renders history when the flag changes is detected from its cache numbers and left on fixed thinking.
- Watchdog (`[watchdog]`): every request gets a wall-clock limit (300 s) and a decode cap (8192 tokens), and a loop detector watches the stream. A runaway request is cancelled — closing the stream stops the server decoding — logged, and retried once without thinking; a second runaway ends the turn with a clear message.
- Token accounting (`src/tokens.ts`): exact counts through llama-server's `/tokenize` (cached by content hash); elsewhere characters-per-token by content kind (code, JSON, prose), calibrated per model from the prompt counts the server reports for real requests, with 15% headroom.
- Tool output policy: every tool result has a token cap (`tools.maxOutputTokens`, 4000; per tool via `maxOutputTokens`). Longer output keeps its head and tail with a marker naming the omitted lines and how to get them (`read_file` with offset/limit, a narrower grep, …), and the full output is saved to a scratch file whose path, size and line count are in the result. Binary output is replaced by a note. Scratch files older than a week are swept at startup.
- `quail stats [--days 7]`: per-model cache reuse (overall and on tool steps), prefill vs. model time, decode speed and reasoning share, reloads, prefix breaks, watchdog trips and the tool-call parse-failure rate, from local telemetry.
- `quail bench verify`: prefix verification. On servers that render prompts (llama-server) every pair of consecutive requests in each fixture is rendered and tokenized, and request N must be a prefix of request N+1 except at the generation seam; a divergence is shown with the text on both sides. On Ollama it checks that each forced-replay request evaluated only its new tokens.
- Tool surface (`tools.surface = "core"`, the default): code mode declares a fixed core tool set plus `tool_search` (returns schemas as a tool result, which stays cached) and `call_tool` (runs a long-tail tool after validating its arguments against the real schema, through the normal permission flow). The long tail — `jobs`, `web_search`, `fetch_url`, `calculate` — is listed by name in the system prompt and can still be called directly. `"all"` declares every tool up front.
- `reasoning.replay` config (per model, `preserve` | `drop`): whether earlier reasoning is sent back with assistant messages.
- A backend contract test suite that every adapter passes (streaming, tool calls, thinking, cancellation, error mapping, metrics).

### Changed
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
- Background calls (memory extraction, grounding, shell suggestions, compaction) sent their own num_ctx (4096/8192/16384). When they used the same model as the conversation — the default with one local model — Ollama reloaded the model at the new size and threw away the conversation's KV cache. Every request now sends one consistent num_ctx per model.
- `keep_alive = "-1"` (keep loaded forever) is sent as a number, which Ollama accepts.
- `quail serve`: the local HTTP API is rebuilt on `node:http` (it imported Express, which was never a dependency, and did not type-check). Turns stream as server-sent events; tool calls that need approval are declined unless the session was created with `auto: true`.
