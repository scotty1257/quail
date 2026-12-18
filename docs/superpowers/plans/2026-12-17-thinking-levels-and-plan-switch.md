# Thinking levels per model, and a plan mode switch — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the author set how much a model thinks (off / low / medium / high), remembered per model, from the
terminal, quail web and the desktop app, and give web and desktop a visible plan mode switch.

**Architecture:** One `ThinkLevel` scale. Each backend turns a level into its own request field (llama-server
`thinking_budget_tokens`, OpenRouter `reasoning`, Ollama `think`). A pure `offeredLevels` says which levels a model
can take; the engine sends them with `status.changed`, and the page's Thinking menu and the terminal's `/think` use
them. The chosen level is saved under `[thinking.models]` in config.toml. The plan switch calls the existing `/plan`
command through `command.invoke`.

**Tech Stack:** TypeScript, Node, Ink (terminal), React + Astryx (web), zod protocol schemas, vitest with the fake
servers in `test/fake-openai.ts` and `test/fake-ollama.ts`.

**Spec:** `docs/superpowers/specs/2026-12-17-thinking-levels-and-plan-switch-design.md`

## Global Constraints

- The cache prefix stays byte-identical: no level change touches the system prompt or tool schemas; never send
  `reasoning_effort` to llama-server (it goes to the chat template).
- llama-server budgets: `low` = 1024, `medium` = 4096, `high` = none. Field: `thinking_budget_tokens`.
- Starting level with nothing saved: `[think] <mode> = false` → `off`; `true` → `high` for a local model, `medium`
  for a hosted one (`isHosted`, `src/agent/session.ts`), then clamped to what the model offers.
- Saved per model under `[thinking.models]`, key = the full model id as `Session.model` holds it.
- Protocol: `status.changed` gains optional `thinkLevels`; bump `PROTOCOL` minor 8 → 9 in
  `src/engine/protocol/version.ts`.
- User-facing text: plain English, sentence case, names the setting (`[thinking.models]`).
- Every implementer: `git merge --ff-only main`, symlink `node_modules`, test first, `npm run check` green, commit
  `feat(<scope>): …` with a why-body. CHANGELOG/README are the lead's (Task 8).

## Review Focus

1. **A model that always reasons, set to off** (OpenRouter rejects `enabled: false`): the turn must still run, and
   Off disappears from that model's choices. Test in Task 1.
2. **A saved level the model no longer offers** (catalogue changed, or a hand-edited config value like `"max"`):
   clamp to the nearest offered level, never send it. Test in Task 3.
3. **Model ids with `/` and `:` as TOML keys** (`openrouter/anthropic/claude-sonnet-5.5`, `local/ornith:q4`): the
   save must round-trip, quoted. Test in Task 3.
4. **The router still turns thinking off on carry-on steps**: a level must not leak into a step `routeThinking`
   sends as `false`. Test in Task 1.
5. **Plan switch while an approval waits, or in work/chat mode**: switch disabled / not shown; shift+tab in work
   mode only toggles auto. Test in Task 7.

---

### Task 1: Levels reach each backend's request

**Files:**
- Create: `src/llm/thinklevels.ts` (the type and budgets only; Task 2 adds `offeredLevels`)
- Modify: `src/llm/backend.ts`, `src/llm/llamaserver.ts`, `src/llm/openai.ts`, `src/llm/client.ts`
- Test: `test/thinklevels-request.test.ts`

**Interfaces:**
- Produces: `export type ThinkLevel = 'off' | 'low' | 'medium' | 'high'` and
  `export const LLAMA_THINK_BUDGET: Record<'low' | 'medium', number> = { low: 1024, medium: 4096 }` in
  `src/llm/thinklevels.ts`; `export function levelOf(t: Think | undefined): ThinkLevel` (false/undefined → off,
  true → high); `export function thinkOf(l: ThinkLevel): Think` (off → false, else the level string).
  `export function alwaysThinks(model: string): boolean` in `src/llm/client.ts`.
- `Think` in `src/llm/backend.ts` stays `boolean | 'low' | 'medium' | 'high'`; `true` keeps meaning "on, the
  provider's default" for callers that pass booleans (custom agents, `--think`).

- [ ] **Step 1: Write the failing tests** (fake-openai records request bodies)
  - `llama-server: low sends enable_thinking true and thinking_budget_tokens 1024` — and `medium` → 4096;
    `high` and `true` → `enable_thinking: true`, no `thinking_budget_tokens`; `false` → `enable_thinking: false`.
  - `llama-server never sends reasoning_effort` for any level.
  - `openrouter: false sends reasoning {enabled:false}`; `'low'` → `{ effort: 'low' }`; `true` → `{ enabled: true }`.
  - `openrouter model that rejects enabled:false is retried without reasoning and marked alwaysThinks` — the fake
    answers the first request 400 `"Reasoning is mandatory for this endpoint and cannot be disabled"`; expect the
    stream completes, the second body has no `reasoning`, and `alwaysThinks(model) === true`.
  - `a level is not sent on a step the router turns off`: `routeThinking({ enabled: 'medium', step: 'tool',
    policy: 'router', toggleUnsafe: false })` returns `false`.
- [ ] **Step 2: Run** `npx vitest run test/thinklevels-request.test.ts` — expect failures on the budget and
  `enabled:false` cases.
- [ ] **Step 3: Implement.** `LlamaServerBackend.kwargs`/`body`: add `thinking_budget_tokens` at the top level of
  the body for `low`/`medium`. `openai.ts` body: for OpenRouter, `false` → `{ enabled: false }`. `client.ts`: on a
  `no_think` error when `useThink === false`, add the model to a new `alwaysThinksSet` and retry with `think`
  undefined (the existing `noThink` path stays for levels).
- [ ] **Step 4: Run** the test file, then `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat(llm): thinking levels reach llama-server and OpenRouter requests`.

### Task 2: Which levels a model offers

**Files:**
- Modify: `src/llm/thinklevels.ts`, `src/llm/openrouter.ts`
- Test: `test/thinklevels-offered.test.ts`

**Interfaces:**
- Consumes: `ThinkLevel`, `alwaysThinks` (Task 1).
- Produces: `OpenRouterModel.reasoning: boolean` (from `supported_parameters` including `'reasoning'`);
  `export function cachedOpenRouterModel(id: string): OpenRouterModel | undefined` (sync read of the existing cache
  file, undefined when absent or unreadable); `export function offeredLevels(config: Config, model: string):
  ThinkLevel[]` in `src/llm/thinklevels.ts`, always in scale order.

- [ ] **Step 1: Write the failing tests**, one per row:
  - llama-server provider model → `['off','low','medium','high']`.
  - OpenRouter, catalogue `reasoning: true` → all four; same model after `alwaysThinks` → `['low','medium','high']`.
  - OpenRouter, catalogue `reasoning: false` → `['off']`; no cache file → all four.
  - Ollama `gpt-oss:20b` → `['low','medium','high']`; Ollama `qwen3:8b` → `['off','high']`.
  - Any other provider (e.g. `mlx/…`, `nvidia/…`) → `['off','high']`.
  - `parseCatalog` sets `reasoning` from `supported_parameters`.
- [ ] **Step 2: Run** `npx vitest run test/thinklevels-offered.test.ts` — FAIL (`offeredLevels` not defined).
- [ ] **Step 3: Implement** `offeredLevels` by provider kind (resolve with the same lookup `backendFor` uses in
  `src/llm/client.ts`; export a small `providerKind(config, model)` there if none exists) and the catalogue lookup.
- [ ] **Step 4: Run** the tests and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat(llm): quail knows which thinking levels each model takes`.

### Task 3: Starting level, saved per model

**Files:**
- Modify: `src/config/index.ts` (type, defaults, template comment), `src/config/edit.ts`, `src/llm/thinklevels.ts`,
  `src/agent/session.ts:301`, `src/interaction/slash/model.ts` (`switchModel`)
- Test: `test/thinklevels-config.test.ts`

**Interfaces:**
- Consumes: `offeredLevels` (Task 2), `isHosted` (`src/agent/session.ts`).
- Produces: `Config.thinking: { policy: 'router' | 'fixed'; models: Record<string, ThinkLevel> }` (default
  `models: {}`); `export function clampLevel(level: ThinkLevel, offered: ThinkLevel[]): ThinkLevel` (nearest by
  scale position, ties go lower); `export function startingLevel(config: Config, model: string, mode: Mode):
  ThinkLevel`; `export function saveThinkLevel(path: string, model: string, level: ThinkLevel): void` in
  `src/config/edit.ts`.

- [ ] **Step 1: Write the failing tests**
  - `saveThinkLevel` writes `[thinking.models]` with a quoted key and reads back for
    `openrouter/anthropic/claude-sonnet-5.5` and `local/ornith:q4`; a second save of the same model replaces the
    line; an existing `[thinking] policy = "fixed"` line survives.
  - `startingLevel`: saved `low` → `low`; nothing saved, `[think] code = true`, local → `high`; hosted → `medium`;
    `[think] chat = false` → `off`; saved `"max"` (hand-edited, invalid) → falls back to the mode default; saved
    `off` on an `alwaysThinks` model → `low`.
  - `clampLevel('off', ['low','medium','high'])` → `low`; `clampLevel('medium', ['off','high'])` → `high`.
  - A new `Session` starts with `think === thinkOf(startingLevel(...))`; `switchModel` to a model with a saved level
    sets `s.think` to it.
- [ ] **Step 2: Run** `npx vitest run test/thinklevels-config.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `edit.ts`: let `writeScalar`/`editTomlValue`/`readsBack` take a dotted table
  (`thinking.models`) and quote a key that isn't a bare TOML key. Config load ignores a `[thinking.models]` value that
  isn't a `ThinkLevel`.
- [ ] **Step 4: Run** the tests and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat(config): each model remembers its thinking level`.

### Task 4: `/think` takes levels; terminal shows the level

**Files:**
- Modify: `src/interaction/slash/general.ts` (`cmdThink`), `src/interaction/commands.ts` (help, arg hint),
  `src/ui/statusbar.tsx`
- Test: `test/think-command.test.ts`

**Interfaces:**
- Consumes: `offeredLevels`, `startingLevel`, `levelOf`, `thinkOf`, `saveThinkLevel`, `configPath()`.

- [ ] **Step 1: Write the failing tests** (command context fakes as in `test/slash-neutral.test.ts`)
  - `/think low` on a llama-server model sets `s.think = 'low'`, saves `[thinking.models]`, notice
    `Thinking: low (saved for <model>)`.
  - `/think off` on an `alwaysThinks` model → warn notice `<model> always thinks: choose low, medium or high`,
    nothing changes.
  - `/think medium` on an `['off','high']` model → warn notice listing `off, on`.
  - `/think on` → the starting level, or `high` when that is off; bare `/think` toggles off ↔ that level.
  - `/think nonsense` → `Usage: /think [off|low|medium|high|on]`.
  - Status bar badge text: `✻ think low`, `✻ think` for `high`/`true`, `no think` for off.
- [ ] **Step 2: Run** `npx vitest run test/think-command.test.ts` — FAIL.
- [ ] **Step 3: Implement**; a failed save is an error notice naming `~/.config/quail/config.toml` and keeps the
  level for this conversation.
- [ ] **Step 4: Run** and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat(think): /think sets off, low, medium or high per model`.

### Task 5: The engine tells clients the levels

**Files:**
- Modify: `src/engine/protocol/events.ts` (`status.changed`), `src/engine/protocol/version.ts`,
  `src/engine/host.ts` (`statusFrame`, the told-status comparison near line 756), `web/src/store.ts`
- Test: `test/desktop-host.test.ts` (add cases), `test/web-connection.test.ts` (add a case)

**Interfaces:**
- Produces: `status.changed.thinkLevels?: ThinkLevel[]` (zod `z.array(z.enum(['off','low','medium','high']))
  .optional()`, doc comment "1.9"); `StatusLine.thinkLevels?: ThinkLevel[]` in `web/src/store.ts`, read with the
  existing `pick` guard.

- [ ] **Step 1: Write the failing tests:** a session on a llama-server model emits `status.changed` with all four
  levels; after `/think low` the next frame has `think: 'low'`; after `/model` to an `['off','high']` model the
  frame's `thinkLevels` changes; the page store keeps `thinkLevels` and drops a malformed one.
- [ ] **Step 2: Run** the two test files — FAIL.
- [ ] **Step 3: Implement**; a change in offered levels alone must re-send status.
- [ ] **Step 4: Run** and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat(engine): status says which thinking levels the model takes`.

### Task 6: Thinking menu in web and desktop

**Files:**
- Create: `web/src/thinkmenu.ts`, `web/src/views/ThinkMenu.tsx`
- Modify: `web/src/views/StatusBar.tsx`, `web/src/views/Conversation.tsx`
- Test: `test/web-thinkmenu.test.ts`

**Interfaces:**
- Consumes: `StatusLine.think`, `StatusLine.thinkLevels` (Task 5).
- Produces: `export function thinkItems(status: Pick<StatusLine, 'think' | 'thinkLevels'>): { level: ThinkLevel;
  label: string; current: boolean }[]` and `export function thinkLine(level: ThinkLevel): string` (`/think <level>`)
  in `web/src/thinkmenu.ts`.

- [ ] **Step 1: Write the failing tests:** labels `Off`, `Low`, `Medium`, `High`; for `['off','high']` the labels are
  `Off`, `On`; `think: true` marks `high` current; no `thinkLevels` → `[]` (menu hidden, the old badge shows);
  `thinkLine('low') === '/think low'`.
- [ ] **Step 2: Run** `npx vitest run test/web-thinkmenu.test.ts` — FAIL.
- [ ] **Step 3: Implement** the menu as a ghost `sm` button after the model button, labelled with the current item
  (`Thinking: Low`), opening an Astryx menu the way `ModelPicker` opens at its button; choosing sends
  `command.invoke` with `thinkLine`; disabled while `status.busy` with the tooltip `Change thinking when quail is
  done (/think)`.
- [ ] **Step 4: Run** and `npm run check` — PASS; then open `quail web --origin http://localhost:4318`, check the
  menu on a local and an OpenRouter model, screenshot.
- [ ] **Step 5: Commit** `feat(web): a Thinking menu sets the level for the conversation's model`.

### Task 7: Plan switch and shift+tab in web and desktop

**Files:**
- Create: `web/src/approvalmode.ts`
- Modify: `src/engine/host.ts` (`setPlanMode`), `web/src/views/StatusBar.tsx`, `web/src/views/Conversation.tsx`,
  `web/src/composer.ts` (key handling)
- Test: `test/web-approvalmode.test.ts`, `test/desktop-host.test.ts` (one case)

**Interfaces:**
- Produces: `export type ModeStep = { kind: 'auto'; on: boolean } | { kind: 'plan'; on: boolean }` and
  `export function nextApprovalStep(s: { mode: Mode; auto: boolean; planMode: boolean }): ModeStep` in
  `web/src/approvalmode.ts`. Auto uses the existing `session.setAuto`; plan sends `command.invoke` `/plan on|off`.

- [ ] **Step 1: Write the failing tests:** code mode: ask → `{auto,on:true}`; auto → `{plan,on:true}`; plan →
  `{plan,on:false}`. Engine: `/plan on` while auto is on turns auto off and the `mode` event says
  `{ planMode: true, auto: false }` (today `setPlanMode` at `src/engine/host.ts:699` leaves auto on; `setAuto` already
  turns plan off). Work mode: ask ↔ auto only. The plan switch renders only when `status.mode === 'code'` and is
  disabled while an approval waits (`StatusBar` test with `approvalWaiting`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** a `PlanSwitch` beside `AutoSwitch` (label `Plan first`, same size, disabled message
  `Answer the waiting approval first`) and shift+tab in the composer (only when no menu is open; `e.preventDefault()`
  so focus stays).
- [ ] **Step 4: Run**, `npm run check`, then try both in `quail web` and the desktop app (`npm run desktop` or the
  project's run skill), screenshot.
- [ ] **Step 5: Commit** `feat(web): plan mode has a switch and shift+tab, as in the terminal`.

### Task 8: Docs and a live check (lead)

- [ ] README: `/think` levels, `[thinking.models]`, the Thinking menu and plan switch on web/desktop; the config
  template in `src/config/index.ts` documents `[thinking.models]`.
- [ ] CHANGELOG under `## [Unreleased]`: one line for thinking levels per model, one for the plan switch.
- [ ] Live: on llama-server with `/think low`, a prompt that thinks long shows about 1k tokens of reasoning in
  `/perf`; `quail bench verify` still reports an identical prefix across a level change.
- [ ] `npm run check` on `main`; commit `docs(think): …`.
