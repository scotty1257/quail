# How many repeats per task make a 10-point change stand out from noise?

Research for [issue #3](https://github.com/scotty1257/quail/issues/3). No models were run. All numbers below are
arithmetic on published formulas, with the inputs stated, so they can be redone once quail has real per-task data.

## Answer

- **Statistic:** compare two harness versions with a **paired difference on the same tasks**. Average each task's K
  runs into a per-task pass rate first, then take the difference per task and average across tasks. The **task is
  the cluster**: never treat 25 × K attempts as independent coin flips. The headline is pass@1, estimated as the mean
  over K runs. pass@k and pass^k are useful extras, not the decision number.
- **Repeats:** with **25 tasks, about 10 runs per task per version** detect a 10-point change at α = 0.05 (two-sided)
  with 80% power. This assumes the average per-task Bernoulli variance is about 0.15, meaning roughly half the tasks
  are "on the bubble". The range is 7 runs if most tasks are settled (variance 0.10) and 16 runs in the worst case
  (every task at 50%). With 20 tasks it is 12 runs; with 30 tasks it is 8.
- **One run is useless for this.** A single paired run of 25 tasks has a 95% CI of about ±21 points on the
  difference, and the smallest change it reliably detects is about 31 points.
- **Budget:** if one full run takes 1 hour, 10 runs per version is about 10 hours per version, or 20 hours for a
  fresh A/B. One hour per comparison cannot detect 10 points. Practical schemes are in
  [Making it fit the budget](#making-it-fit-the-budget).
- **Temperature and seed:** Ollama accepts `options.temperature` and `options.seed`, but even `temperature: 0` with a
  fixed seed is not reproducible across runs. Prompt caching changes the batch size and so the kernels used, and
  Ollama has said it won't add a determinism flag. Evaluate at the temperature users actually get, and treat
  repeats as independent samples instead of trying to remove the noise.

## The arithmetic

### Model

Task *i* has a true pass probability *pᵢ* under a harness version. One run of it is a Bernoulli(*pᵢ*) outcome with
within-task variance σᵢ² = *pᵢ*(1 − *pᵢ*). With *n* tasks and *K* runs per task, the per-task mean has variance
σᵢ²/*K*. This is the decomposition in Miller, §3 and §3.1, of *Adding Error Bars to Evals*
([arXiv 2411.00640](https://arxiv.org/html/2411.00640v1)):

```
Var(mean score) = (Var(x) + E[σᵢ²]) / n          (§3, one sample per question)
Var(sᵢ)         = σᵢ² / K                        (§3.1, K resamples per question)
```

Miller's sample-size formula for comparing models A and B (§5, Eq. 9):

```
n = (z_{α/2} + z_β)² · (ω² + σ_A²/K_A + σ_B²/K_B) / δ²
ω² = Var(x_A) + Var(x_B) − 2·Cov(x_A, x_B)      (variance of the true per-task difference)
```

The paired-difference standard error is SE_{A−B} = √(SE_A² + SE_B² − 2·SE_A·SE_B·Corr(s_A, s_B)) (§4.2). Pairing
removes task difficulty, which is the biggest variance term. On a coding suite, easy tasks are easy for both
versions.

Inputs: δ = 0.10, α = 0.05 two-sided (z = 1.960), power 80% (z = 0.842), so (z_{α/2} + z_β)² = **7.85**.

### Repeats per task, when the change affects tasks fairly evenly (ω² ≈ 0)

Solving Eq. 9 for K with K_A = K_B = K and σ_A² ≈ σ_B² ≈ σ²:

```
K = 7.85 · 2σ² / (n · δ²)
```

| average σ² (what it means)                          | n = 20 | n = 25 | n = 30 |
| --------------------------------------------------- | -----: | -----: | -----: |
| 0.10: most tasks always pass or always fail          |      8 |      7 |      6 |
| 0.15: about half the tasks are on the bubble         |     12 | **10** |      8 |
| 0.25: worst case, every task at 50%                  |     20 |     16 |     14 |

As a sanity check on 0.15: a suite where 40% of tasks pass about 95% of the time, 30% pass about 5% of the time and
30% are coin flips has E[σ²] ≈ 0.7 × 0.0475 + 0.3 × 0.25 ≈ 0.11. A 4–9B model on new tasks is likely to be more
erratic than that, so 0.15 is a reasonable planning value. Measure it after the first baseline batch (see
[Procedure](#procedure)).

### What a given K buys (n = 25, σ² = 0.15)

| K per version | SE of the difference | 95% CI half-width | smallest change detected (80% power) |
| ------------: | -------------------: | ----------------: | -----------------------------------: |
|             1 |              11.0 pt |          ±21.5 pt |                                31 pt |
|             3 |               6.3 pt |          ±12.4 pt |                                18 pt |
|             5 |               4.9 pt |           ±9.6 pt |                                14 pt |
|            10 |               3.5 pt |           ±6.8 pt |                            **9.7 pt** |
|            16 |               2.7 pt |           ±5.4 pt |                                 8 pt |

SE = √(2σ² / (n·K)) and the detectable change is 2.80 × SE. A t-distribution with 24 degrees of freedom (critical
value 2.06 rather than 1.96) adds about 5% to these numbers. That is one reason to round K up.

### The limit no number of repeats removes (ω² > 0)

Repeats only shrink within-task noise. If the change helps a few tasks a lot and leaves the rest alone, the
variance of the true per-task effect, ω², stays in the formula however large K gets. With n = 25 and δ = 0.10,
the largest ω² Eq. 9 can tolerate even at K → ∞ is 25 × 0.01 / 7.85 ≈ **0.032**. A 10-point gain made entirely of
2–3 tasks flipping from fail to pass has ω² ≈ 0.09, and detecting that as a general effect would take about 71
tasks.

So with 25 tasks, K = 10 answers the question **"did this change make quail better on these tasks?"** It does not
answer "will it be better on coding tasks in general?" when the gain is concentrated. For a harness regression gate
the first question is usually the right one. To make the second claim, add tasks instead of repeats: Miller's §3.1
point is that once σ²/K is well below Var(x), more resamples barely help.

## Established practice

### Anthropic: "A statistical approach to model evaluations"

Five recommendations ([Anthropic, 19 Nov 2024](https://www.anthropic.com/research/statistical-approach-to-model-evals);
full formulas in [Miller, arXiv 2411.00640](https://arxiv.org/html/2411.00640v1)):

1. Use the central limit theorem: report the mean with SEM, and a 95% CI of ±1.96 × SEM.
2. Cluster standard errors on the unit of randomisation (§2.2, Eq. 4). For quail the K runs of one task are a
   cluster.
3. Reduce variance within questions by resampling K times and using per-question means (§3.1).
4. Analyse paired differences when two models (here, two harness versions) answer the same questions (§4.2).
5. Use power analysis to choose the sample size before running (§5, Eqs. 9–10).

On temperature, §3.3 ("Don't touch the thermostat!") says: "In neither case should the sampling temperature be
adjusted for the sake of reducing variance in the scores." Lowering it changes what is being measured and can raise
the variance of the per-question means.

### SWE-bench

- The leaderboard is single-run **pass@1**. The submission checklist requires "a pass@1 submission (does not attempt
  the same task instance more than once)". Pass@k, where any of k attempts counts, is not accepted. Best@k is
  allowed only if a separate module of the system chooses which attempt to submit
  ([SWE-bench/experiments checklist](https://github.com/SWE-bench/experiments/blob/main/checklist.md)). It does not
  report error bars or repeat runs. The noise is absorbed by size: Verified has 500 tasks.
- Bjarnason, Silva and Monperrus, *On Randomness in Agentic Evals*
  ([arXiv 2602.07150](https://arxiv.org/html/2602.07150v2)), ran 10 independent runs of each configuration on
  SWE-bench Verified:
  - Single-run pass@1 "vary by 2.2 to 6.0 percentage points depending on which run is selected".
  - The variance "persists even with theoretically deterministic sampling (temperature 0.0)".
  - Trajectories diverge early, with a median first divergence at token 5 by default and token 56 at
    temperature 0.
  - Detecting a 2-point gain at 80% power takes about 9 runs per agent on 500 tasks (their Table 2).
  - They recommend multiple runs, power analysis, and reporting pass@k (an optimistic bound) and pass^k (a
    pessimistic bound) alongside pass@1.
- The SWE-agent paper ([arXiv 2405.15793](https://arxiv.org/pdf/2405.15793)) reports 6 runs of GPT-4 on SWE-bench Lite:
  the mean was 17.94% with a standard deviation of 0.49, and the authors noted that *per-instance* results changed
  considerably between runs. That is the same picture as above: the aggregate is stable over many tasks, while
  individual tasks flip.

### aider

- The polyglot leaderboard reports one run over 225 Exercism exercises
  ([leaderboard](https://aider.chat/docs/leaderboards/)). `pass_rate_1` and `pass_rate_2` are **not** independent
  repeats. The second try sends the model the first 50 lines of failing test output, so `pass_rate_2` is "solved
  within two attempts with feedback" ([benchmarks.md](https://github.com/Aider-AI/aider/blob/main/aider/website/docs/benchmarks.md);
  `--tries` defaults to 2 in [benchmark.py](https://github.com/Aider-AI/aider/blob/main/benchmark/benchmark.py)).
- aider's "Randomness" section: requests are made identical across runs, for example by stripping wall-clock times
  from test output, and request and reply hashes are logged to detect nondeterminism. The OpenAI API was still "not
  deterministic, even at `temperature=0`". To size the effect, aider ran all 133 exercises 10 times each and showed
  the range as error bars ([benchmarks.md](https://github.com/Aider-AI/aider/blob/main/aider/website/docs/benchmarks.md)).
- aider's stated noise: "typically +/- 2% between runs with identical prompts"
  ([Sonnet seems as good as ever](https://github.com/Aider-AI/aider/blob/main/aider/website/_posts/2024-08-26-sonnet-seems-fine.md))
  and "expect normal variance of +/- 1-2%" on single runs
  ([quantization post](https://github.com/Aider-AI/aider/blob/main/aider/website/_posts/2024-11-21-quantization.md)).
  Those figures are for 133–225 tasks. On 25 tasks, the same per-task flakiness gives about √(225/25) = 3× the spread.
- One idea to copy: **make the harness's own requests deterministic.** No timestamps or random temp-dir names in
  prompts or tool output. That way the remaining variance comes from the model, not from quail. It also matches
  quail's cache-prefix rule.

### pass@k and pass^k

- **pass@k** is the probability that at least one of k samples passes. Its unbiased estimator from n ≥ k samples with
  c passes is 1 − C(n−c, k)/C(n, k) (Chen et al., *Evaluating Large Language Models Trained on Code*,
  [arXiv 2107.03374](https://arxiv.org/abs/2107.03374)). It measures what retries could reach, not what a user sees on
  one turn, so it is the wrong decision metric for a harness change.
- **pass^k** is the probability that all k trials pass, a reliability metric introduced by τ-bench (Yao et al.,
  [arXiv 2406.12045](https://arxiv.org/abs/2406.12045)). It is worth reporting for small models, because flakiness
  is what users notice. With K = 10 runs it can be computed for k up to 10 at no extra cost.
- **pass@1 estimated from K runs** is simply the mean of the per-task pass rates. That is the number the table above
  is about.

## Ollama: temperature and seed

- **Options.** `/api/chat` and `/api/generate` take `options.temperature` and `options.seed`, along with `top_k`,
  `top_p`, `min_p` and the rest. The API docs show `seed` with `temperature: 0` under "reproducible outputs"
  ([api.md](https://github.com/ollama/ollama/blob/main/docs/api.md)).
- **Not deterministic in practice.** In [ollama#16860](https://github.com/ollama/ollama/issues/16860) (closed 26 Jun
  2026), Ollama contributor jessegross explained why temperature 0 with seed 42 gave different output depending on
  cache history. Changing how much of the prompt is cached changes the batch size, "which can result in different
  kernels being selected"; each result is equally valid but differs in floating point. GGUF kernels on Macs are
  "a little more stable" than MLX ones, but not always. Ollama does not plan a flag to make inference fully
  deterministic, because the performance cost is too large.
  - This matters directly for quail: every agent step reuses the prompt cache by design, so cache state, and with it
    the numerics, differs between runs.
  - [ollama#5321](https://github.com/ollama/ollama/issues/5321) (open) reports the same thing from the other
    direction: with seed, temperature 0 and a fixed `num_ctx`, the first request differs from later identical ones.
- **Seed gotcha.** Seeds above 2⁵³ lose precision because options are decoded as float64, so distinct seeds can give
  identical output ([ollama#19078](https://github.com/ollama/ollama/issues/19078), open). Use small integers.
- **What quail does today.** `src/llm/ollama.ts` sends `temperature` and never sends `seed`. `quail bench live` forces
  code-mode temperature to 0 (`src/bench/run.ts`). `quail eval` uses the configured mode temperature, which defaults
  to 0.2 for code (`src/config.ts`).

**Recommendation.** Run the eval at the production code temperature (0.2) rather than 0, following Miller §3.3:
users get 0.2, and temperature 0 only delays divergence (Bjarnason et al.). Send `seed = run index` (1…K) so a
surprising run can be roughly replayed while the K runs stay distinct. Don't promise byte-identical replays. Run
tasks one at a time, so that concurrent requests don't add batch variation on top of cache variation. That last
point is an inference from the batch-size explanation in #16860, not a documented Ollama guarantee.

## Procedure

1. **Baseline batch.** Run the suite K₀ = 5 times on the current `main`, with seed = run index and production
   temperature. Record the per-task pass counts.
2. **Measure σ².** For each task, compute vᵢ = K/(K−1) · p̂ᵢ(1 − p̂ᵢ) and average them. Recompute
   K = 7.85 · 2·v̄ / (n · 0.01), and top the baseline up to that K, which is about 10.
3. **Candidate.** Run the candidate harness K times with the same seeds.
4. **Decide.** Compute dᵢ = p̂_B,i − p̂_A,i and Δ = mean(dᵢ). Report two numbers:
   - **On these tasks:** SE = √(Σᵢ (v_A,i/K_A + v_B,i/K_B)) / n. This decides whether the harness change is real.
   - **Clustered across tasks:** SE = sd(dᵢ)/√n, a paired t over tasks with n − 1 degrees of freedom (Miller,
     recommendations 2 and 4). If this one is much wider, the gain is concentrated in a few tasks. List the tasks
     that flipped.
5. **Report** pass@1 with its 95% CI, Δ with its CI, pass^K per version, and per-task pass counts. Tasks that went
   from 10/10 to 0/10 are worth reading even when Δ is not significant.

## Making it fit the budget

At 1 hour per full run, the plan above costs about 10 hours per version. Ways to cut that, from cheapest to most
work:

- **Reuse the baseline.** The baseline A only needs re-running when the model digest, Ollama version or quail's
  `main` changes. Each candidate then costs about 10 hours, which is one overnight run.
- **Screen first, confirm second.** Three runs per version (3 h each) detect changes of about 18 points or more, which
  is enough to catch big regressions. Go to 10 runs only when the screen is inconclusive.
- **Spend runs where the variance is.** A task that went 10/10 or 0/10 in the baseline contributes almost no
  variance. Give every task at least 2–3 candidate runs to catch flips, and put the rest on tasks with mixed baseline
  outcomes (Neyman allocation, Kᵢ ∝ σᵢ). Keep the per-task means equally weighted when averaging. If about half the
  suite is settled, this roughly halves the cost. This is a standard stratified-sampling result, not something the
  cited eval papers prescribe.
- **Shorter tasks.** The current `bench live` tasks take 15–21 s each on `ornith-1.5:9b` (`bench/baseline.json`). A
  25-task suite of that size runs in about 8 minutes, so K = 10 fits in about 80 minutes per version. Repeats are
  cheap when tasks are cheap. Prefer more short tasks over a few long ones, since that also shrinks ω².

## Side finding

`quail eval --suggest` (`src/eval.ts`, around line 270) keeps only the **latest** result per task and model, then
picks the model with the higher pass rate on that role's suite. That is a single run over a handful of tasks (the
code suite has 4 today), so its 95% CI spans tens of points and the suggestion can flip on noise. A follow-up should average over the history and require the
gap to exceed its CI before suggesting a switch.

## Sources

- Miller, *Adding Error Bars to Evals*, arXiv 2411.00640: https://arxiv.org/html/2411.00640v1
- Anthropic, *A statistical approach to model evaluations*: https://www.anthropic.com/research/statistical-approach-to-model-evals
- Bjarnason, Silva and Monperrus, *On Randomness in Agentic Evals*, arXiv 2602.07150: https://arxiv.org/html/2602.07150v2
- SWE-bench submission checklist: https://github.com/SWE-bench/experiments/blob/main/checklist.md
- Yang et al., *SWE-agent*, arXiv 2405.15793: https://arxiv.org/pdf/2405.15793
- aider leaderboard: https://aider.chat/docs/leaderboards/
- aider benchmark write-up, "Randomness" section: https://github.com/Aider-AI/aider/blob/main/aider/website/docs/benchmarks.md
- aider benchmark harness: https://github.com/Aider-AI/aider/blob/main/benchmark/benchmark.py
- aider, *Sonnet seems as good as ever*: https://github.com/Aider-AI/aider/blob/main/aider/website/_posts/2024-08-26-sonnet-seems-fine.md
- aider, quantization post: https://github.com/Aider-AI/aider/blob/main/aider/website/_posts/2024-11-21-quantization.md
- Chen et al., *Evaluating Large Language Models Trained on Code*, arXiv 2107.03374: https://arxiv.org/abs/2107.03374
- Yao et al., *τ-bench*, arXiv 2406.12045: https://arxiv.org/abs/2406.12045
- Ollama API docs: https://github.com/ollama/ollama/blob/main/docs/api.md
- ollama#16860, prompt-cache restore changes deterministic output: https://github.com/ollama/ollama/issues/16860
- ollama#5321, outputs inconsistent despite seed and temperature: https://github.com/ollama/ollama/issues/5321
- ollama#19078, seed precision above 2⁵³: https://github.com/ollama/ollama/issues/19078
