---
name: quail-loop
description: Use when asked to run the quail loop, hunt for bugs in quail, work through open quail-loop issues, dream up and build new quail features, or keep improving the app unattended. Covers finding work, filing GitHub issues, implementing through subagents, landing on main, pushing and watching CI.
---

# quail-loop

An autonomous improvement loop for this repo. The main session is the **lead** (see CLAUDE.md, "Engineering
workflow"): it finds work, files it as GitHub issues, dispatches implementers and reviewers, lands their commits on
`main`, pushes, watches CI and closes the issue. Then it goes round again.

Everything in CLAUDE.md still holds: definition of done, small-model design constraint, commit style, no pull
requests. PLAN.md §1 decides what counts as an improvement.

## One iteration

1. **Sync and check health.** `git pull --ff-only`, `npm run check`, and `gh run list --branch main --limit 3`.
   A red main or a red CI run is the first item, ahead of everything else.
2. **Pick work**, in this order:
   1. A red CI run on main, or a failing local check.
   2. An open `quail-loop` issue with no `needs-owner` label: `gh issue list --label quail-loop --state open`.
      A tracking issue (one that lists waves or sub-issues) supplies its next unblocked item.
   3. A new bug from a **hunt** (below).
   4. A new feature from **ideation** (below).
3. **File it before working on it** (template below). Add `in-progress` when you start.
4. **Split into items** small enough for one implementer. Items touching disjoint files go out in a parallel wave.
5. **Dispatch an implementer** per item, with `isolation: "worktree"`. Its brief is the issue body plus the
   implementer duties from CLAUDE.md: `git merge --ff-only main`, link `node_modules`, write the failing test first,
   `npm run check`, commit on its branch, report the branch, commit, tests and a proposed CHANGELOG line.
6. **Dispatch a reviewer** on the implementer's diff against the issue and CLAUDE.md. Send findings back to the
   implementer; don't land a diff the reviewer flagged until it is fixed.
7. **Land**: cherry-pick onto `main`, add the CHANGELOG line (and README for new features or config keys) in its own
   commit or the same one, run `npm run check` on main. The commit body ends with `Closes #N` (or `Refs #N` for a
   part of a larger issue).
8. **Check it live** when the change is user-visible and a live check is possible: drive quail with `ornith-1.5:9b`
   (or the Mac app for `desktop` work) and confirm the behaviour in the issue's "Fixed when".
9. **Push and watch CI**: `git push origin main`, then `gh run watch` on the new run. If it fails, fix it now; this
   is the next iteration's item 1. A failure that doesn't reproduce locally gets its own `bug` issue titled
   `CI flake: …` with the run id, commit and how to reproduce it.
10. **Close the issue** with a comment: `Landed in <sha> (<what the review changed, if anything>). Checked live: <what
    you saw>.` Remove `in-progress`.

Then start the next iteration. Stop only when the stop conditions below hold.

## Hunting bugs

Look where small models and real use break things. Good sources:

- **Read code against its comments and PLAN.md.** Security-sensitive files first (`src/tools/shell.ts`,
  `src/settings.ts`, `src/tools/fs.ts`, `src/tools/edit.ts`, `src/server.ts`): find an input that should ask the
  human and doesn't, or asks when it shouldn't.
- **Drive quail live** with `ornith-1.5:9b` on a scratch project in the scratchpad: odd tool-call formats, long
  outputs, interrupts, `/rewind`, `/resume`, auto mode, wide terminals.
- **Edge cases** of parsing and protocol code: malformed tool calls, broken JSON arguments, 429s, HTML error pages,
  schema variants from MCP servers.
- **The cache prefix**: anything that could make the system prompt or tool schemas differ between turns
  (`quail bench verify`).

A bug is real only once you have a repro (a failing test, or exact steps you ran). Write "not yet run" in the issue
if you only read the code.

## Imagining features

A feature earns an issue when it makes quail better **for a 2–9B model and the human approving it**: fewer wrong
tool choices, less retyping, faster turns on local hardware, clearer approvals. Check PLAN.md's roadmap and open
issues first so you don't duplicate. A feature too large for one iteration gets a tracking issue listing its parts
in dependency order, each part its own issue.

## Issue template

Title: what the user sees, in plain words (`/rewind overwrites a file you saved while the turn was running`).
Labels: `quail-loop` plus `bug` or `enhancement`, plus an area label if one exists (`desktop`).

```markdown
## What happens
<the behaviour, the exact command or input, which model if it matters, file:line of the cause if known>

## Fixed when
<the observable condition, ideally as the test that will prove it; the neighbouring cases that must keep working>
```

For a feature, use `## Why` and `## Done when`.

## When the owner must decide

Some calls aren't yours: security trade-offs, new dependencies, product direction, anything PLAN.md leaves open, or
anything needing accounts, money or hardware. File the issue with `needs-owner`, a title phrased as the question,
and numbered options with their costs and the one you'd pick. Then move on to other work; never implement a guess.

## Stop conditions

Stop and report to the user when any of these holds:

- Main is red and two fix attempts failed.
- The only remaining work is `needs-owner`.
- The user's budget for the run (iterations or time) is used up.

Each report lists the issues opened, landed (with commit) and left for the owner.

## Common mistakes

| Mistake | Instead |
|---|---|
| Fixing before filing | File the issue first; the commit closes it. |
| Landing without the reviewer | Every diff gets a review before it reaches main. |
| Pushing and walking away | Watch the CI run to the end; a red main blocks all other work. |
| Writing CHANGELOG/README in the worktree | The lead owns them; implementers only propose a line. |
| A feature that helps a frontier model but adds tools or schema depth | Reject it: PLAN.md §1. |
| Running `npm run check` with a quail session open elsewhere | Close it first; test/global-setup.ts fails the run. |
| Guessing on a `needs-owner` question | Leave it labelled; work on something else. |
