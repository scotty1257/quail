# Performance: what was built, what was measured, what was decided

This records how quail implements the "Local LLM Harness: Performance and Context Plan" (2026-11-25), the
measurements taken on the development machine, and the decisions they led to. Every number here can be reproduced
with `quail bench`; the raw results are in `bench/`.

**Machine:** Apple-silicon Mac, 24 GB unified memory. **Runtimes:** Ollama 0.40.16, llama.cpp `llama-server`
b12359 (Homebrew 1.0.0). **Main model:** `ornith-1.5:9b` (qwen35 architecture — a hybrid with mostly linear-attention
layers — Q4_K_M, 262k native context).

The metric that decides everything is **wall-clock time per task with no drop in task success**. The diagnostic
behind it is the share of prompt tokens per request that the server serves from its KV cache.

## Findings that changed the plan

1. **Ollama reports cached tokens.** 0.40 adds `prompt_eval_cached_count` to every reply; `prompt_eval_count` is the
   full prompt. Reuse is exact on Ollama, not estimated from timing. (The timing estimate is still there for older
   builds, calibrated per model.)
2. **Ollama 0.40 runs llama-server.** Its runner is `llama-server` with visible flags (`-c 131072 -np 1 --flash-attn
   auto -b 512 -ub 512 --context-shift --keep 4`, no `-ctk` → f16 KV). So `quail profile check` can read the
   *effective* context, slots and KV type from the runner's command line, and the two backends perform alike on this
   machine (forced replay 34.9 s on Ollama vs 35.2 s on llama-server).
3. **Background calls were reloading the model.** Memory extraction, grounding, shell suggestions and compaction
   sent their own `num_ctx` (4096/8192/16384). With one model for everything — this machine's setup — every such call
   reloaded the model at a new size and threw away the conversation's cache. Fixed: one `num_ctx` per model,
   everywhere, or none under a pinned profile.
4. **Tool-call arguments must keep the model's order.** The template renders `<parameter=…>` in mapping order; the
   plan's "sorted keys" would have re-rendered every tool call differently from what the model generated. Arguments
   are stored as objects in generation order; only quail-authored structures use sorted keys.
5. **Hybrid models reuse a prefix only back to a checkpoint.** A diverging request (a subagent, a rewind) reuses
   the shared prefix only if a context checkpoint lies before the divergence; each normal step re-reads up to ~512
   tokens from the last checkpoint. Appending is the only fully cached pattern.
6. **Templates differ on past reasoning.** `ornith`'s template renders every past `<think>` block, so both replay
   policies keep the prefix stable. Qwen3's template drops reasoning before the last user message, so replaying it
   breaks the prefix at every new user turn — `quail bench verify` shows the exact seam (3 of 3 two-turn fixtures on
   Qwen3-0.6B with `--reasoning preserve`, none with `drop`).

## Phase 0 — measurement

| Item | Where |
|---|---|
| 0.1 Backend adapter + capability flags; Ollama, llama-server and OpenAI-compatible adapters; contract suite | `src/llm/backend.ts`, `ollama.ts`, `llamaserver.ts`, `openai.ts`; `test/backend-contract.test.ts` |
| 0.2 Per-request JSONL telemetry (step type, reuse, prefill/decode/load, reloads, parse failures, template and request hashes, exact prefix-break index) | `src/telemetry/index.ts`; `/perf`, `quail stats` |
| 0.3 Replay suite: forced (verbatim, 1 token per request) and live (10 checked coding tasks, temperature 0) | `src/bench/`; `quail bench` |
| 0.4 Baseline | `bench/baseline.json` |

**Baseline (before Phase 1, Ollama, reasoning dropped):** live 10/10 passed, **23.6 s/task**, 75% of prompt tokens
from cache, prefill 15% of wall time, decode ~80%. Forced replay: tool turns 91% cached with zero prefix misses;
first requests 0% (the working directory sat near the top of the system prompt).

## Phase 1 — prefix stability

| Item | Where |
|---|---|
| 1.1 Frozen prefix + append-only history, one pure `buildRequest` | `src/agent/request.ts`, `Session.frozenPrefix` |
| 1.2 Canonical serialization (fixed key order, normalized tool output, args in generation order) | `canonicalMessage`, `normalizeText` |
| 1.3 Reasoning replay policy, per model | `reasoning.replay`; `--reasoning` on bench |
| 1.4 Pinned template | `quail profile pin` (GGUF-embedded templates are pinned by digest; Modelfile templates are copied) |
| 1.5 Prefix verification | `quail bench verify` (rendered + tokenized on llama-server; by prefill on Ollama); CI job |
| 1.6 Core tool surface + `tool_search` / `call_tool` | `src/tools/meta.ts`, `tools.surface` |

Plan mode no longer swaps the tool list; compaction summaries no longer edit the system prompt; subagents start from
the parent's prefix. `quail bench verify` passes on all 13 fixtures on `ornith` (llama-server) with both reasoning
policies and with thinking toggled per step, and on Qwen3-0.6B with `drop`.

**Reasoning replay on `ornith` (llama-server, live):** `preserve` 25.7 s/task, 79% cached, 4,532 reasoning tokens;
`drop` 21.5 s/task, 75% cached, 2,605 reasoning tokens; both 10/10. Replaying reasoning made the model reason 74%
more (it sees its own long deliberations), which cost more than the 4 points of cache it gained. **Decision: `drop`
by default**; it is also the only policy that is safe on Qwen3-style templates.

## Phase 2 — profiles and backend

`quail profile` pins model build, template, `num_ctx`, keep-alive and the expected server environment, and quail
refuses to start against a server that drifted (`QUAIL_PROFILE_CHECK=0` overrides once). The check reads the runner's
real context, GPU split and KV type. `ornith-mac` (128k) checks clean on this machine.

RESULTS_PHASE2

## Phase 3 — reasoning and tool calls

- **Thinking router** (`thinking.policy`): think after user messages, failures, checks and subagent results; not
  after a successful tool call. A template that re-renders history when the flag flips is detected from the cache
  numbers and left on fixed thinking.
- **Watchdog:** a stall limit (300 s without a token), a decode cap (32,768 since 2026-12-19, was 8,192) and a loop detector; a runaway is
  cancelled and retried once without thinking.
- **Tool-call validation:** structured errors with the tool's signature; parse failures tracked per model
  (`quail stats`). Both baseline and current runs: 0 parse failures on `ornith`.

RESULTS_PHASE3

## Phase 4 — context

- **4.1 Token accounting:** per-kind characters-per-token on every backend, calibrated from every request's reported
  prompt count, +15% headroom. Budget decisions are synchronous, so they never wait on llama-server's `/tokenize`;
  only `quail bench verify` tokenizes exactly. (An unused exact `TokenCounter` was removed in 0.4.0.)
- **4.2 Effective context (`quail bench context`):** `ornith-1.5:9b`, f16 KV, Ollama: 4/4 facts (incl. a two-hop
  question) at 8k, 16k, 32k, 64k and 112k → budget **110,462 tokens**. Prefill cost grows faster than linearly
  (16k: 13.7 s, 64k: 75.5 s, 112k: 171 s) — a single full re-read late in a long session costs minutes, which is what
  the rest of this work avoids.
- **4.3 Tool output policy:** 4,000-token cap per result, head + tail with a precise marker, full output in a
  scratch file.
- **4.4 Compaction:** trigger 78% of the measured budget, target 35%, cooldown 4 requests (near-full inside it only
  trims old tool output), summary as a same-model continuation returning pinned JSON facts. The size compared with the
  trigger is the server's last count plus an estimate of what was added since, so a large paste is counted before it
  is sent. When that message is what no longer fits, the summary continues the history before it (still a cache hit);
  when that doesn't fit either, it is a standalone request with the turns as text.
- **4.5 Subagents:** share the parent's frozen prefix; structured report. Measured on Ollama (1 slot): the child
  reused 2,741 of 2,776 prompt tokens (~135 ms instead of ~2.5 s); the parent's resume re-processed its history
  after the shared prefix (1.3–2.1k tokens, 1.2–1.8 s on these short fixtures — it grows with history).
- **4.6 Per-step bookkeeping is not worth caching (2026-12-11):** each step serializes the history for the
  telemetry record, the prefix-break check, the request hash and the size estimate. Measured on this Mac with a
  540 KB history (about 135k tokens, past the context budget): 0.3 ms to stringify every message and 0.3 ms to
  estimate, about 1 ms with the HMAC. Prefill of the same request takes seconds, so caching by message would save
  under 0.1% of a step and risks a stale entry when a message is rewritten (compaction, trimmed output, reminders).

## Phase 5 — speculative decoding

RESULTS_PHASE5

## 48 GB Mac: engine and model (2026-12-11)

quail moved to a 48 GB Apple-silicon Mac (about 36 GB available to the GPU). `quail bench run`, the 13 forced
fixtures and the 10 live tasks at temperature 0, on two engines and two sizes of Ornith-1.5. llama.cpp `llama-server`
(Homebrew) ran with `-c 131072 -np 1 -fa on --jinja -ngl 99`; `mlx_lm.server` 0.32.2 used its defaults with
`--max-tokens 8192`. Results are in `bench/results/48gb/`.

| Ornith-1.5 | 9B llama-server (Q4_K_M) | 9B MLX (OptiQ 4-bit) | **35B-A3B llama-server (Q4_K_M)** | 35B-A3B MLX (OptiQ 4-bit) |
|---|---|---|---|---|
| Live tasks passed | 10/10 | 10/10 | **10/10** | 10/10 |
| **Wall-clock per task** | 21.9 s | 38.7 s | **6.8 s** | 11.7 s |
| Forced replay prefill (73 requests) | 52.2 s | 37.4 s | 39.9 s | 29.7 s |
| Live: prompt tokens from cache | 92% | 76% | 90% | 74% |
| Decode | 45 tok/s | 38 tok/s | 86 tok/s | 62 tok/s |
| Live requests / reasoning tokens | 60 / 766 | 48 / 7,662 | 41 / 166 | 43 / 1,395 |

- **Engine: llama-server.** MLX prefills about 25–30% faster on identical requests (forced replay), but in a live
  loop it reuses less of the previous request (74–76% against 90–92%) and decodes more slowly, so each task takes
  1.7× as long. MLX also needs a placeholder API key in quail today.
- **Model: Ornith-1.5-35B-A3B.** Only about 3B parameters are active per token, so it decodes almost twice as fast
  as the 9B, reasons far less and finishes in fewer steps: 3.2× faster per task at the same pass rate. The Q4_K_M
  file is 21.7 GB and fits with a 128k context.
- The 9B's forced replay is slower here (52 s) than the 24 GB figure above (35 s). That figure was Ollama's build
  of the model, a different quantisation, so the two aren't comparable; later comparisons use this table.
- MLX's extra reasoning wasn't a cap quail sends to llama-server: the `thinkingBudget` capability is declared but
  nothing uses it. The difference is the engine and the quantisation's greedy path.

### The profile in context (2026-12-12)

The memory profile (src/memory/profile.ts) rides in the per-message `<context>` block, never the system prompt, so
`quail bench verify` still passes on every fixture ("every request extends the previous one"). Its cost is the bytes
it adds to user messages:

- **Code mode: left out.** The slice code mode would get is at most 400 characters plus tags (about 105 tokens),
  sent once per session. Across the 13 code fixtures a task's conversation is 16.6k characters on average, of which
  9.8k is the system prompt and tool schemas: the block adds 2.6% of a task's prefill when that prefix is cold and
  about 6% when it is already cached from the previous task. Both are over the 2% budget the plan set, so code mode
  doesn't carry it (estimated from the fixtures, not a live before/after run: `quail bench run` isolates its
  database, so it has no profile to send).
- **Ask: 400 characters, chat: up to 1,500.** Both send a fresh `<context>` block every turn already; the profile
  goes inside it.

## Harness improvements (2026-12-19)

Measured on the code model the author uses, `local/qwen4-35b-a3b-ud-iq4_xs` on llama-server (llama.cpp 1.2.0), thinking
low. Results are in `bench/results/v07-real/` and `bench/results/harness-2026-12-19/`.

**v07-real, 6 tasks built from real failed sessions, 3 runs each.** Baseline at 23ec4ca3 (the same-output stop only);
after at d82d24f4 (write_file append, test summaries, idempotent plan, prompt style, cut-off salvage, immediate
escalation, consult, 32k cap, plan reminder every fourth step, project block out of the system prompt).

| | Baseline | After |
|---|---|---|
| pass@1 | 78% (14/18) | 89% (16/18) |
| pass^3 | 67% | 83% |
| Seconds per task | 163 | 99 |
| Steps per task | 16.7 | 13.3 |
| `plan` calls (18 runs) | 48 | 9 |
| `edit_file` / `write_file` calls | 119 / 31 | 99 / 24 |

`quail eval compare` calls the pass-rate change "no clear change" (+11 points, 95% interval −3 to +25): 18 runs are
too few to separate it from noise. The time and step reductions are consistent across tasks. real-toml-subset went
0/3 → 1/3 and real-snake-features 2/3 → 3/3; the TOML failures that remain are wrong parsing (dotted keys, tables)
caught by hidden tests, not harness loops. One after-run's timing overlaps 3 minutes of model swaps caused by a
`bench verify` against the same server.

**Nudges, one run each against the after-run's seed 0 (5/6):** `finishGate` 5/6, `tryIt` 5/6, `continueOnAnnounce`
4/6, `stuckNudge` 4/6 (and one task took 646 s). None helped, so all four stay off.

**`--ctx-checkpoints 32`, forced replay of the 13 fixtures (73 requests):** prefill 112.1 s against 114.0 s for the
default, wall 117.5 s against 125.1 s, the same 79% from cache. Within noise: the preset is unchanged.

**Saved prompt cache (`[local] slotCache`), live `fix-missing-await` after a cold server start:** the first request
reads 205 new tokens (0.39 s) instead of 4,462 (4.4 s); the restore of the 421 MB slot file (3 context checkpoints
and the MTP draft state included) takes about 0.25 s. The second request still re-reads about 4,800 tokens in every
run, cache on or off: thinking switches off after a successful tool call and this template re-renders history when
it does. quail learns that per model, in its data folder, and every bench run started with a fresh one.

**The two times it missed (2026-12-31).** The file is named by the prefix's bytes, and ask and chat had the date in
theirs, so the first conversation of every day read it all again; and a restore that found no server running wasn't
tried again once quail had started one. New chats through `quail serve` with LFM3-1.7B, a 4,780-token prompt:

| New chat | Read before | Read after |
|---|---|---|
| Server not running, file on disk | 4,789 tokens (920 ms) | 4 tokens (9 ms) |
| Server running, file saved the day before | 4,790 tokens (882 ms) | 48 tokens (46 ms) |

Work mode still has the date in its prompt, since its messages don't carry the time.

Two runs on a fresh server hung for 13–16 minutes with the server showing no progress, and the watchdog didn't cut
them off; six more runs (three with the cache, three without) didn't reproduce it.

## Qwen4 drafting and batch size (2026-12-23)

`local/qwen4-35b-a3b-ud-iq4_xs` on the 48 GB Mac (M5 Pro), llama.cpp 1.2.0, 128k window, one slot.

**Prompt batch: `ubatch-size = 2048`.** A 16,756-token prompt, two runs each: 1,059 and 1,065 tok/s, against 931 and
936 with the default 512. In the Qwen4 preset.

**Drafting: unchanged (`draft-mtp`, length 3).** One quail turn that rewrites a 48-line file with `write_file` (817
tokens in that reply, about 1,100 in the turn), one run each unless given:

| Drafting | The `write_file` reply | Whole turn |
|---|---|---|
| **`draft-mtp`, length 3 (kept)** | 101–102 tok/s (2 runs) | 93–98 |
| the same, sampled drafts | 102 | 96 |
| `draft-mtp`, length 4 | 110 | 97 |
| `draft-mtp`, length 2, sampled drafts | 90 | 87 |
| `ngram-mod,draft-mtp`, length 2, sampled drafts | 73–74 (2 runs) | 75 |

- **Measure drafting in a quail turn, not with bare prompts.** Bare chat requests at temperature 1.0 ranked these the
  other way round: n-grams rewrote a file at 127–154 tok/s against 83, and length 2 beat 3. In a real turn the file is
  an argument of a tool call and the reply samples at 0.7, and most n-gram drafts were rejected (40% accepted).
- **DFlash2 is slower than no drafting.** Unsloth's `dflash-Qwen4-35B-A3B` drafter gave 36–64 tok/s on bare prompts at
  lengths 3 to 7, greedy and sampled, where no drafting gave 47–60 and MTP 58–83. Not tried in a quail turn.
- **Flash attention stays on.** llama.cpp turns it off by itself for the layers Metal can't run it for.

## Sorting the mail (2027-01-01)

`quail eval --suite initiative`: 40 made-up mails sorted in two requests, and ten sentences as typed after
`/tell-me-when`. Both models on llama-server 1.2.0, with tests running beside them; what counts is what the owner would get after
quail's own rules. "Unseen" are ten more sentences, written before the last change to the prompt and kept from whoever
made it. The last column of the table is the bar.

| | Qwen4-35B-A3B (IQ4_XS) | Ornith-35B (Q4_K_M) | Bar |
|---|---|---|---|
| Mail from a person left out | 0 of 18 | 0 of 18 | 0 |
| Wrongly `now` | 1 of 40 | 4 of 40 | at most 3 |
| Mails a wish waits for, found | 6 of 6 | 6 of 6 | 6 |
| That matter now, found | 12 of 13 | 13 of 13 | |
| Sentences read right, before | 7 of 10 | 8 of 10 | 9 |
| The same ten, after | 10 of 10 | 9 of 10 | 9 |
| Ten unseen ones, after | 8 of 10 | 10 of 10 | |
| Sorting 40 mails, with loading the model | 22 to 25 s | 19 to 21 s | |

- **Qwen4 meets the bar, Ornith misses it by one mail.** Two of Ornith's four are frauds from senders nobody can prove.
"Now" alone interrupts nobody: a closer look comes first.
- **Small models can't count days.** Ornith took "by 8 January" for the 7th, and Qwen4 left "by Friday" out. Since then
code reads the day from the words when they have one clear meaning.
- **Every time** is read by code too when the words say "whenever" or "every time": Qwen4 missed it in an unseen
sentence. That change came after the run, so the 8 of 10 is without it. Its other miss is a notice that names nobody
("my new passport is ready to collect"), which it took for something that isn't mail.
- **Two 35B models don't fit.** In one run another quail loaded its model at the same moment: Ornith failed with
"Insufficient Memory" and no mail was sorted. In the assistant such mail waits and is tried again after ten minutes.

## Open questions from the plan, answered here

| Question | Answer on this machine |
|---|---|
| llama-server: which `timings` field reports cached tokens | `cache_n` (evaluated: `prompt_n`; drafts: `draft_n`, `draft_n_accepted`) |
| `/apply-template` renders `tools` | Yes (the tool block appears in the rendered prompt; verification depends on it) |
| A native call to a tool absent from `tools` | Not relied on: `call_tool` works everywhere; direct calls to long-tail tools are still accepted when the parser returns them |
| Ollama native tool calls grammar-constrained | Not observed: 0 parse failures in all runs; the harness validates regardless |
| Closing a stream stops decoding | Yes on both (contract test: the server sees the connection close) |
| Parent routed back to its warm slot with 2 slots | RESUME_ANSWER |
| Per-tensor/expert offload in Ollama | Not exposed by the API; the runner's flags are fixed by Ollama |
| llama-server loads Ollama's GGUF blobs | Yes — `ornith-1.5:9b`'s blob loads directly (the vision projector is a separate blob, not needed for text) |
| Ollama cached-token count | Reported (`prompt_eval_cached_count`, 0.40+) |
