# Harness techniques that raise small-model coding success and diff quality

Research for [#2](https://github.com/scotty1257/quail/issues/2), part of the map in #1. Researched 2026-11-29.

**Question.** What do published harnesses and studies show raises task success and diff quality, with numbers for 2–9B
models where they exist? For each technique this note gives the measured effect, the model size it was measured on,
the wall-clock cost, whether it fits quail's constraints, and which of the seven lever families it belongs to.

**quail's constraints** (from #1): few tools per mode, flat schemas, a frozen cache prefix (system prompt and tool
schemas byte-identical across turns), unattended auto mode with no new human steps, and at most +30% wall-clock per task.

**Lever families:** context · edit reliability · check loops · self-review · decomposition · escalation and sampling ·
prompt rules.

## The short answer

1. **Very little published evidence uses 2–9B models on agentic repo-level coding.** Most harness ablations ran on
   GPT-4-class models. The small-model numbers that do exist come from aider's leaderboard (single files, Exercism),
   SWE-Gym (Qwen2.5-Coder 7B/14B/32B), Diff-XYZ (Qwen2.5-Coder 0.5–7B), Less-is-More (7–8B function calling) and
   Mingbird (2–9B on Ollama, not coding-specific). quail's own eval (#1's eval-suite item) is the only way to get
   numbers for ornith-1.5:9b and qwen3.5:4b. The literature can rank which levers to try first. It can't rank how much
   each one helps.
2. **The strongest small-model signals:**
   - **Test feedback** adds +6 to +11 points at 3–8B on aider's benchmark.
   - **A finish gate** gives about +0.10 at 2B.
   - **Serving context hygiene:** a 2k `num_ctx` drops the score by 19.5 points.
   - **Edit-format choice:** small models do far better rewriting the whole file than writing diffs, and udiff fails at ≤7B.
   - **An external verifier on best-of-n** goes from 10 to 13.3 at 7B, but costs about 8× the time.
3. **The weakest signals for small models:**
   - **Intrinsic self-review or self-repair** without external feedback is roughly neutral to harmful (Huang et al.;
     Olausson et al.). It only pays when execution feedback or a stronger model's feedback goes in.
   - **Architect/editor splits** and sampling-heavy pipelines (Agentless, Monkeys) work, but their measured gains come
     from frontier or 32B+ models, and they cost far more than +30%.
4. **Small-model failure modes to target** (SWE-Gym, zero-shot 7B in OpenHands): 40–46% of runs end with an **empty
   patch** and 40–47% get **stuck in loops**. Interventions aimed at "never finish without a diff and a green check"
   and "break loops" hit the biggest buckets.

## Technique table

Abbreviations: pp = percentage points; FT = fine-tuned (not a harness lever, listed for context only).

| # | Technique | Family | Measured effect | Model size | Wall-clock cost | Fits quail? |
|---|---|---|---|---|---|---|
| 1 | Feed test failures back once (aider "pass 2") | check loops | Qwen2.5-Coder-7B 51.9→57.9 (+6.0); Llama-3.1-8B 26.3→37.6 (+11.3); Qwen2.5-Coder-3B 33.8→39.1 (+5.3); 1.5B 28.6→31.6 (+3.0) [A1] | 1.5–8B | one extra round only on failures | **Yes.** quail has `checks.verify` / `checks.auto = "test"`. The lever is making tests the default where they're cheap. |
| 2 | Lint/syntax check on every edit, reject or flag bad edits (SWE-agent ACI) | check loops / edit reliability | 18.0 vs 15.0 without linting (−3.0); 10.3 with no edit tool at all [S1] | GPT-4 Turbo | tiny | **Yes.** quail runs LSP diagnostics after edits. Check that a syntax-breaking edit is reported as loudly as a failed match. |
| 3 | Unit-test / trace feedback in self-debugging | check loops | StarCoder-15.5B MBPP 47.2 → 50.6 (simple) → 52.2 (UT) → 53.2 (UT+trace); TransCoder 70.0→76.6. Most gain arrives in 1–3 turns [S2] | 15.5B | 1–3 extra turns | **Yes.** Supports condensing test output and including the failing assertion and trace. |
| 4 | Whole-file rewrite instead of diffs for small models | edit reliability | Every ≤14B model on aider's edit leaderboard ran in `whole` format at 97–100% well-formed. On polyglot, Qwen2.5-Coder-32B scored 16.4 whole vs 8.0 diff (well-formed 99.6% vs 71.6%) [A1] | 32B (polyglot); 0.5–14B whole-only | whole is "slow and costly" on big files [A2] | **Partly.** quail has `write_file`. A size-gated rule ("files under N lines: rewrite whole") is cheap to test. Slow on large files. |
| 5 | Search/replace over unified diff for small models | edit reliability | Diff-XYZ generation exact match, Qwen2.5-Coder-7B: search-replace 0.28 vs udiff 0.06, udiff-l 0.00. 3B: 0.14 vs 0.01. "Smaller open models still struggle regardless of representation" [D1] | 0.5–7B | none | **Yes, and quail already does it** (`edit_file` old/new strings). Confirms: don't move to udiff. |
| 6 | Flexible patch application (tolerate whitespace and indent drift) | edit reliability | Turning flexible patching off gave **9× more editing errors** [A3] | GPT-4 | none | **Yes, already done** (whitespace-tolerant match, re-indent, `closestRegion`). Worth measuring which fallback fires on ornith. |
| 7 | Code in markdown, not JSON (tool-call args) | edit reliability | All 4 models tested scored worse returning code in JSON, with more Syntax/IndentationErrors; strict mode didn't help [A4] | Sonnet 3.5, GPT-4o, DeepSeek-Coder-V2 (large) | none | **Open question.** quail's `edit_file` puts code inside JSON tool arguments. Worth an A/B: a fenced SEARCH/REPLACE block in text (parsed by the forgiving tool-call parser) vs JSON args. A one-time change keeps the cache prefix frozen. |
| 8 | "High level" edits: prompt for whole functions/blocks, not minimal line hunks | edit reliability / prompt rules | Without it, editing errors rose 30–50% [A3] | GPT-4 Turbo | none | **Yes.** A prompt rule in the frozen system prompt. |
| 9 | Prevent "lazy" placeholder code (`# ... rest unchanged`) | edit reliability / diff quality | udiff cut lazy comments 3× (GPT-4 Turbo 20%→61%). Emotional-appeal prompts *lowered* scores [A3] | GPT-4 Turbo | none | **Yes, as a check, not a format.** Detect placeholder comments in `write_file`/`new_string` and reject them (mechanical diff-quality check). |
| 10 | Bounded file viewer (100-line window) | context | 18.0 at 100 lines; 14.3 at 30 lines; 12.7 with the full file [S1] | GPT-4 Turbo | saves tokens | **Yes.** Check `read_file`'s default range. Full-file reads hurt even GPT-4. |
| 11 | Summarized search (list matching files, capped) vs iterative paging | context | 18.0 summarized; 12.0 iterative; 15.7 no search [S1] | GPT-4 Turbo | saves turns | **Yes.** `grep` output should be capped and grouped by file. |
| 12 | Hide old observations (keep last 5 in full) | context | 18.0 vs 15.0 with full history [S1] | GPT-4 Turbo | saves prefill | **Careful.** Rewriting old messages invalidates the KV cache from that point. Do it only at compaction boundaries (quail's existing design), not every step. |
| 13 | Ranked repo map (tree-sitter, graph-ranked, ~1k-token budget) | context | No ablation published [A5]. In aider's SWE-bench Lite run, the map-guided file pick was right in 70.3% of tasks [A6] | GPT-4o / Opus | one-time per session | **Yes, already done** (frozen into the prefix). Untested on small models. Measure map-on vs map-off on ornith. |
| 14 | Hierarchical localization: file → skeleton → lines | context / decomposition | File-level hit rate 81.7% combined vs 78.7% prompt-only. Skeletons beat whole files for element localization (58.3% vs 53.7%) at ~1/7 the cost [G1] | GPT-4o | 3 extra calls up front | **Partly.** A "skeleton view" mode for `read_file`/`code_nav` fits. A fixed pipeline doesn't fit quail's open-ended agent. |
| 15 | Iterative retrieval (retrieve → generate → retrieve again) | context | In-file 23.3 → vanilla RAG 38.3 → 2 iterations 42.6 (function level) [R1] | GPT-3.5 (function level); CodeGen 350M–6B line level | 1 extra generation | **Maybe.** Close to "show neighbouring files that use this symbol". Conventions-from-neighbours is a context lever worth testing. |
| 16 | Serving hygiene: adequate `num_ctx`, light quantization | context | Qwen2.5-Coder-32B: 71.4 fp16 vs 51.9 at Ollama's 2k default (well-formed 90.2%→46.2%); q4_K_M 66.9; q2_K 61.7 [A7] | 32B | none | **Yes.** quail sets `num_ctx`. Make sure the eval logs truncation so it is never silent. |
| 17 | Fewer tools offered | prompt rules / context | Llama-3.1-8B: a query failed with 46 tools and succeeded with 19. Latency down up to 70–80% for 7–8B models [L1]. Mingbird: 0.20 ms per prefill token at 4B, so 256 tools cost 33.6 s per turn at 2B [M1] | 1.5–8B | saves time | **Yes, as a fixed per-mode set.** Less-is-More picks tools *per query*, which would break the frozen prefix. Keep quail's static small set. |
| 18 | Finish gate: re-read the task and check delivery point by point before accepting "done" | self-review | Leave-one-out at 2B: −0.098 without it. Executable completion guards gave a paired +0.10 over text re-read alone. Turned "silent abandonment" into completion or an explicit blocker [M1] | 2B (also 4–12B in the full grid) | +1 model turn per task | **Yes, strong candidate.** Pair it with quail's `verify` gate: "no finish with an empty diff, and check each requirement". Targets SWE-Gym's 40%+ empty-patch bucket. |
| 19 | Intrinsic self-correction / self-review without external signal | self-review | Performance often doesn't improve and sometimes degrades [H1]. Code Llama-13B self-repair ≈ +10% relative on HumanEval at matched budget, none on APPS. Repair success 9.1% with its own feedback vs 39.3% with GPT-4 feedback [O1] | 13B; GPT-3.5/4 | +1–2 turns | **Weak.** Use self-review only for **mechanical, checkable** items (stray edits, debug prints, unused imports, files outside the plan). Leave open-ended "is this good?" out. |
| 20 | Anti-loop guard (signature-level repeat detection) | escalation / prompt rules | Stuck-in-loop rate (same action 3×): 47.0% Lite / 39.6% Verified for zero-shot Qwen2.5-Coder-7B in OpenHands [W1]. Mingbird single case at 4B: 156 calls and 0 artifacts → 15 calls and 3 artifacts [M1] | 4–7B | saves time | **Yes, already done** (repeat guard, strikes, heavy handover). Measure how often it fires on ornith. |
| 21 | Malformed tool-call rescue | edit reliability | Mingbird converts 3 malformed shapes into calls (part of its harness margin, not isolated) [M1] | 2–4B | none | **Yes, already done** (forgiving parsing, PLAN §1.3). |
| 22 | Escalate to a bigger model on failure | escalation | aider's SWE-bench Lite run alternated GPT-4o and Opus over up to 6 attempts until "plausible": 20.3 first attempt → 26.3 total. 77% of resolves came on attempt 1 [A6]. Cascades with self-generated tests: −26% average cost at equal or better accuracy [C1] | large models | retries can add >100% on hard tasks | **Yes, already done** (`escalateAfter`, heavy model). Cap total time to stay near +30%. Measure how many tasks the handover rescues. |
| 23 | Best-of-n with a verifier / test-based selection | escalation and sampling | SWE-Gym MoatlessTools Lite: 7B (FT) 10.0 → 13.3 with a 7B verifier at k=8. 32B: 19.7→26.3. OpenHands 32B Verified best@16 32.0 vs pass@16 42.8 [W1]. Agentless: majority vote 25.7 → +regression tests 27.0 → +reproduction tests 32.0 [G1]. Repeated sampling raised DeepSeek-Coder-V2 coverage 15.9%→56% at 250 samples [K1] | 7B–32B; DeepSeek-V2 | ~k× (8× for k=8) | **No, not by default.** It blows the +30% budget. Possible later as an opt-in "hard task" mode, or n=2 only when the first attempt fails `verify`. |
| 24 | Architect/editor (planner model writes prose, editor model writes edits) | decomposition | +1 to +10 pp over solo (gpt-4o-mini + itself: 55.6→60.2; o1-mini + DeepSeek: 61.1→71.4) [A8] | frontier + DeepSeek-V2.5 | ~2× calls | **Weak fit.** No small-model data, and two models must share 24 GB. quail's `models.agent` covers the reverse split. The same-model variant (+4.6 for 4o-mini) is the only one worth an eval. |
| 25 | Code actions instead of JSON actions (CodeAct) | prompt rules / tools | Up to +20% success across 17 LLMs on API-Bank-style tasks [K2] | 17 models incl. open | fewer turns | **Not for quail.** It needs an execution sandbox as the action space, and it fights "few flat tools". It does support letting the shell tool do multi-step work. |
| 26 | Harness design dominates for small models | all | Mingbird vs other harnesses at 2B: 0.821 vs 0.017–0.271; at 4B: 0.876 vs 0.465–0.801. Mean 585 s per cell vs 233–866 s [M1] | 2–35B (≈3B active) | — | Context: the harness gap is largest at the smallest sizes, which supports quail's premise. |
| — | Fine-tuning on trajectories (SWE-Gym, for scale) | not a lever | Qwen2.5-Coder-7B OpenHands Lite 1.0 → 10.0 FT; zero-shot empty-patch rate 40.3% [W1] | 7–32B | — | Out of scope (#1). Listed only to show how low zero-shot 7B starts on SWE-bench. |

## Per-family takeaways for the v0.6 list

- **Context.** The evidence favours *bounded* views (a 100-line window, capped grouped search, skeletons) over more
  text, plus serving hygiene (`num_ctx`). The repo map and LSP are already in. The open question is whether they help
  ornith, so measure ablations (map on/off) rather than add features. "Conventions from neighbouring files" has no
  direct study. RepoCoder's iterative retrieval is the closest analogue.
- **Edit reliability.** Keep search/replace and the forgiving matcher. The two untested-on-quail levers with real
  evidence are (a) **code outside JSON** (aider's JSON penalty) and (b) **whole-file rewrite for small files** (every
  small model on aider's board ran whole). Add a **placeholder/lazy-code rejection** as a cheap diff-quality check.
- **Check loops.** This family has the most reliable small-model evidence (+5 to +11 pp at 3–8B from one round of test
  feedback). The lever is defaulting to running tests (or a targeted subset) where the project has them, and condensing
  failures to the assertion plus a short trace.
- **Self-review.** Make it mechanical and gated: a finish gate that rereads the task, refuses an empty diff and lists
  stray-edit and debug-leftover findings computed by code. Open-ended self-critique by a 4–9B model is not supported
  by the evidence.
- **Decomposition.** No small-model evidence that planner/editor splits help. Agentless-style fixed localization helps
  frontier models at low cost. For quail, the plan tool plus re-injecting the plan after compaction (Mingbird M3) is
  the low-risk form.
- **Escalation and sampling.** Escalation is already in. Best-of-n with tests clearly raises success but costs k×. The
  only variant that might fit +30% on average is "retry once (fresh context or heavy model) only when `verify` still
  fails", because most tasks pass on attempt 1 (77% of aider's resolves).
- **Prompt rules.** Supported: whole-block edits (30–50% fewer edit errors), a short fixed tool set, no emotional
  appeals. All of these go in the frozen system prompt, so they're cache-safe.

## Gaps

- No published ablation isolates the repo map, the edit format *inside agent loops* or finish gates on 7–9B coding models.
- Aider's numbers are single-file Exercism tasks. SWE-bench numbers are Python only. Nothing covers multi-file TS with
  project conventions.
- Mingbird's results are directional (n=18 per arm, single trials, replication noise up to 0.069).
- Diff-quality metrics (minimality, stray edits) are rarely reported. Aider's laziness benchmark is the only
  diff-quality number found.

## Sources

- [A1] aider leaderboard data, `edit_leaderboard.yml` and `polyglot_leaderboard.yml`: https://github.com/Aider-AI/aider/tree/main/aider/website/_data (pass_rate_1 = first try, pass_rate_2 = after seeing test errors); rendered at https://aider.chat/docs/leaderboards/
- [A2] aider edit formats: https://aider.chat/docs/more/edit-formats.html
- [A3] aider, "Unified diffs make GPT-4 Turbo 3X less lazy": https://aider.chat/2023/12/21/unified-diffs.html
- [A4] aider, "LLMs are bad at returning code in JSON": https://aider.chat/2024/08/14/code-in-json.html
- [A5] aider, "Building a better repository map with tree sitter": https://aider.chat/2023/10/22/repomap.html
- [A6] aider, "How aider scored SOTA 26.3% on SWE Bench Lite": https://aider.chat/2024/05/22/swe-bench-lite.html
- [A7] aider, "Details matter with open source models" (quantization, `num_ctx`): https://aider.chat/2024/11/21/quantization.html
- [A8] aider, "Separating code reasoning and editing" (architect/editor): https://aider.chat/2024/09/26/architect.html
- [S1] Yang et al., SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering: https://arxiv.org/abs/2405.15793 (ablation table)
- [S2] Chen et al., Teaching Large Language Models to Self-Debug: https://arxiv.org/abs/2304.05128
- [G1] Xia et al., Agentless: Demystifying LLM-based Software Engineering Agents: https://arxiv.org/abs/2407.01489
- [W1] Pan et al., Training Software Engineering Agents and Verifiers with SWE-Gym: https://arxiv.org/abs/2412.21139
- [K1] Brown et al., Large Language Monkeys: Scaling Inference Compute with Repeated Sampling: https://arxiv.org/abs/2407.21787
- [K2] Wang et al., Executable Code Actions Elicit Better LLM Agents (CodeAct, the basis of OpenHands): https://arxiv.org/abs/2402.01030
- [O1] Olausson et al., Is Self-Repair a Silver Bullet for Code Generation?: https://arxiv.org/abs/2306.09896
- [H1] Huang et al., Large Language Models Cannot Self-Correct Reasoning Yet: https://arxiv.org/abs/2310.01798
- [D1] Diff-XYZ: A Benchmark for Evaluating Diff Understanding (JetBrains Research): https://arxiv.org/abs/2510.12487 (v2, Table 5)
- [R1] Zhang et al., RepoCoder: Repository-Level Code Completion Through Iterative Retrieval and Generation: https://arxiv.org/abs/2303.12570
- [L1] Less is More: Optimizing Function Calling for LLM Execution on Edge Devices: https://arxiv.org/abs/2411.15399
- [C1] Chen et al., Model Cascading for Code: https://arxiv.org/abs/2405.15842
- [M1] Mingbird: A Local-First Agent Harness Enabling Small Open Models to Complete Real Tasks: https://arxiv.org/abs/2610.02001
