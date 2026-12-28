# Ticking several options in a question: implementation plan

> **For agentic workers:** this plan is executed the way CLAUDE.md says ("Engineering workflow"): the lead dispatches
> one implementer subagent per task in an isolated worktree, a reviewer reads each diff, and the lead lands it on
> `main`. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the model can call `ask_user` with `multiple: true`, and the author ticks one or more options, adds their own
words if they like, and sends them together, in the terminal, the web page and the desktop app.

**Architecture:** `Question` carries `multiple?: true` and `ApprovalAnswer` gains `{ picks: … }`. Both ride the existing
approval route. Task 1 makes the shared logic, the tool, the protocol and the broker; tasks 2 and 3 draw it.

**Tech stack:** TypeScript, zod, Ink (terminal), React with Astryx (web and desktop), vitest.

**Spec:** `docs/superpowers/specs/2026-12-27-ask-user-multiple-design.md`. Read it first; this plan adds names and order.

## Global constraints

- CLAUDE.md applies in full: failing test first, comments say why, user-facing text in plain sentence case, no new
  dependencies, security-sensitive code fails closed.
- Implementers leave CHANGELOG.md, README.md, PLAN.md and docs/guide to the lead.
- A question without `multiple` keeps every behaviour, frame and string it has today. Existing tests change only where
  they pin the protocol minor, the tool's schema or an error text that lists the answers.
- The system prompt (`ASK_USER_GUIDE`) does not change.
- The Mac is shared with other sessions: run only the test files you touch while working, with `--maxWorkers=4`.

## Review focus

1. A key typed ahead of the box, or a held Space, ticks something the author never saw, or flips it back: neither may
   happen (task 2).
2. The Enter that keeps the author's words, held or doubled, goes on to send the answer: it must not (task 2).
3. Six long options in a short terminal: the ticks, the selected row and the keys stay visible (task 2).
4. Own words that hold line breaks or lines starting with `- `: a reopened conversation shows the same answer as the
   live one, and no line of the words is read as an option (task 1).
5. A question answered on another device: the card shows every ticked option and the words, not "Answered" (task 3).

---

### Task 1: the shared logic, the tool, the protocol and the broker

**Files:** `src/interaction/question.ts`, `src/tools/ask.ts`, `src/agent/events.ts`, `src/interaction/approvals.ts`,
`src/interaction/blocks.ts`, `src/interaction/reduce.ts`, `src/engine/broker.ts`, `src/engine/host.ts`,
`src/engine/protocol/{events,intents,version}.ts`. Tests: a new `test/ask-user-multiple.test.ts`, and additions to
`test/interaction-question.test.ts`, `test/interaction-reduce.test.ts`, `test/desktop-broker.test.ts`,
`test/hub-question.test.ts`, `test/desktop-replay.test.ts`.

**Produces:**

```ts
// src/interaction/question.ts
export interface Question { text: string; options: string[]; /** Several options may be ticked. */ multiple?: true }
/** Ticked options, counted from 1, and the user's own words beside them. */
export interface Picks { options: number[]; words?: string }
/** The options `picks` ticks, in the question's order; undefined unless it is 1 or more different valid numbers. */
export function pickedOptions(q: Question, options: unknown): string[] | undefined
// src/agent/events.ts: ApprovalAnswer gains
  | { picks: Picks }
// src/interaction/approvals.ts: ChoiceAnswer gains 'picks'; acceptedAnswers(multiple question) is ['picks', 'feedback', 'no']
// src/interaction/blocks.ts: an approval block with answer 'picks' has `picks: number[]`, and `note` when words came with it
```

- [ ] Tests first for `readQuestion` (`multiple: true` gives `multiple: true`; false, absent or anything else leaves the
  key out) and, through the registry's argument reading, `"true"` and null.
- [ ] Tests first for `questionResult` and `answerSummary`: options come out in the question's order; the exact text in
  the spec, with and without words; the summary joins with `; ` (every option whole, the words shortened as
  `shownAnswer` does); `answerSummary(output) === summary` for words with line breaks and `- ` lines; `picks` for a
  single question and `pick` for a multiple one read as `NO_ANSWER`; empty, repeated, out-of-range and non-integer
  numbers read as `NO_ANSWER`.
- [ ] Implement them. The tool's description gains, after "your recommendation first.": `Set multiple to true when they
  may choose more than one (which features to add).` The schema gains `multiple: z.boolean().optional()` described as
  `true when the user may choose more than one option`.
- [ ] Tests first for the broker: each refusal the spec names leaves the decision pending, a valid `picks` settles it
  with a copy, `pick` on a multiple question and `picks` on a single one are not offered. Implement.
- [ ] Tests first for the protocol and the hub: minor 31; the frame carries `multiple: true` only for such a question and
  `choices` `['picks', 'feedback', 'no']`; an answer round-trips to `approval.answered`; `settledAs` gives the block
  `answer: 'picks'`, `picks` and `note`. Implement.
- [ ] Test that an `ask_user` run through the tool runner with an approver that ticks 3 and 1 gives the model options 1
  and 3 in order, and that the reopened conversation's row has the same summary.
- [ ] Regenerate the parity inventory if it changes (`npm run parity`). Typecheck, Biome, touched tests. Commit
  `feat(tools): ask_user can let you tick several options`.

### Task 2: the terminal

**Files:** `src/ui/questionbox.ts`, `src/ui/question.tsx`. Tests: `test/ui-questionbox.test.ts`,
`test/ui-question.test.ts` (or a new `test/ui-question-multiple.test.ts`).

**Consumes:** `Question.multiple`, `{ picks: Picks }`.

- [ ] Tests first for the pure part: the rows' `[x] `/`[ ] ` marks; `questionAction` gives `{ toggle: row }` for Space and
  a digit, `{ send: true }` for Enter (nothing when nothing is ticked), `{ skip: true }` for Esc; the two lines of keys
  in the spec; `questionLayout` and `isRowCut` count the four extra columns; the words shown on the last row on one
  line; six options of 200 characters fit in the rows they get today.
- [ ] Tests first for the box, each of the spec's behaviours: ticks sent in the question's order; words alone go as
  `{ feedback }`, words with ticks as `picks.words`; Esc in the text box changes nothing; unticking and ticking again
  reopens it with the words; a digit for a cut row selects it first, as today.
- [ ] Tests first for review focus 1 to 3.
- [ ] Implement. A new request starts with nothing ticked. Typecheck, Biome, touched tests. Commit
  `feat(ui): the terminal's question box ticks several options`.

### Task 3: the web page and the desktop app

**Files:** `web/src/approval.ts`, `web/src/views/ApprovalCard.tsx`, `web/src/views/AnsweredCard.tsx` if needed,
`web/src/app.css`. Tests: `test/web-question.test.ts`, `test/web-question-card.test.ts`.

**Consumes:** `Question.multiple`, `{ picks: Picks }`, `pickedOptions`, the block's `picks` and `note`.

- [ ] Tests first: a multiple question draws a labelled group of checkboxes (Astryx `CheckboxInput`) in the model's
  order, "Something else" last, then Send (primary, off until a tick or typed words) and Skip; the answers sent; a
  double click on Send sends once; no window key answers it; a single question's card is unchanged.
- [ ] Tests first for the answered card: `✓ Chose: Search; Export to CSV` with the words under it; `Answered` without a
  mark when the numbers name no option.
- [ ] Implement, with the text box under its checkbox and long options wrapping as `.question-option` does. `app.css`
  has someone's uncommitted edits in the main checkout: add rules beside the question's, reformat nothing.
- [ ] Typecheck (`tsc -p web`), Biome, touched tests. Commit `feat(web): a question's card ticks several options`.

### Task 4: the lead

- [ ] Review each diff, bring the commits together, CHANGELOG, README or docs/guide, PLAN.md.
- [ ] Try it: the terminal and the web card with a fake server, then the live model (the spec's checks).
- [ ] Full check, then land on `main`.
