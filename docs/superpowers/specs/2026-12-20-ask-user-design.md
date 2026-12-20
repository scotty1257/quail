# Asking the user a multiple-choice question

Approved by the author on 2026-12-20 ("Yes, build it"), with one decision of theirs: a question always waits for
them, in auto mode too.

## Intent

While quail works, some choices are the author's to make: which backend an app should use, which font a page should
have. Today the model can only stop and wait through the approval box, whose answers are fixed (yes, always, no, tell
quail what to do instead), so it either guesses or asks in prose and ends the turn. This adds a way for the model to
put one question with a short list of options, wait for the pick, and carry on with it.

## Goals

- The model can ask one question with 2 to 4 options, its recommendation first, and gets the chosen option back as
  the tool's result.
- The author can always type their own answer ("Something else"), or skip the question.
- The question shows in the terminal, the web page and the desktop app, and the transcript keeps the question with
  the answer.
- A question waits for the author however long they take, in auto mode too.

## Non-goals

- Picking several options at once. One pick per question.
- Previews (a font drawn in that font, a colour swatch). Options are one line of text each.
- Several questions in one call. The model asks again if it has another.
- The retired SwiftUI app.

## Anti-goals

- A local model that asks about everything. The prompt limits it to preferences it cannot work out from the project,
  and the eval pass rate must not drop.
- A question that a click meant for something else can answer: turning on auto mode, the desktop app's Allow Once
  menu item and Cmd/Ctrl+Enter must never answer a question.

## What the author sees

```
 Which backend should the app use?
 ❯ 1. SQLite: one file, no server to run
   2. Postgres: needs a server, better for many users
   3. Flat JSON files: simplest, slow past a few thousand rows
   4. Something else (type your answer)
 ↑↓ or 1–4 to pick · enter · esc to skip
```

- Arrow keys and Enter, or a digit, pick an option. The last line is always "Something else (type your answer)",
  which opens a text box; Esc there goes back to the list.
- Esc on the list skips the question. The model is told nobody picked and to use its best judgement.
- The web page and the desktop app show the same thing as a card with one button per option, a "Something else"
  button that opens a text box, and "Skip". The desktop app counts a waiting question as it counts a waiting
  approval (badge, notification), worded "A question is waiting in <project>."
- Afterwards the transcript shows the question and the answer on the tool's row: `Ask  Which backend should the app
  use?  → SQLite: one file, no server to run`.

## Approaches

1. **A question rides the approval route (chosen).** The engine already has one way to stop a turn and wait for the
   author: an approval request, answered through the terminal's box or the hub's decision broker, replayed to a
   client that attaches late, counted by the desktop app, settled 'no' on Stop. A question becomes an approval
   request that carries the question and its options, with one new answer, "pick option N". Every surface already
   handles the waiting, the replay and the interrupt; each only needs to draw options instead of yes/no.
2. **A separate question route** (its own event, intent, broker and block kind). Cleaner names, but it copies the
   waiting, replay, attention and interrupt handling, and each copy is a place for the surfaces to drift apart.
3. **No tool: the model asks in prose with a numbered list, and quail turns the list into buttons.** No new tool for
   the local model to learn, but it ends the turn (the pick becomes a new user message), and guessing which numbered
   lists are questions would misfire on ordinary answers.

## Design (the lead's calls)

**The tool.** `ask_user`, risk `safe`, shown in plan mode, with a flat schema:

- `question`: string, the question in one sentence.
- `options`: array of strings, one line each ("SQLite: one file, no server to run"), recommended option first. The
  description says 2 to 4; 2 to 6 are accepted. Fewer than 2 or more than 6 is an error result that says what to send.

Forgiving input, because local models format loosely: options are trimmed; a leading list marker ("1. ", "- ", "a) ")
is removed; empty and repeated options are dropped; a final option that only says "Other" or "Something else" is
dropped, since the box always adds that line; an `options` value that arrives as one string is split on newlines.
Control characters are stripped from the question and options (they can come from something the model read) and
each is capped (question 300 characters, option 200).

**Where it is offered.** Code (core tier, declared directly), work and chat. Not `ask` mode, which has nobody waiting
between steps. Not subagents: `ask_user` is never in a subagent's allowed tools, whatever its definition lists; a
subagent reports to the main conversation, which can ask.

**The prompt.** One fixed line in each of the three modes' system prompts (part of the cached prefix, changed once):
ask only when the choice is the user's preference and the project does not answer it; otherwise decide and say what
was decided; one question at a time.

**The route.** `ApprovalRequest` gains `question?: { text: string; options: string[] }`, and `ApprovalAnswer` gains
`{ pick: number }` (1-based). The tool runner handles `ask_user` before permissions and hooks, as it handles
`exit_plan`: it calls the turn's `approve` with the question and maps the answer to the result the model reads.

| Answer | Result the model reads |
|---|---|
| `{ pick: n }`, n names an option | `The user chose: <option n>` |
| `{ feedback: text }`, text not empty | `The user answered in their own words: <text>` |
| anything else ('no', 'yes', 'always', an out-of-range pick, empty feedback) | `No answer was given. Choose the option you think is best, and say which one you chose.` |

The third row covers Esc, headless runs and the eval harness alike, whose `approve` answers yes or no to everything;
none of them needs to know about questions. A skipped question does not end the turn (an approval's 'no' does). If
the turn was interrupted while the question waited, the call is refused as interrupted and the turn stops, as for any
approval.

Auto mode never answers a question: the runner asks before any auto-approve logic, and the terminal's shift+tab,
which allows a waiting approval when auto goes on, leaves a waiting question alone.

**The protocol** goes to 1.13, additive: `approval.requested` gains an optional `question` (text, options) and its
`choices` may hold `pick`; the answer union gains `{ "pick": n }`. For a question the engine offers exactly `pick`,
`feedback` and `no`. The decision broker fails closed as it does today: a `pick` is accepted only for a decision that
offered it and only when n is an integer from 1 to that decision's option count; anything else leaves the decision
pending. The transcript block for an approval carries the question, so an answered card can show which option won.

**The terminal** draws a question box (its own component, with the picking logic in a pure module a test can call)
where it draws the approval box today. Keys typed ahead of the box must not answer it, as for approvals.

**The web page and the desktop app** draw a question card where they draw the approval card. The window-wide keys
(Cmd/Ctrl+Enter allows, Escape declines) do not apply to a question; the desktop menu's Allow Once is disabled while
the waiting decision is a question, and Decline skips it.

## Constraints

- The cache prefix changes once (a new tool schema and prompt line), then stays byte-identical; `quail bench verify`
  must still pass.
- `src/engine/hub.ts`-side code fails closed (CLAUDE.md): an unreadable pick is a refusal, never a default.
- Tests use the fake servers and temp directories; nothing touches the author's machine.

## Left to the builders

- Component and helper names, the card's exact layout within the existing approval card's style, and where the pure
  picking logic lives.
- Whether the web question card is a branch inside the approval card or its own component.

## Checks before it is done

- `npm run check` green on `main`; the parity inventory regenerated.
- A live run on Ornith-1.5-35B-A3B: the model calls `ask_user` when asked to let the author choose, and the answer
  reaches it; `quail bench verify` passes.
