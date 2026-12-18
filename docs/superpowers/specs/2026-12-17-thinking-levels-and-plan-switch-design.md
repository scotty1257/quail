# Thinking levels per model, and a plan mode switch — design

Approved in conversation on 2026-12-17.

## Why

Thinking is only on or off today. The author wants to set how much a model thinks, from quail web and the desktop
app as well as the terminal, and the choices should fit the selected model, since each provider takes different
settings. In the same pass, plan mode gets a visible control on web and desktop: today it is only reachable by
typing `/plan`, so it looks missing.

## What exists

- `[think] <mode> = true|false` sets the default per mode; `/think on|off` changes one conversation
  (`src/interaction/slash/general.ts`, `Session.think: boolean`).
- The thinking router (`src/agent/think.ts`) turns thinking off on steps that carry on after a successful tool call.
  It stays; a level applies on the steps where the router lets the model think.
- OpenRouter: `src/llm/openai.ts` already sends `reasoning: { effort }` when `think` is a string, and nothing sends one.
- llama-server: requests send only `chat_template_kwargs.enable_thinking`. `Capabilities.thinkingBudget` is declared
  true and unused.
- Ollama: `think` takes levels (gpt-oss).
- The page already types `status.think` as `boolean | 'low' | 'medium' | 'high'` (`web/src/store.ts`); there is no
  control for it, nor for plan mode (only a `plan` badge once it is on).

### Measured: llama-server takes a budget per request

On the installed llama.cpp (1.1.1, build 12977), a request carrying `thinking_budget_tokens: 32` (or
`reasoning_budget_tokens: 32`) stopped reasoning at about 32 tokens and answered (97 characters of reasoning against
893 without, Qwen4-35B-A3B). It is a sampler limit, so the rendered prompt, and the cached prefix, do not change.
`reasoning_effort` also exists, but it goes to the chat template and can change the rendered prompt; quail does not
send it.

## Design

**Levels.** One scale everywhere: `off`, `low`, `medium`, `high`. Each model offers only the levels it can take:

| Backend | Off | Low / Medium / High |
| --- | --- | --- |
| llama-server | `enable_thinking: false` | `thinking_budget_tokens`: 1024 / 4096 / none (the `watchdog.maxTokens` cap still applies) |
| OpenRouter, model lists `reasoning` | `reasoning: { enabled: false }` (today nothing is sent, so a reasoning model kept reasoning) | `reasoning: { effort }` (OpenRouter turns effort into a budget for budget-style models) |
| OpenRouter, model always reasons | not offered | as above |
| OpenRouter, no `reasoning` | only Off | not offered |
| Ollama, levels (gpt-oss) | not offered | `think: 'low' \| 'medium' \| 'high'` |
| Ollama, other | `think: false` | only On (`think: true`), shown as a single On choice |

A model that refuses Off (the `no_think` backend error) is remembered as "always reasons" so Off is not offered again.

**Remembered per model.** Choosing a level saves it for that model in config:

```toml
[thinking.models]
"openrouter/anthropic/claude-sonnet-5.5" = "medium"
"local/ornith-1.5-35b-a3b" = "low"
```

Switching the conversation's model restores that model's saved level. A model with no saved level starts from the
mode default: `[think] <mode> = false` means `off`; `true` means `high` on a local model (no budget, as today) and
`medium` on a hosted one (closest to the provider's own default effort, so the bill doesn't jump). A level the model
doesn't offer is moved to the nearest one it does. (The table is `[thinking.models]`, not `[think.models]`, because
`[think]` holds one boolean per mode.)

**Terminal.** `/think off|low|medium|high` (`on` means the model's starting level when that isn't off, else `high`;
bare `/think` toggles between off and that level). A level the model doesn't offer is refused with a notice that
lists the ones it does. The status
bar shows the level, not just that thinking is on.

**Web and desktop.** A **Thinking** menu next to the model button in the status bar, listing the levels the current
model offers, with the current one marked. Disabled while the conversation is busy, as the model button is.

**Plan mode switch.** A **Plan** switch beside the Auto-approve switch, shown only in code mode. It calls the engine's
existing `setPlanMode`; turning auto on turns plan off and the reverse, as in the terminal. Disabled while an approval
waits. Shift+tab in the composer cycles ask first → auto → plan, as in the terminal.

## Constraints

- The cache prefix stays byte-identical: level changes never touch the system prompt or tool schemas, and quail never
  sends `reasoning_effort` to llama-server.
- Few, flat choices; nothing new in the model-facing prompt.
- Tests use the fake servers; a test checks each backend's request body for each level.

## Approaches

1. **Levels mapped per backend, saved per model (chosen).** One scale the author learns once; each backend turns it
   into its own setting; the menu hides what the model can't do.
2. **Raw provider settings** (token numbers, effort names as each provider spells them). Most control, but a
   different control per model, and the author asked for it to just fit the model.
3. **Per-mode levels only** (`[think] code = "medium"`). Smallest change, but switching between a local and a hosted
   model would carry the wrong level across, which is the case the author raised.

## Left to the builder

- Where the per-model level lives in `Session` and the protocol, and how a saved choice reaches config (reuse the
  existing settings writer).
- Which of the two llama-server field names to send (both work; pick one, note why).
- How the page learns which levels a model offers (engine sends them with the status, from the backend's
  capabilities and the OpenRouter catalogue quail already reads).
- Non-goals: Ollama models other than gpt-oss getting levels; per-mode-per-model settings; a token-number field.
