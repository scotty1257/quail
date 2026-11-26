# Benchmarks

`quail bench` measures what actually costs time in an agent loop: re-processing the prompt (prefill). Every tool
step resends the whole conversation, so the share of prompt tokens served from the server's KV cache decides
wall-clock time far more than decode speed does. Changes are judged by **wall-clock time per task with no drop in
task success**.

- `fixtures/` — ten recorded single-turn sessions, plus three two-turn sessions made by chaining two of them (`multi-*`: they
  exercise the seam at a new user turn, where some templates re-render earlier reasoning) (the live tasks, run on `ornith-1.5:9b`). Forced replay sends them verbatim,
  one generated token per request, so prefill and cache numbers compare exactly across runs, settings and backends.
  Your own sessions can be exported privately with `quail bench export <id>` (they go to
  `~/.local/share/quail/bench/fixtures`, never here).
- `baseline.json` — forced + live results before the prefix-stability work (Phase 1), Ollama 0.40.16 on an
  Apple-silicon Mac with 24 GB.
- `results/` — later runs worth keeping, named after what they measured.

```sh
quail bench run -m <model>                    # both modes
quail bench forced --reasoning preserve       # compare reasoning replay policies
quail bench compare bench/baseline.json <new.json>
```
