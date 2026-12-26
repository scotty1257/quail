# /tune: each local model's own values

Approved 2026-12-26.

**Why.** The owner switches between many local models (nine in three days). Temperature goes by mode, the same for every
model; Qwen4's sampling is fixed in the code; the context window and batch size are fixed for the whole folder. 15 of
the 17 GGUFs in the folder carry their maker's suggested sampling, and quail overrides its temperature.

**What it is.** `/tune` in the terminal, quail web and the Quail app opens a panel for the conversation's model:

```
Tune  gemma-4-26b-a4b-it
                       now               maker suggests
  Answering
❯ Temperature          0.2 in code mode  1
  Top-p                0.95              0.95
  Top-k                64                64
  Min-p                0.05              –
  Presence penalty     0                 –
  Repeat penalty       1                 –
  Loading
  Context window       131072            –
  Prompt batch size    512               –

enter change · m use maker's · r reset · esc close
```

- **Nothing changes until the owner changes it.** Every model keeps today's values, Qwen4 included.
- **A value the owner sets wins** in every mode, thinking or not, and is saved for that model in config.toml.
- **Answering values** apply from the next request and are no part of the prompt, so the cache prefix is untouched.
- **Loading values** need the model to load again, which empties its prompt cache, so quail saves them and asks first.
- **A model on a server of its own** (`[providers.x]` on this Mac) and an Ollama model get the answering values only.
- **Hosted models** are refused, with a sentence.
- **`quail eval`** runs with the owner's values, so runs before and after a change can be compared.

**Not in it.** Searching for the best values by measuring; values per mode or per thinking level; tuning a model other
than the conversation's; the small helper requests (titles, memory), which keep their fixed low temperature;
`quail bench live`, which stays at temperature 0 so its runs compare.

## Approaches

1. **By hand, in a panel on each surface** (picked). Seconds to change, works for any model.
2. quail measures and picks. Less guesswork, but about ten runs per task and value to tell a 10-point gain from luck.
3. Config file only. No panel to build, but nothing shows what applies now or what the maker suggests.

## Facts checked on llama-server 1.2.0 (build 13368)

- With no sampling in the request it uses the GGUF's `general.sampling.*` values, then its own defaults
  (top-k 40, top-p 0.95, min-p 0.05, penalties off).
- `GET /v1/models?reload=1` makes the router read its `--models-preset` file again. It unloads only a model whose section
  changed; the server keeps running. So a loading value needs a reload of that model, not the server restart the owner
  was first told of.

## Calls left to the builder, made here

- **Where values live.** A table per value with the model as the key, as `[context]` and `[thinking.models]` are:
  `[tune.temperature] "local/gemma" = 0.8`. Loading values go under `[local]` (`[local.ctxSize] "gemma" = 65536`,
  `[local.batchSize]`), which a project's settings and a browser can't change.
- **m** takes the maker's value for the row under the cursor. On Qwen4, whose usual values already are the maker's and
  differ with thinking, it resets the row.
- **Reloading** is a key (`l`) or a button shown while the loaded model runs with other values than the saved ones. It
  is refused while quail is working.
- **A flag in `[local] args`** (`-c`, `-ub`) wins over the preset, so that row is shown but can't be changed.
- **Limits:** temperature 0–2, top-p 0–1, top-k 0–1000, min-p 0–1, presence penalty −2–2, repeat penalty 0.5–2,
  context window 8192 to what the model was trained for, prompt batch 64–2048.
- **A front end without a panel** (the stdio helper) prints the table as Markdown.
