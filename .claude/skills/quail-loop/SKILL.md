---
name: quail-loop
description: Use when asked to run the quail loop, hunt for bugs in quail, work through open quail-loop issues, dream up and build new quail features, find or close parity gaps between the terminal, quail web and the desktop app, or keep improving the app unattended. Covers finding work, filing GitHub issues, implementing through subagents on all three surfaces (terminal first, then the web app and the Electron desktop app), landing on main, pushing and watching CI.
---

# quail-loop

An autonomous improvement loop for this repo. The main session is the **lead** (see CLAUDE.md, "Engineering
workflow"): it finds work, files it as GitHub issues, dispatches implementers and reviewers, lands their commits on
`main`, pushes, watches CI and closes the issue. Then it goes round again.

Everything in CLAUDE.md still holds: definition of done, the local-model design constraint, commit style, no pull
requests. PLAN.md §1 decides what counts as an improvement.

## Three surfaces, one order

quail is one engine with three front ends, and the owner uses all three. A change he can see in one and not the
others is a half-finished change: he finds the gap later, on the surface he happened to open. So every issue is
worked through all three, in this order, and closes only when the last one has it.

1. **The terminal** (`src/ui`, Ink) is the reference. The behaviour is decided and proven here first, with its test.
   Put everything that isn't drawing in the shared layers (the engine, `src/interaction`, `src/desktop`), because
   that is what makes the next two steps small: a command, block or answer that lives in `src/interaction` already
   reaches the other clients through the hub.
2. **The web app** (`web/`, served by `quail web`). Its engine is the cloud one: Linux, a remote model, and a client
   that is not the operator, so it can't change machine settings (`OPERATOR_ONLY` in `src/desktop/data.ts`).
3. **The desktop app** (`electron/`). Its windows show the same `web/` client, so step 2 usually brings the page
   along. What is left is the app's own: menus, shortcuts, notifications, the Dock, the bridge
   (`web/src/desktop.ts`, `electron/preload.ts`), and its promise in docs/desktop/app.md that it has everything the
   terminal has on this Mac. A Mac-only feature the browser leaves out (the local model, screen control, the
   sandbox, `/say`) still has to work here.

docs/web-seam.md has the layers and how each front end attaches. The SwiftUI app in `macos/` is being retired: it
gets no new features, only what a recipe in docs/architecture.md still requires (a new protocol frame's shape).

**"Has it" means the owner can do it there and a test says so.** For each surface, one of these is true before the
issue closes:

- It works there, with a test: `test/web-*.test.ts` for the client and the web server, `test/desktop-*.test.ts` for
  the hub, protocol and Electron shell, `test/web-desktop.test.ts` for the bridge.
- It can't exist there, and the place that records such things says why and what to do instead:
  `docs/web/browser-contract.md` plus a `notInBrowser(...)` reason in `test/parity/inventory.ts` for the browser,
  docs/desktop/app.md for the app, `terminal-only` in the inventory for the other two.
  "Later" and "too much work this iteration" are not reasons. If you can't tell whether a surface should have it,
  that is a `needs-owner` question.

**The parity inventory is a floor, not proof.** `npm run parity` regenerates `docs/parity/` after a new command,
flag, setting, tool or event, and `npm test` fails when it is stale. But `webMapping` in
`test/parity/inventory.ts` marks a new slash command or setting `native` by default ("the composer runs it", "the
Settings page shows it"). Check that the default is true for this change: run it in the page. A command whose
output the terminal draws specially, or that opens something, needs its own page work and its own `WEB` entry.

**Bugs follow the same order.** A fix in a shared layer fixes all three; say so in the issue and check one of the
other surfaces live. A bug in how one surface draws or handles something gets the question "does the same mistake
exist in the other two?" answered in the issue, with a fix for each yes.

## One iteration

1. **Sync and check health.** `git pull --ff-only`, `npm run check`, and `gh run list --branch main --limit 5`.
   A red main or a red CI run is the first item, ahead of everything else.
2. **Pick work**, in this order:
   1. A red CI run on main, or a failing local check.
   2. An open `quail-loop` issue left part-way through its surfaces (its last comment says which remain).
   3. An open `quail-loop` issue with no `needs-owner` label: `gh issue list --label quail-loop --state open`.
      A tracking issue (one that lists waves or sub-issues) supplies its next unblocked item.
   4. A new bug from a **hunt** (below).
   5. A new feature from **ideation** (below).
3. **File it before working on it** (template below), with its Surfaces section filled in. Add `in-progress` when
   you start.
4. **Split into items** small enough for one implementer, one group per surface:
   - the terminal item or items first, carrying the shared-layer work;
   - then the web item and the desktop item. They go out together when their files are disjoint (`web/` and
     `src/web/` against `electron/`), one after the other when both touch the bridge or the same view.
   A surface with nothing to build still gets its line in the issue: "desktop: the page change covers it, checked
   live" or the recorded reason.
5. **Dispatch an implementer** per item, with `isolation: "worktree"`. Its brief is the issue body, which surface
   the item is for, and the implementer duties from CLAUDE.md: `git merge --ff-only main`, link `node_modules`,
   write the failing test first, `npm run check`, commit on its branch, report the branch, commit, tests and a
   proposed CHANGELOG line. A web or desktop implementer is told to copy the terminal's landed behaviour, not to
   redesign it, and to report anything it could not match.
6. **Dispatch a reviewer** on each diff against the issue and CLAUDE.md. For a web or desktop diff the reviewer also
   compares it with the terminal's behaviour and names any difference. Send findings back to the implementer; don't
   land a diff the reviewer flagged until it is fixed.
7. **Land**: cherry-pick onto `main`, run `npm run parity` if the inventory changed, add the CHANGELOG line (and
   README, docs/web/browser-contract.md or docs/desktop/app.md where the change shows) and run `npm run check` on
   main. The terminal lands first with `Refs #N`; the commit that completes the last surface says `Closes #N`.
8. **Check it live on each surface** the change shows on, against the issue's "Fixed when":
   - Terminal: drive quail on the local model CLAUDE.md names for live checks.
   - Desktop: `npm run desktop` runs the app from the checkout with no sign-in, which is also the quickest way to
     see a page change. After a change to packaging or the engine process, `npm run desktop:app` then
     `node scripts/desktop-smoke.mjs`.
   - Web: `quail web --origin http://localhost:4318` for anything that depends on the socket, sign-in or not being
     the operator.
   Checks that need a passkey, a macOS permission prompt or the deployed site are the owner's: list them in the
   closing comment instead of claiming them.
9. **Push and watch CI**: `git push origin main`, then `gh run watch` on every run the push started (CI, and a
   deploy run if the repo has one). If one fails, fix it now; this is the next iteration's item 1. A failure that
   doesn't reproduce locally gets its own `bug` issue titled `CI flake: …` with the run id, commit and how to
   reproduce it.
10. **Close the issue** with a comment, one line per surface:
    `Terminal: <sha>, checked live: <what you saw>. Web: <sha or the contract row>. Desktop: <sha, or "same page",
    or the reason>. Left for the owner to check: <…>.` Remove `in-progress`.

Then start the next iteration. Don't start a new issue while this one has a surface outstanding: an issue is one
iteration's work across all three. If the run's budget ends in between, comment which surfaces remain and remove
`in-progress`; that issue is pick 2 next time.

## Hunting bugs

Look where small models and real use break things. Good sources:

- **Read code against its comments and PLAN.md.** Security-sensitive files first (the list is in CLAUDE.md,
  "Writing code here"; it includes `src/web/**` and the hub): find an input that should ask the human and doesn't,
  or asks when it shouldn't, or a request the web server answers before checking who sent it.
- **Drive quail live** on a scratch project in the scratchpad: odd tool-call formats, long outputs, interrupts,
  `/rewind`, `/resume`, auto mode, wide terminals.
- **Do the same thing on all three surfaces** and compare: every slash command, each approval answer, a long
  transcript, a resumed conversation, an interrupted turn. Something the terminal does that the page or the app
  doesn't, with no row in the browser contract or docs/desktop/app.md, is a bug. So is a row whose "Instead" no
  longer works.
- **Edge cases** of parsing and protocol code: malformed tool calls, broken JSON arguments, 429s, HTML error pages,
  schema variants from MCP servers, oversized or invalid frames.
- **The cache prefix**: anything that could make the system prompt or tool schemas differ between turns
  (`quail bench verify`).

A bug is real only once you have a repro (a failing test, or exact steps you ran). Write "not yet run" in the issue
if you only read the code.

## Imagining features

A feature earns an issue when it makes quail better **for the local model and the human approving it**: fewer
wrong tool choices, less retyping, faster turns on local hardware, clearer approvals. Check PLAN.md's roadmap and
open issues first so you don't duplicate. Imagine it in the terminal first, then say in the issue what it looks like
in the page and in the app; a feature you can only picture on one surface needs that said, with the reason. A
feature too large for one iteration gets a tracking issue listing its parts in dependency order, each part its own
issue that covers all three surfaces for that part.

## Issue template

Title: what the user sees, in plain words (`/rewind overwrites a file you saved while the turn was running`).
Labels: `quail-loop` plus `bug` or `enhancement`, plus an area label if one exists (`desktop`).

```markdown
## What happens
<the behaviour, the exact command or input, which model if it matters, file:line of the cause if known>

## Fixed when
<the observable condition, ideally as the test that will prove it; the neighbouring cases that must keep working>

## Surfaces
- Terminal: <what changes, and the test>
- Web: <what changes in the page, and the test; or "shared fix, check live"; or the contract row and reason>
- Desktop: <"same page" plus anything the app adds (menu, shortcut, notification); or the reason>
```

For a feature, use `## Why` and `## Done when`, and keep `## Surfaces`.

## When the owner must decide

Some calls aren't yours: security trade-offs, new dependencies, product direction, whether a surface should leave a
feature out, anything PLAN.md leaves open, or anything needing accounts, money or hardware. File the issue with
`needs-owner`, a title phrased as the question, and numbered options with their costs and the one you'd pick. Then
move on to other work; never implement a guess.

## Stop conditions

Stop and report to the user when any of these holds:

- Main is red and two fix attempts failed.
- The only remaining work is `needs-owner`.
- The user's budget for the run (iterations or time) is used up.

Each report lists the issues opened, landed (with commit, and per surface) and left for the owner, and any issue
stopped part-way with the surfaces it still owes.

## Common mistakes

| Mistake | Instead |
|---|---|
| Fixing before filing | File the issue first; the commit closes it. |
| Closing the issue when the terminal has it | It closes when the web app and the desktop app have it too, or the contract says why not. |
| Building the page first because it is quicker to see | Terminal first: it settles the behaviour the other two copy. |
| Trusting a green parity test as parity | The inventory defaults new commands and settings to `native`; run it in the page. |
| "Desktop is the web client, so it's done" | Check it in `npm run desktop`, and ask what the app adds: a menu item, a shortcut, a notification, an operator-only setting. |
| Writing the behaviour twice, in `src/ui` and in `web/` | Put it in `src/interaction` or `src/desktop` once; each surface only draws it. |
| Landing without the reviewer | Every diff gets a review before it reaches main. |
| Pushing and walking away | Watch every run to the end; a red main blocks all other work. |
| Writing CHANGELOG/README in the worktree | The lead owns them; implementers only propose a line. |
| A feature that helps a frontier model but adds tools or schema depth | Reject it: PLAN.md §1. |
| Running `npm run check` with a quail session open elsewhere | Close it first; test/global-setup.ts fails the run. |
| Guessing on a `needs-owner` question | Leave it labelled; work on something else. |
