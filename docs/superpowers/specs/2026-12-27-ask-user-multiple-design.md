# Ticking several options in a question

Approved by the author on 2026-12-27 ("Tick several options"), from the design shown in the conversation. It extends
docs/superpowers/specs/2026-12-20-ask-user-design.md, whose rules hold unless this page changes them.

## Intent

Some choices are not either/or ("which of these features should the app have?"). Today `ask_user` takes one pick, so
the model has to ask again or guess. The model can now say that several options may apply, and the author ticks as
many as they like. A question without that flag works exactly as before.

## Goals

- `ask_user` takes `multiple: true`. The author ticks one or more options and sends them together.
- The author's own words ("Something else") go with the ticks instead of replacing them.
- The terminal, the web page and the desktop app all do it, and the transcript names every choice, in a reopened
  conversation too.

## Non-goals

- Several questions in one call: nested arguments, which local models often get wrong.
- A least or most number of ticks, options ticked beforehand, "select all".

## What the author sees

```
 Which features should the app have?
 ❯ 1. [x] Search
   2. [ ] Dark mode
   3. [x] Export to CSV
   4. [ ] Something else (type your answer)
 ↑↓ to move · space or 1–4 to tick · enter to send · esc to skip
```

- Space ticks or unticks the selected row, a digit the row it numbers. Enter sends the ticks, and does nothing until
  something is ticked: until then the line of keys leaves out "enter to send". Esc skips.
- Ticking "Something else" opens the text box. Enter there keeps the words and goes back to the list, where the row is
  ticked and shows them; Esc goes back without a change. Unticking the row keeps the words, so ticking it again opens
  the box with them in it.
- On the web page and in the app the card has a checkbox for each option and for "Something else", which shows a text
  box under it, then Send and Skip. Send is off until an option is ticked or words are typed. No key on the page
  answers it, as for any question.
- Afterwards the row reads `Ask  Which features should the app have?  → Search; Export to CSV; bigger fonts`.

## Approaches

1. **One flag on the same tool, and one new answer (chosen).** The model learns one boolean. The question
   keeps riding the approval route.
2. **A second tool (`ask_user_many`).** Another schema in every mode's prefix, and two tools a small model has to
   choose between.
3. **A list of questions, each with its options and flag.** Covers more, but the schema nests, and every surface needs
   a form with several steps.

## Design (the lead's calls)

**The answer.** `ApprovalAnswer` gains `{ picks: { options: number[], words?: string } }`, the options counted from 1.
It keeps the rule that an answer has exactly one key. Words without a tick are sent as `{ feedback: words }`, as today,
so each answer has one form.

**What the model reads.** For ticks, in the question's order whatever order they were ticked in:

```
The user chose these options:
- Search
- Export to CSV
They also answered in their own words: bigger fonts
```

The last line only with words. Words alone, a skip and a headless run read as they do now.

**The protocol** goes to 1.31, additive: a question may carry `multiple: true`; its `choices` are then exactly `picks`,
`feedback` and `no` (and never `pick`); the answer union gains `picks`. The broker fails closed: `picks` settles a
decision only when that decision offered it and `options` is a list of one or more different whole numbers, each from 1
to the option count. Anything else (an empty list, a repeat, a number past the list, a string of digits, another key
beside `options` and `words`) is refused and leaves the decision waiting. A `pick` for a multiple question and `picks`
for a single one are answers that were not offered.

**The schema.** `multiple` is a boolean told as required and placed before `options`, so the model settles whether
several can apply before it writes them. A call without it, or with null, is read as false; `"true"` is read as the
registry reads any loose boolean. As an optional flag after the options, Ornith-1.5-35B left it out of 5 of the 8
questions that needed it and offered bundles ("CSV and JSON only") as single options; this way it got the flag right in
29 of 31 questions of both kinds, with the system prompt unchanged.

## Checks before it is done

- `npm run check` green; the parity inventory regenerated.
- A live run on Ornith-1.5-35B-A3B: the model sets `multiple` when several options can apply and leaves it out when
  only one can. If it does not, `ASK_USER_GUIDE` gets a clause; until then the system prompt does not change.
