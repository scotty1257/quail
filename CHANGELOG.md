# Changelog

All notable changes to quail. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Backend adapter layer (`src/llm/backend.ts`): one `Backend` interface with capability flags (`cachedTokenCount`, `tokenize`, `renderPrompt`, `thinkingBudget`, `thinkingLevels`, `templateKwargs`, `hostPromptCache`, `unifiedKv`) and per-request `RequestMetrics` (prompt, cached and evaluated tokens, prefill/decode time, load time and reloads, reasoning and draft tokens, time to first token).
- `OllamaBackend` reads `prompt_eval_cached_count` (Ollama 0.40+) for exact cache reuse, and falls back to a timing-based estimate calibrated per model on older builds.
- `LlamaServerBackend` for llama.cpp's server (`kind = "llama-server"` on a provider): exact `timings.cache_n`, `/tokenize`, `/apply-template`, `/props`, `chat_template_kwargs`, and `reasoning_content` replay.
- A backend contract test suite that every adapter passes (streaming, tool calls, thinking, cancellation, error mapping, metrics).

### Changed
- Cancelling now also stops an Ollama request that is still waiting for the model to load.

### Fixed
- `quail serve`: the local HTTP API is rebuilt on `node:http` (it imported Express, which was never a dependency, and did not type-check). Turns stream as server-sent events; tool calls that need approval are declined unless the session was created with `auto: true`.
