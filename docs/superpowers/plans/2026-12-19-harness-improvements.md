# Harness improvements from the 2026-12-19 session review — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the four places where quail's loop let the local model down in real sessions: lost long output,
loops it can't see out of, a one-size prompt, and a prefix that can't be reused across sessions and projects.

**Architecture:** Each task is a small change behind an existing seam (a tool, the watchdog, the repeat guard, the
prompt builder, the request path). Behaviour that a measurement should decide ships behind a config key, and the
`v07-real` eval suite (Task 0) decides its default.

**Tech Stack:** TypeScript on Node, vitest with test/fake-openai.ts and test/fake-ollama.ts, llama.cpp llama-server.

**Spec:** the session review of 2026-12-19 (this plan's Context section). CLAUDE.md is binding.

## Context (the spec)

Evidence from recorded sessions:
- glm-flash ran `npm test | grep -A<n>` 201 times; the jest error was buried in a React stack trace and the model
  never read the scratch file holding the full output. (Same-output stop already landed in 23ec4ca3.)
- qwen4-35b's `write_file` of a TOML header hit the 8,192-token cap; the arguments were thrown away (about 95 s of
  generation) and the model was told to write in parts with `edit_file` anchors.
- Models call `plan` two or three times before working (same steps twice, then `start 1`).
- `models.heavy` defaults to `local/ornith-35b-gguf`, a sibling of the code model; the nudges (finishGate,
  continueOnAnnounce, tryIt, stuckNudge) are all off.
- The code-mode prompt is "written for 2–9B models" and goes unchanged to hosted models.
- The system prompt carries the file list and repo map, frozen at session start, so the prefix differs per project
  and the map goes stale.

## Global Constraints

- `npm run check` green; the only lint warnings allowed are the existing `useExhaustiveDependencies` ones.
- New behaviour has a test; tests use the fake servers, temp dirs and `vi.stubEnv`; directories from `src/paths.ts`.
- The system prompt and tool schemas stay byte-identical within a conversation; changing facts ride in `<context>`.
  Any task touching request building runs `quail bench verify` (it uses fixtures, not a live model) and keeps it passing.
- Security-sensitive files (`src/tools/shell.ts`, `src/tools/edit.ts`, `src/tools/classify.ts`, `src/settings.ts`)
  fail closed: a write the model makes by any new route goes through the same approval and ask reasons as today.
- Prompt text is an array of lines joined with `'\n'`; user-facing text is plain English and names the setting.
- New config keys are documented in the config template in `src/config/index.ts`; the lead adds README and CHANGELOG.
- Implementers work in a worktree (`git merge --ff-only main`, link `node_modules`), commit on their branch with a
  Conventional Commit and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, and report branch, commit, tests,
  a proposed CHANGELOG line. They do not edit CHANGELOG.md, README.md or PLAN.md.

## Review Focus

1. A salvaged or appended write to a protected or outside-the-project path must ask exactly as `write_file` does today
   (Tasks 1, 5: test with a path `writeAskReason` flags).
2. Output that merely contains "FAIL" or "Error" but is not test-runner output must reach the model unchanged
   (Task 2: test with a log line `ERROR: disk full` and a short `FAIL` line).
3. Changing model mid-conversation (`/model`) must not change the frozen system prompt of that conversation
   (Task 4: test that the style is chosen once per conversation).
4. Consult mode after the conversation read a secret must refuse or ask exactly like the handover (Task 8: test with
   an egress taint set).
5. The project map moved out of the system prompt must come back after compaction drops the first message
   (Task 10: test with a compacted conversation).

## Waves

- Wave 1, parallel (disjoint files): Tasks 1, 2, 3, 4.
- Wave 2, one at a time (all touch `src/agent/session.ts`): Tasks 5, 6, 7, 8, 9, 10, 11.
- Measurement: Task 12 (lead), after each wave lands.

---

### Task 0: `v07-real` eval suite (dispatched 2026-12-19)

Six tasks modelled on the failed sessions (persist todos, TOML subset, snake features, big-repo wrap, buried
traceback, C++ header), per-task `maxSteps` 40 / `timeoutSec` 900, hidden tests, and reference solutions in tests.
Baseline: `quail eval --suite v07-real --runs 3 --models local/qwen4-35b-a3b-ud-iq4_xs --record <dir>`.

### Task 1: `write_file` append mode

**Files:** Modify `src/tools/edit.ts`; Test `test/write-append.test.ts`

**Interfaces:** Produces `write_file` argument `append?: boolean` (Task 5 relies on it).

- [ ] **Step 1: Write the failing tests**
  - `appends content to an existing file`: file `a.txt` = `one\n`; call with `{path:'a.txt', content:'two\n', append:true}`; file is `one\ntwo\n`.
  - `creates the file when it is missing`.
  - `append is allowed past edits.maxRewriteLines`: a 500-line file, `maxRewriteLines` 100, append succeeds.
  - `append still rejects a placeholder` (`// ... existing code ...`).
  - `append asks for a protected path`: same ask reason as a plain write to `~/.gitconfig` (Review Focus 1).
  - `preview shows only the appended lines as added`.
- [ ] **Step 2: Run them; expect FAIL** (`npx vitest run test/write-append.test.ts`).
- [ ] **Step 3: Implement** `append` in the schema (`.describe('Add content to the end of the file instead of replacing it')`); the description gains one sentence: "With append: true, adds content to the end, for writing a long new file in parts." Result text: `Appended N lines to <path> (now M lines).`
- [ ] **Step 4: Run; expect PASS; `npm run check`.**
- [ ] **Step 5: Commit** `feat(tools): write_file can append, for writing a long file in parts`.

### Task 2: Test-output summary in `run_command`

**Files:** Create `src/tools/testoutput.ts`; Modify `src/tools/shell.ts`, `src/eval/task.ts`; Test `test/testoutput.test.ts`

**Interfaces:** Produces `summarizeTestOutput(out: string): string | undefined`: a summary when `out` is longer than
4,000 characters and holds a recognised runner's failure report, else `undefined`. `condenseTestOutput` moves here
and `src/eval/task.ts` imports it.

- [ ] **Step 1: Write the failing tests**, one fixture per runner in `test/fixtures/testoutput/`: jest (`● name` blocks, React frames under `node_modules`), vitest (`FAIL` + `⎯⎯⎯` blocks), node:test (`✖ failing tests:`), unittest (`FAIL:`/`ERROR:` + Traceback), pytest (`___ test_x ___`, `E   ` lines), cargo (`---- x stdout ----`, `failures:`). Each asserts the summary keeps every failing test's name, its first error or assertion line, the first stack frame outside `node_modules` and runtime internals, and the runner's totals line; and is under 3,000 characters.
  - `returns undefined for short output` and `for long non-test output containing ERROR: disk full` (Review Focus 2).
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `summarizeTestOutput`. In `shell.ts` use it on `out` before the hints are appended: when it returns a summary, the body becomes `<summary>\n[test output summarised: the full output is in the saved file named below]` and the full `out` is what the session saves to its scratch file (read `src/tools/output.ts` `capOutput` and how the session saves full output; pass the full text through the same path rather than a new one). `display` keeps the raw tail.
- [ ] **Step 4: Run; expect PASS; `npm run check`.**
- [ ] **Step 5: Commit** `feat(tools): run_command shows a failing test run's errors, not its stack traces`.

### Task 3: An idempotent `plan` tool

**Files:** Modify `src/tools/plan.ts`; Test `test/plan-tool.test.ts` (extend if a plan test exists)

- [ ] **Step 1: Failing tests**
  - `the same steps again leave the plan as it is`: steps A,B; start 1; steps A,B again → statuses kept, output starts `Plan unchanged.`
  - `start on the step already in progress says so`: output `Step 1 is already in progress.`, not an error.
  - The description no longer contains `3+ steps`; it says `Use it when the task has several separate parts.`
- [ ] **Step 2: Run; expect FAIL.** **Step 3: Implement** (steps compared after trimming). **Step 4: PASS, `npm run check`.**
- [ ] **Step 5: Commit** `fix(tools): sending the same plan twice no longer resets it`.

### Task 4: Code-mode prompt by model class, and debugging rules

**Files:** Modify `src/modes/index.ts`, `src/config/index.ts`; Test `test/code-prompt-style.test.ts`

**Interfaces:** Produces config `prompts.style: 'auto' | 'checklist' | 'prose'` (default `'auto'`) and
`promptStyle(config: Config, model: string): 'checklist' | 'prose'` (auto: `isHosted(model)` → prose).

- [ ] **Step 1: Failing tests**
  - `a local model gets the checklist`, `a hosted model gets the prose rules`, `prompts.style overrides auto`.
  - `the style is chosen once per conversation`: build the prompt, switch `s.model` to a hosted model, rebuild → byte-identical (Review Focus 3).
  - Both styles contain the two debugging rules, verbatim in the checklist:
    `When a test or command fails, read the first error and the code at the line it names before you run anything else.`
    `Long output is saved to a file named in the result. Read that file instead of running the command again with other filters.`
  - Checklist rule 9 reads `For a task with several separate parts, write a plan with the plan tool first.`
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** `howToWorkProse(docs)`: the same facts as the checklist (read before changing, edit_file with exact old_string, run the tests, fix code not tests, report only what output shows, no placeholders, write_file for new files, do the work yourself, no secrets, summarise at the end, no emojis) as 4–6 short paragraphs that leave judgement to the model (when to ask, how much to verify, keeping the change small). Keep the worked edit_file example in both.
- [ ] **Step 4: PASS; `npm run check`; `quail bench verify` passes.**
- [ ] **Step 5: Commit** `feat(code): hosted models get a prose prompt, and both prompts say how to debug`.

### Task 5: Salvage a `write_file` cut off at the token limit (after Task 1)

**Files:** Create `src/agent/salvage.ts`; Modify `src/llm/openai.ts`, `src/llm/backend.ts`, `src/agent/session.ts`, `src/agent/toolrunner.ts`; Test `test/salvage.test.ts`

**Interfaces:**
- Consumes: `write_file` `append` (Task 1).
- Produces: `ChatStats.cutOffArguments?: string` (the raw, unfinished argument text of the reply's last tool call, set
  only when the reply ended for length); `salvageWrite(raw: string): { path: string; content: string; lines: number } | undefined`
  (path complete, content cut back to its last complete line, JSON escapes decoded; undefined when path is unfinished
  or fewer than 20 lines arrived).

- [ ] **Step 1: Failing tests**
  - `salvageWrite` units: complete path and half content → content up to the last `\n`; escapes `\n \" \\ é` decoded; a cut inside an escape drops it; path unfinished → undefined; `content` before `path` in the object also works.
  - Session test with fake-openai: a reply streaming `write_file` arguments that stop mid-content with `finish_reason: "length"` → the file holds the salvaged lines, the tool result says `Your reply hit the <cap>-token limit. Lines 1–<n> of <path> were written. Continue from line <n+1> with write_file and append: true.`, and the notice names `watchdog.maxTokens`.
  - `salvaged write asks like a plain write` for a protected path (Review Focus 1), and a denied approval writes nothing.
  - A cut-off `edit_file` keeps today's message.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement**: openai.ts keeps the raw args of the last call when `finish === 'length'`; the session, instead of `cutOff`, runs a salvaged `write_file` through the normal call path (approval, history, checks) with the salvaged args and appends the continue line to its result. Ollama's backend is out of scope (it hands over parsed calls).
- [ ] **Step 4: PASS; `npm run check`.**
- [ ] **Step 5: Commit** `fix(agent): a long write_file cut off at the token limit keeps what was written`.

### Task 6: Caps that stop runaways, not long files

**Files:** Modify `src/agent/watchdog.ts`, `src/llm/openai.ts`, `src/llm/ollama.ts` (if it streams progress), `src/agent/session.ts`, `src/config/index.ts`; Test `test/watchdog-caps.test.ts`

**Interfaces:** Produces `decodeCap(limits, model, think?: ThinkLevel): number`: for a local model,
`limits.maxTokens + (LLAMA_THINK_BUDGET[think] ?? 0)` for low/medium, else `limits.maxTokens`; hosted stays 0.

- [ ] **Step 1: Failing tests**
  - `the loop detector sees tool-call arguments`: a fake stream whose write_file content repeats one 200-char block 6 times trips `loop` (today it passes `''` to `progress`).
  - `a long, varied tool call is not cut`: 40k characters of distinct lines with the default cap passes.
  - `decodeCap` adds 1,024 at low and 4,096 at medium, nothing at off/high, 0 for hosted.
  - `DEFAULTS.watchdog.maxTokens` is 32768; `replyRoom` still caps at a quarter of the window (a 32k window gets 8k).
- [ ] **Step 2: Run; expect FAIL.** **Step 3: Implement** (stream argument deltas into `watch.progress(text)`; the template comment for `maxTokens` says the loop detector is what stops runaways). **Step 4: PASS, `npm run check`.**
- [ ] **Step 5: Commit** `feat(agent): long files fit in one reply; repeating replies are still cut off`.

### Task 7: Stuck signals escalate, and refusals say what to read

**Files:** Modify `src/agent/repeats.ts`, `src/agent/toolcall.ts`, `src/agent/stuck.ts`, `src/agent/session.ts`, `src/agent/turnstate.ts`; Test `test/stuck-escalation.test.ts`

**Interfaces:** Produces `Refusal.escalate?: true` (a refusal that asks for the heavy model now) and
`RepeatedCalls.firstError(name: string): string | undefined` (the first line of the streak's output matching
`/error|Error|FAIL|✕|●|Traceback|assert/`, trimmed to 200 chars).

- [ ] **Step 1: Failing tests**
  - The same-output refusal's history text ends with `The output's first error is: <line>. Read the code it points at with read_file.` when one exists.
  - `a same-output stop escalates at once` with `escalateAfter: 3` and a configured fake heavy model: `escalated` event after the first stop, not the third strike.
  - `the exact-repeat stop and a StuckWatch firing also escalate`.
  - With `escalateAfter: 0` nothing escalates.
- [ ] **Step 2: Run; expect FAIL.** **Step 3: Implement** (session's `strike` sets `pendingEscalation` directly when the refusal has `escalate`). **Step 4: PASS, `npm run check`.**
- [ ] **Step 5: Commit** `feat(agent): a model stuck in a loop gets the heavy model at once`.

### Task 8: Consult the heavy model instead of handing the turn over

**Files:** Modify `src/agent/session.ts`, `src/config/index.ts`; Create `src/agent/consult.ts`; Test `test/consult.test.ts`

**Interfaces:**
- Consumes: `pendingEscalation` (Task 7).
- Produces: config `escalation: 'consult' | 'handover'` (default `'consult'`); `consultMessages(history: Message[], reason: string, budget: number, tokens): Message[]` builds the request: a fixed system line, then the task, the last steps fitted with `fitText`, the reason, and the ask (lines array):
  `You are advising a smaller model that is stuck on this task.`, `Say in one line what is going wrong.`, `Then give at most 5 concrete next steps, each naming a file, a command or a line to read.`

- [ ] **Step 1: Failing tests**
  - `consult adds the heavy model's advice and the turn stays on the small model`: fake heavy returns advice; the conversation gains a `kind: 'harness'` user message `[advice from <heavy>]\n<advice>`; `s.model` unchanged; a notice `Asked <heavy> for advice (<reason>).`
  - `consult refuses after a secret read like the handover does` (Review Focus 4).
  - `escalation = "handover"` keeps today's behaviour.
  - At most one consult per turn; a second escalation in the same turn hands over.
- [ ] **Step 2: Run; expect FAIL.** **Step 3: Implement** via the existing `mayEscalateTo` and egress checks; the consult request is a separate request (it does not touch this conversation's prefix). **Step 4: PASS, `npm run check`, `quail bench verify`.**
- [ ] **Step 5: Commit** `feat(agent): a stuck turn asks the heavy model for advice and carries on`.

### Task 9: Send the plan reminder only when it helps

**Files:** Modify `src/agent/session.ts`; Test `test/plan-reminder.test.ts`

- [ ] **Step 1: Failing tests**: with an open plan, the reminder rides on a message only when the plan tool has not been called for 4 model steps (steps 1–3 after a plan call carry none, step 4 does, and the count restarts at each plan call). Plan-mode and job notices are unchanged (they still ride every time).
- [ ] **Step 2–4:** implement with a step counter in the turn state; read the comment at `session.ts` ~1192 on repeating unchanged reminders and keep its cache rule. `npm run check`, `quail bench verify`.
- [ ] **Step 5: Commit** `perf(agent): the plan reminder rides every fourth step instead of every step`.

### Task 10: The project map leaves the system prompt (after Task 4)

**Files:** Modify `src/modes/index.ts`, `src/agent/session.ts` (or the conversation's `told` state); Test `test/project-map-context.test.ts`

**Interfaces:** Produces a `<project_files>` block (the `## Files` list and the repo map, as today) in the first
user message's context of a conversation, recorded in `told.projectFiles`, and a `Files changed this session:` line
(created and deleted, from `projectFiles` against the set the map was built from) sent when it changed.

- [ ] **Step 1: Failing tests**
  - Two code sessions in two different temp projects produce byte-identical system prompts.
  - The first message carries `<project_files>`; the second doesn't.
  - After compaction drops the first message, the next message carries it again (Review Focus 5).
  - Creating `src/new.js` makes the next message carry `Files changed this session:\n+ src/new.js`.
  - The system prompt says `The project's files and repo map come with the first message in <project_files>.`
- [ ] **Step 2–4:** follow the `told.git` pattern; `npm run check`; `quail bench verify` passes.
- [ ] **Step 5: Commit** `perf(code): the system prompt is the same in every project, so its cache carries over`.

### Task 11: Save llama-server's prompt cache across sessions

**Files:** Modify `src/models/llamastart.ts`, `src/agent/session.ts`, `src/config/index.ts`; Create `src/llm/slotcache.ts`; Test `test/slotcache.test.ts`

**Interfaces:** Produces config `[local] slotCache = true`; `slotFile(prefixBytes: string, model: string): string`
(sha256 hex of model + prefix, `.bin`); the server is started with `--slot-save-path <cacheDir>/slots` (dir from
`src/paths.ts`).

- [ ] **Step 0: Verify on this Mac** that llama-server in quail's router mode accepts `POST /slots/0?action=save|restore` (with the model named as the router requires). If it does not, stop and report; do not build on a guess.
- [ ] **Step 1: Failing tests** with the fake server recording requests: before a session's first request on a local llama-server model, a restore is sent when the file exists; after the first successful reply a save is sent once; a failed restore is ignored with no notice; hosted models and `slotCache = false` send neither; the cache dir is created private (0700).
- [ ] **Step 2–4:** implement; `npm run check`.
- [ ] **Step 5: Commit** `perf(local): a new session loads its prompt prefix from disk instead of re-reading it`.

### Task 12: Measure and decide (lead)

- [ ] Baseline (Task 0) on main before Wave 1 lands.
- [ ] After Wave 1 and after Wave 2: `quail eval --suite v07-real --runs 3 --models local/qwen4-35b-a3b-ud-iq4_xs --record <dir>`; `quail eval compare` against the baseline.
- [ ] Nudge arms (one run each, same suite): `checks.finishGate`, `checks.continueOnAnnounce`, `checks.tryIt`, `checks.stuckNudge` on vs off; turn on by default those with a positive paired change.
- [ ] `quail bench run` with `[local] args` `--ctx-checkpoints 32` against the default; record in docs/performance.md, change the preset only if it is faster with no loss.
- [ ] Cold-start prefill with `slotCache` on and off (`quail bench`); record in docs/performance.md.
- [ ] CHANGELOG and README lines for every user-visible change; ask the user before changing `models.heavy` in their config.
