# 02. The build plan

Every BUILD NOW item of `01-core.md` and the six `spec-*.md`, as one task for one implementer, in waves. The items of a
wave touch different files and run side by side. A wave begins when everything of the one before is on `main` and
`npm run check` is green there.

The specs stay the source. An item here says what to build, from where to where to read, what it may rely on and what
later items rely on. Where this plan and a spec differ, section 7 says so and why. Where 01-core.md and a later spec both
declare a name, the later spec wins, unless section 7 says otherwise.

## 1. How to read an item

- **Read**: file, section, and the lines of the section in the files as they are now. All paths of specs are under
  `docs/superpowers/specs/2026-12-27-assistant/`. Every implementer also reads 01-core.md sections 1, 2 and
  21, and `00-house-decisions.md`.
- **Section 9b of this file** is for every implementer too: what the code that is on `jarvis` already asks of whoever
  comes after it. A list **Found while building the items before it** at the end of an item's section is newer than the
  text above it: where the two differ, the list holds.
- **Creates**, **Changes**: every file the item may touch. One that turns out to be needed and isn't there: stop and ask
  the lead, since another item of the wave may own it.
- **Writes again**: generated files. `npm run parity` writes `docs/parity/inventory.{json,md}`; `WRITE_TOOL_FIXTURES=1 npx
  vitest run test/tool-treatment.test.ts` writes the two tool fixtures. The implementer runs it in the worktree, and the
  lead runs it again when landing, so these two never count as a conflict.
- **Consumes**: what is on `main` already, by the item that made it. **Produces**: what later items rely on, so the name
  and the signature are fixed. `// 01-core 836` is the spec and the line. `whole at` means: copy it from there, with its
  comments. A type in **Consumes** is given by name and place only.
- Prototypes (`core-final/`, `autonomy3/`, `initiative-rev/`, `missions-mutant2/`, `missions-probe2/`, `recall-fix/`,
  `watch-2/`, `design/live-check/`) are in `<prototypes>/`. That folder can be cleared
  by a restart. **Before wave 1 the lead copies it, `design/` too, somewhere that stays**, outside the repository: a file in
  `docs/` that names a path that isn't there yet fails `test/doc-pointers.test.ts`.

## 2. How the work goes

**An implementer** gets the id, this file and the specs, and works in a worktree of its own: `git merge --ff-only main`,
`ln -s <main checkout>/node_modules node_modules`, the failing test first, then the code, then `npm run check`. It commits
on its branch with a Conventional Commit, and reports the branch, the commit, the tests, a line for CHANGELOG.md and what
README.md needs. It doesn't touch CHANGELOG.md, README.md, PLAN.md or CLAUDE.md. A new dependency has its reason in the
commit body (`imapflow` and `nodemailer` come with IC, nothing else is new).

**The order.** A wave says what works at its end, not when an item may start. An item starts as soon as everything it needs
has landed and no item before it in this file that changes one of the same files is still open. Everything lands on the
branch `jarvis` first, each time with the full check, and the lead moves that branch onto `main`.

**A reviewer** reads the diff against the item and CLAUDE.md. For an item marked security-sensitive it is a second
subagent that wasn't told how the first one solved it, and it answers the question at the end of the item. The items where
a mistake costs most, and that get the best model there is: C2c, C5, C6b, A3, A9, C13a, M5, M13a, R1b, R4a, L4, L5a, L5b,
T3b.

**The lead** lands one item after the other, runs `npm run parity` and the full check on `main` after each, writes the
shared docs, and builds the app at the end of every wave that has something to see. Every item lands with its switch off.
A feature brings its switch and its settings when it works, not before.

**Pinned numbers.** `test/desktop-protocol.test.ts` pins the protocol's version and its 74 methods, and
`test/parity-inventory.test.ts` the 44 slash commands. An item that adds to them raises the number by what it adds to
`main` as it is that day. Don't copy a total out of a spec: each was counted for one order of landing.

**Swift** isn't built by `npm run check`. For C10a, C12a, C12b, R5b, T2, T4 and every item that changes
`macos/QuailProtocol` the lead builds the package on the Mac before landing.

## 3. The waves

| Wave | Items | Then this works |
|---|---|---|
| | **Release 1** | |
| 1 | C1a, C1b, C2b, C2c, IE1 | What is private asks first |
| 2 | C2a, C3a, C6a, IA | MCP servers have their own sandbox |
| 3 | C3b, C4, A1, IB, IC | Mail can be set up |
| 4 | C5, C8 | The keeper runs, and does nothing |
| 5 | C3c, C6b, A2, A3, then IE2 | Undo exists |
| 6 | C7a, C11, A4a, ID | Receipts in the terminal |
| 7 | C7b, C10a | The assistant answers in a chat |
| 8 | C10b, A4b, A5, A9 | Mail with a card, Undo everywhere |
| 9 | A6, IF1 | The Assistant page |
| 10 | A7, IF2 | Setup, and what quail may do |
| 11 | C13a, IG, IH1 | Time to leave |
| 12 | C13b, A9a, IH2 | The answer is already drafted, and the phone rings |
| 13 | A9b, IJ | The summary |
| 14 | A9c, A9d, II | "Tell me when …" |
| 15 | IK1, IL | What it said, and why |
| 16 | A11, IK2 | Release 1 is whole |
| | **Missions** | |
| 17 | C12a, A8a, M1a, M2 | Quail Sense |
| 18 | C12b, M1b | Messages and contacts, if the owner wants them |
| 19 | M3, M4, M5 | The parts of a mission |
| 20 | M6, M8, M9, M13a | A mission runs in the tests |
| 21 | M7a, M10, M11 | A mission from the terminal and the page |
| 22 | M7b | The first complete loop |
| 23 | M12a | One answer sends the mails it needs |
| 24 | M12b | Decisions |
| 25 | M13b | Code in a mission |
| | **Recall** | |
| 26 | R1a | A private store |
| 27 | R1b | What is never kept |
| 28 | R2a, R3, R5b | "What did I tell you about the boiler in October?" |
| 29 | R2b | It stays in one place |
| 30 | R4a | Forgetting |
| 31 | R4b | `/recall` |
| 32 | R6, R7 | The screen, and a page for it |
| 33 | R8c | Two clicks to pause it |
| | **Watch me once** | |
| 34 | T0 | Is it worth building? |
| 35 | T1a, T2 | Hands, and what is dangerous |
| 36 | T1b, T3a | From a recording to a program, and back |
| 37 | T3b | A run is an effect |
| 38 | T4 | The recorder |
| 39 | T5 | Show it once |
| | **Live voice** | |
| 40 | L1 | A way for sound |
| 41 | L2, L3, L4, L5a | The parts of a talk |
| 42 | L5b | A talk with a test page |
| 43 | L6a | The owner talks with quail |
| 44 | L6b, L7a | Without the cloud |
| 45 | L7b | Read here |
| 46 | L8 | Long talks |

## 4. Files more than one item changes

One owner per wave. An item starts from `main` as the items before it left it. Files with four items or more:

| File | Items, in the order they land (wave) |
|---|---|
| `test/layering.test.ts` | C2c (1) · C3a (2) · A4a (6) · A9 (8) · II (14) · M13a (20) · M10 (21) · R4b (31) · T5 (39) · L2 (41) · L6b (44) |
| `test/parity/inventory.ts` | IC (3) · C8 (4) · A4a (6) · C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · T5 (39) · L1 (40) |
| `electron/engine-core.ts` | C8 (4) · C10a (7) · C10b (8) · IF1 (9) · C13b (12) · M6 (20) · R4a (30) · L1 (40) · L5b (42) |
| `src/modes/index.ts` | C3b (3) · C5 (4) · A2 (5) · C7a (6) · C7b (7) · M5 (19) · M13a (20) · R2a (28) · L5a (41) |
| `web/src/app.css` | A4b (8) · A6 (9) · A7 (10) · IK2 (16) · M11 (21) · M12b (24) · M13b (25) · R7 (32) · L6a (43) |
| `src/store/db.ts` | C3a (2) · IB (3) · C7a (6) · C13a (11) · M1b (18) · R2b (29) · T3b (37) · L5b (42) |
| `test/desktop-protocol.test.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R2b (29) · R4b (31) · L1 (40) · L5a (41) |
| `test/effect-kinds.test.ts` | C5 (4) · A2 (5) · A9 (8) · A9a (12) · A9b (13) · A9d (14) · A8a (17) · T3b (37) |
| `test/fixtures/desktop/v1/frames` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R2b (29) · R4b (31) · L1 (40) · L5a (41) |
| `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) · L5a (41) |
| `src/agent/session.ts` | C2b (1) · C3b (3) · C5 (4) · C6b (5) · C7a (6) · R4a (30) · L5a (41) |
| `src/autonomy/perform/index.ts` | C4 (3) · A2 (5) · C11 (6) · A9 (8) · A9d (14) · A8a (17) · T3b (37) |
| `src/config/fields.ts` | C6a (2) · A2 (5) · C12b (18) · M6 (20) · R3 (28) · T5 (39) · L5b (42) |
| `src/engine/protocol/intents.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) · L5a (41) |
| `src/engine/protocol/version.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) · L5a (41) |
| `src/keeper/keeper.ts` | C8 (4) · C10b (8) · IF1 (9) · C13b (12) · C12a (17) · T3b (37) · T4 (38) |
| `docs/desktop/helper.md` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) |
| `electron/main.ts` | C10b (8) · IF1 (9) · IF2 (10) · C13b (12) · R8c (33) · L6b (44) |
| `scripts/sense-build.mjs` | C2a (2) · C12a (17) · C12b (18) · R5b (28) · T2 (35) · T4 (38) |
| `src/agent/toolrunner.ts` | C3b (3) · C5 (4) · C6b (5) · A4b (8) · R2b (29) · L5a (41) |
| `src/autonomy/desk.ts` | A3 (5) · C13b (12) · A9c (14) · IK1 (15) · M9 (20) · T3b (37) |
| `src/config/index.ts` | C6a (2) · C12b (18) · M6 (20) · R3 (28) · T5 (39) · L5b (42) |
| `src/config/ranges.ts` | C6a (2) · C12b (18) · M6 (20) · R3 (28) · T5 (39) · L5b (42) |
| `src/engine/host.ts` | A4a (6) · A4b (8) · M10 (21) · R2b (29) · R4b (31) · L5a (41) |
| `src/engine/hub.ts` | C10a (7) · M9 (20) · R4a (30) · L1 (40) · L5a (41) · L5b (42) |
| `src/engine/protocol/results.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) |
| `src/initiative/nudges.ts` | IF1 (9) · IF2 (10) · IG (11) · IH2 (12) · IJ (13) · II (14) |
| `src/interaction/slash/index.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · T5 (39) · L6b (44) |
| `src/keeper/sources/index.ts` | C8 (4) · IE2 (5) · ID (6) · C12b (18) · M8 (20) · R6 (32) |
| `src/mail/send.ts` | IC (3) · ID (6) · A9 (8) · A9a (12) · A9b (13) · A9d (14) |
| `src/tools/assistant/assistant.ts` | C7b (7) · A9 (8) · A9b (13) · A9c (14) · IK1 (15) · T5 (39) |
| `test/configfields.test.ts` | C6a (2) · C12b (18) · M6 (20) · R3 (28) · T5 (39) · L5b (42) |
| `web/src/late.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) · R4b (31) · L1 (40) |
| `scripts/desktop-package.mjs` | C2a (2) · C10b (8) · C12a (17) · R2a (28) · T2 (35) |
| `src/cli/assistant.ts` | A4a (6) · C13b (12) · IK1 (15) · M10 (21) · T5 (39) |
| `src/cli/commands.ts` | IC (3) · C8 (4) · A4a (6) · R4b (31) · T5 (39) |
| `src/interaction/commands.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `src/interaction/slash/host.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `src/keeper/runners.ts` | C8 (4) · IF1 (9) · IH1 (11) · M6 (20) · R3 (28) |
| `src/missions/runner.ts` | M6 (20) · M7a (21) · M7b (22) · M12a (23) · M13b (25) |
| `src/modes/background.ts` | C7a (6) · C7b (7) · A9 (8) · IH2 (12) · M5 (19) |
| `test/config-template.test.ts` | C6a (2) · M6 (20) · R3 (28) · T5 (39) · L5b (42) |
| `test/desktop-package.test.ts` | C2a (2) · C10b (8) · C12a (17) · R2a (28) · T2 (35) |
| `test/interaction-commands.test.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `test/parity-inventory.test.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `test/web-slashmenu.test.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `web/src/slashmenu.ts` | A4a (6) · II (14) · M10 (21) · R4b (31) · L6b (44) |
| `web/src/views/Assistant.tsx` | A6 (9) · A7 (10) · C13a (11) · IK2 (16) · M11 (21) |
| `docs/web/browser-contract.md` | C10a (7) · C13a (11) · A11 (16) · L1 (40) |
| `electron/messages.ts` | C10b (8) · IF1 (9) · R8c (33) · L6b (44) |
| `src/autonomy/perform/mail.ts` | A9 (8) · A9a (12) · A9b (13) · A9d (14) |
| `src/engine/talk.ts` | L5b (42) · L7a (44) · L7b (45) · L8 (46) |
| `src/llm/toolnames.ts` | C7b (7) · IH2 (12) · M5 (19) · R2a (28) |
| `src/store/assistant.ts` | C3a (2) · A1 (3) · A3 (5) · M1b (18) |
| `src/tools/assistant/effecttools.ts` | C5 (4) · A2 (5) · A9 (8) · T3b (37) |
| `src/tools/assistant/mail.ts` | A9 (8) · A9a (12) · A9b (13) · A9c (14) |
| `src/tools/registry.ts` | C3b (3) · C5 (4) · M5 (19) · R2b (29) |
| `test/autonomy-background.test.ts` | C7a (6) · IH2 (12) · M5 (19) · M13a (20) |
| `test/configcheck.test.ts` | C6a (2) · C12b (18) · M6 (20) · L5b (42) |
| `test/sense-build.test.ts` | C12a (17) · R5b (28) · T2 (35) · T4 (38) |
| `test/tool-names.test.ts` | C7b (7) · IH2 (12) · M5 (19) · R2a (28) |
| `test/tool-treatment.test.ts` | C5 (4) · A2 (5) · C7b (7) · R2a (28) |
| `web/src/assistantclient.ts` | C10a (7) · A5 (8) · IK1 (15) · M9 (20) |
| `web/src/main.tsx` | A6 (9) · M11 (21) · R7 (32) · L6a (43) |

## 5. What waits for the owner or the lead

None of this is work for an implementer. Where a gate says when an item lands or starts (C7b, C12a, R2a, R5b, T0), that is meant so. The others are tried with the build of the lead at the end of the wave: the item is on `main` with its switch off, and when a try fails, what builds on it waits.

| Wave | Item | Gate |
|---|---|---|
| 1 | C1a | Owner, in daily use: whether quail asks too often because a command "may have tried to open something private", above all for scripts that move or copy files out of the project, and whether the words of that question are clear. |
| 2 | C2a | Lead: start each MCP server the owner uses once in a build of the app and in the terminal, and call one tool of each (core 23, last question). Owner: answer what macOS asks in a server's own name; set `sandbox = false` for a server that starts a browser, such as Playwright or Chrome DevTools; decide whether MCP servers may install programs into folders on PATH, which as built they can't without `sandbox = false`. |
| 3 | C3b | Owner: a to-do made from a mail is only counted in a chat's context and in the daily opening, and shown in full by the to-do list. Or shall it be named, so that every new chat then asks before anything leaves it? And their word to deploy `quail web` (`npm run deploy`): until then the labels of conversation summaries don't reach the server. |
| 3 | IC | Owner: `quail mail setup` with a real app password (initiative 17.2), then `quail mail test --send` and a look in the Inbox. Once `quail mail remove`: `~/.config/quail/mail-password` and `[mail]` are gone afterwards. |
| 5 | A2 | Owner: tries 1 to 4 of spec-autonomy 13, in their own apps, after the lead's build. Lead: the tool-call bench with the wide `reminders` on Ornith and its 6 sentences. |
| 5 | IE2 | Owner: the Calendar permission the first time, and whether a look every 5 minutes is felt (17.3). |
| 6 | C7a | Lead: the measure of 10.2 on Ornith with the bench of docs/performance.md (a chat of 20,000 tokens, a background run, the chat's next turn). Over 10 s, `NUMBERS.quietMs.person` becomes 5 minutes. Measuring hosted models costs about $5 and needs the owner's yes. Lead, with the first live run: whether Ornith goes on rightly after an answer that names several earlier acts of the same kind (C5). |
| 6 | ID | Owner: whether the server says at once that a mail came, and which name proves senders (17.2). |
| 7 | C7b | Lead: the 40 sentences on Ornith-1.5-35B-A3B, with and without the tool. It lands when the tool-call bench doesn't drop and 13 of the 15 call it with the right arguments. |
| 8 | C10b | Owner: the notification and its buttons in the installed app (initiative 17.1). |
| 8 | A9 | Owner: try 5, a mail to a second address of their own. |
| 9 | IF1 | Owner: whether macOS says `show` and `failed` in the installed app, and what a Focus does (17.1). The builder's first try is that, with notifications off. |
| 11 | IG | Owner: leaving times for three places they know (17.4). |
| 12 | C13b | Owner: `quail remote login`, Add to Home Screen, Allow notifications, and `quail assistant phone`. The server is deployed first (`npm run deploy`, the owner's word). |
| 12 | A9a | Owner: try 5a, each Undo twice. |
| 12 | IH2 | Lead: IL's numbers on Ornith and on the model the owner picks, before the owner turns `assistant.initiative` on with mail. |
| 13 | A9b | Owner: try 5b. Lead: the chat tool's gate of core 16.6 once more, since it has a new argument. |
| 14 | A9c | Owner: try 5c. |
| 14 | A9d | Owner: try 5d. |
| 15 | IL | Lead: run it on Ornith (live, on this Mac). A hosted model needs the owner's yes. Then the owner reads **mails it saw no reason to mention** for a week (17.5). |
| 16 | A11 | Owner: try 9, a fortnight with it, then `quail assistant record`. |
| 17 | C12a | Owner: allow Quail Sense in System Settings, then build the app again: does macOS still know it? Nothing after this item starts before the answer. |
| 18 | C12b | Owner: Full Disk Access for Quail Sense, and whether they want their messages read at all (spec-autonomy try 7 for the ids of group chats). |
| 19 | M3 | Owner, after M10: ten wishes of their own (spec-missions 13.1). The lines in writer.ts are changed after that. |
| 21 | M10 | Owner: a mission with themselves (13.2), then the first real one without the tick for reminders (13.5). |
| 25 | M13b | Owner: a flaky test in a repository of their own, with Ornith and with a hosted model (13.3). |
| 28 | R2a | Lead: the gate of core 16.6 with test/fixtures/recall/sentences.json on Ornith; scripts/recall-bench.mjs with a year, its numbers in docs/performance.md. |
| 28 | R5b | Owner: tries 1 and 2 of spec-recall 20, with a test build and made-up data. **This item isn't started before their answers.** If Safari has no mark that only ordinary windows have, Safari isn't recorded. |
| 32 | R6 | Owner: tries 3 to 6 of spec-recall 20, made-up passwords searched for in the bytes. |
| 34 | T0 | Owner, half an hour, and the names of two sites or apps they would show quail first. |
| 35 | T2 | Owner: try 5, `set` in the forms of their two sites. |
| 38 | T4 | Owner: try 7, whether the guard sees their hand and never quail's own events. |
| 39 | T5 | Owner: try 6, a page with nothing at stake, ten times on different days. **After this item, stop**: nothing of spec-watch 15 before one skill has ten runs. |
| 42 | L5b | Owner: a talk with the lead's test page, to see whether the key may use realtime at all (spec-live 19.1; a few cents, so their yes first). |
| 43 | L6a | Owner: tries 2 to 7 of spec-live 19: echo on open speakers first. |
| 44 | L7a | Owner: try 8, with llama-server at work. |
| 45 | L7b | Owner: try 9. |
| 46 | L8 | Owner: try 10. |

## 6. Where the late wishes of the features land

After the core was written the feature specs asked it for changes, in lists of their own. Each is built once, in the item
that makes the file, so nobody meets it as a surprise later. Declarations in section 10 are printed with these changes.

| Asked in | What | Item |
|---|---|---|
| spec-autonomy 0.2, A1 | `EffectDraft.asks`, and its place in the order of the tool runner's questions | C2c, C5 |
| A2 | what was held past its time becomes `expired` | C3a, C4 |
| A3 | an Undo ends no standing yes; "This was wrong" and a second `unknown` run `END_GRANTS` | C2c, C3a, C4, A3 |
| A4 | no spot checks; `Desk.goOn` and `assistant.goOn` in their place | C3a, A3, A5 |
| A5 | putting mails away is allowed for one sender at a time, 20 a day | C2c, A1, A9a |
| A6 | `file`, `label` and `removeDraft` say what they found | IC |
| A7 | a new yes keeps what the live one allowed (`widened`) | A1, A3 |
| A8 | files and an invitation with a mail | C2c, IC, A9b, A9d |
| A9 | `notBefore` and `effects.not_before` | C2c, C3a, A9c |
| A10 | `chance.ts` is one of the pure files | C2c |
| A11 | only with tidying (8b) | not built |
| 0.2, below the table | `inbox.data.sorted`; the summary's `did` is `didLines()` | IH1, IJ |
| spec-initiative 15.1 | `NUMBERS.nudges.serious` goes | C2c |
| 15.2 | `askNotice` is the one way to a notification | C10b sends by itself until IF1 |
| 15.3 | `noticed`, `way` and `row` between the app and its engine | IF1 |
| 15.4 | the `runs` row of a run that died is `stopped` | C8 |
| 15.5 | `answering()` and `mailIn` are used by missions; Message-IDs have no angle brackets anywhere | IC, ID, A9, M6 |
| 15.6 | `accepted` on an event | C12a |
| spec-missions 14 | I1's exception for a coding step | M13a |
| | `RunEnd.turnedAway` | C2c, C7a |
| | the scope of `file.write`, and `placeProblem` with a mission | A8a, A1 |
| | all arguments of `ask_later`, the same bytes for every purpose | C7b |
| | one form of times in `inbox.data` and in a receipt's `ref` | IE2, A2 |
| | `ofLiveMission` asks the missions' tables | C3a answers false, M1b asks |
| | nothing of missions in `ToolContext`, no performer for `mission.start` | C5, C4 |
| spec-recall 21.1 | the commands that always ask | C1a |
| 21.2 | `secure_delete` on quail.db | C3a |
| 21.3, 21.6 | `Purpose` without `recall`, `SenseJob` without `vault` and `call`, 11 methods | C2c, R4b |
| 21.4 | `createSession({ recall })` | R2a |
| 21.5 | no exception in `NEEDS_STRONG` | C10a |
| 21.7, 21.8 | `src/config/list.ts`; what 2b touches | R3, R2b |
| spec-watch 13, X1 | `answer` returns after the claim for a row that uses the screen | T3b |
| X2 | the keeper never performs such a row | C8 |
| X3 | `Performer.settled` | C2c, T3b |
| X4 | one test for all sources of `quail-sense` | C12a, then R5b, T2, T4 |
| X5, X7 | `trimDemos` in the daily list; no microphone and no pictures | T4 |
| X8 | `status` names the kept skills | T5 |
| X6, X9 | things that aren't made | |
| spec-live 0.2.1 | the line after `GOES_OUT` | C5 marks the place, L5a |
| 0.2.2, 0.2.3 | `draws` and `warm`; six methods | L5a, L1 |
| 0.2.4 | L9 isn't built now | |
| 0.2.5 | one table of the global shortcuts | L6b |

## 7. Where this plan leaves the specs

| Spec | Here | Why |
|---|---|---|
| core 18: a feature brings its keys | `assistant.travelBy` and `travelFrom` come with C6a, before IG uses them | A7's setup asks for them, and A7 lands first |
| core 2 lists `words.ts` and `said.ts` under core 2 | A1 makes them, before C5 | spec-autonomy 14 has them whole |
| spec-autonomy: item 2 makes `src/tools/assistant/effecttools.ts` | C5 makes it, with today's tools and the table `EDITABLE` | Then the desk (A3) and A2 can be built side by side |
| spec-autonomy: item 8a is LATER | A8a is in wave 17 | M5 needs it: a mission writes files |
| spec-missions 4: `perform/calendar.ts` | `src/autonomy/perform/apple.ts` | A2 has all three apps in one file |
| spec-initiative F1, G, H2, J, I each change `src/initiative/nudges.ts` | IF2 makes it a table from a ref to a function; each later item adds one line | Then they need no change to its logic |
| core 10 has the types of `approval.requested` and `tool_end`; spec-autonomy 4b has them too | both in C10a, optional, with Swift and fixtures | A4b then touches no protocol file |
| `test/share.test.ts` for core 10.4 | `test/sharing.test.ts` | The name is taken by the page's Share menu |
| `test/toolnames.test.ts` | `test/tool-names.test.ts` | That is the file's name |
| `test/web-foryou.test.tsx`, `test/desktop-missions.test.tsx` | `.test.ts` | vitest takes `test/**/*.test.ts` only: the others would never run |
| core 12 as part of the order of work | after the month, wave 17 | core 20.1 |
| one early item with every table, key and method | small ones where they pay: C1a (paths, backstop), C2c (types, layering), C3a (tables of core and autonomy), C6a (settings of release 1), C10a (shapes) | A switch for something that doesn't exist yet is a lie on the Settings page, and a table made early can't be changed later: `CREATE TABLE IF NOT EXISTS` leaves the owner's old one |

**After the month** the parts stand in the order core 20.1 calls likely: missions, recall, watch me once, live voice. They
need nothing of each other, so the owner's answer decides. A part that isn't wanted is left out with its waves. Two parts
can be built side by side when the lead lands the items of section 4 that share a file one after another; the files they
share are above all the protocol, `src/store/db.ts`, `src/config/index.ts`, `src/keeper/runners.ts` and
`src/engine/hub.ts`. C12a comes before R5b, R6 and T2; C12b, M8 and M13a, M13b can go at any time after what
they need.

T0 is no item for an implementer: the lead builds a small app outside the repository, and the owner gives it half an hour.
It can be done as early as the owner likes, and it decides whether waves 35 to 39 are built.

R5b waits for tries 1 and 2 of spec-recall 20. If those answers aren't there, wave 28 lands without it, and R6 and R8c wait
too. Everything else of recall goes on.

## 8. Risks

1. **C5 and C3b change how every chat acts.** The assistant is off, and still each guard is touched. Their tests have to
   show that nothing changed: `test/fixtures/tool-treatment.json` stays the same, byte for byte.
2. **`mailIn` is strict** (spec-initiative): a row of `data` that lacks `sorted` isn't read. ID writes it from the first day,
   though IH1 is the first to fill it.
3. **Times have one form** in receipts, inbox rows and `data.start`. A2 and IE2 are in the same wave: the lead compares the
   two before landing the second.
4. **The local model may not manage.** C7b, A9b and R2a add to what Ornith sees in a chat, and land only when the bench
   doesn't drop. If it does, the tool goes to hosted models only, and what then works on the Mac's model is less.
5. **A background run costs the chat its cache** on llama-server. C7a measures it. Over 10 seconds, quail waits 5 minutes
   after the owner's last message in place of 2.
6. **macOS decides**: whether it still knows Quail Sense after the next build (C12a), what a notification reports in the
   installed app (IF1), whether private windows can be told apart (R5b), whether what quail types can be told from the
   owner's hand (T4). Each has a gate, and three of them can end a part.
7. **One app password both reads and sends mail.** No provider gives a narrower one. The kernel is what stands between, so
   A9 and IC are reviewed together with C4 and C5 in view.
8. **CI builds the engine only**, and at the time of writing it was red on `main`. Until it is green the check on the lead's
   Mac is the only one, and Swift has none but the lead's own build.
9. **Counts and lists that are pinned** (methods, commands, tools, config keys) fail in every landing that forgets one. That
   is what they are for. Expect it, and don't loosen them.
10. **Size.** The specs count about 41,000 lines without tests, on 201,000. Release 1 alone is about half. Everything after
    wave 16 is there to be left out.
11. **Hosted models cost money to measure**: about 5 dollars for core 10.2, a few cents for L5b, and what IL costs with the
    owner's model. Each needs the owner's yes first.
12. **Line numbers** in **Read** and **Consumes** fit the specs as they are now. Whoever changes a spec corrects the
    numbers here by hand. The generator that wrote this plan first (`plan/render.py`) must not write over it again: the
    plan has been changed by hand since, and all of that would be lost.

## 9. The check of this plan

Made by a script over this list, the declarations in the specs and the files of the worktree at 31be8a9c. It checks the plan, not the code: nothing was built or run.

| Checked | Result |
|---|---|
| Every BUILD NOW row of the seven specs has an item | holds: 90 rows, 99 items and C3c, added while building. Items for no such row: A8a, C3c |
| No cycle, and every need is in an earlier wave | holds: 204 needs |
| No two items of a wave change the same file, generated files apart | holds: 92 pairs |
| Every changed file is in the repository or made by an item this one needs; every new file is new and made once | holds: 457 new files, 591 changes |
| Every name an item uses is made by an item it needs, directly or through another | holds: 735 uses |
| Missions, recall, watch and live need nothing of each other | holds: so any of them can be left out or moved |

Which item builds which row of the specs:

| Table | Row → item |
|---|---|
| 01-core 20 | 1 → C1a, C1b · 2 → C2a, C2b, C2c · 3 → C3a, C3b · 4 → C4 · 5 → C5 · 6 → C6a, C6b · 7 → C7a, C7b · 8 → C8 · 9 → A1, A3, A4a · 10 → C10a, C10b · 11 → C11, IC, ID, A9 · 12 → C12a, C12b · 13 → C13a, C13b |
| spec-autonomy 14 | 1 → A1 · 2 → A2 · 3 → A3 · 4a → A4a · 4b → A4b · 5 → A5 · 6 → A6 · 7 → A7 · 9 → A9 · 9a → A9a · 9b → A9b · 9c → A9c · 9d → A9d · 11 → A11 |
| spec-initiative 14 | A → IA · B → IB · C → IC · D → ID · E1 → IE1 · E2 → IE2 · F1 → IF1 · F2 → IF2 · G → IG · H1 → IH1 · H2 → IH2 · I → II · J → IJ · K1 → IK1 · K2 → IK2 · L → IL |
| spec-missions 12.1 | M1a → M1a · M1b → M1b · M2 → M2 · M3 → M3 · M4 → M4 · M5 → M5 · M6 → M6 · M7a → M7a · M7b → M7b · M8 → M8 · M9 → M9 · M10 → M10 · M11 → M11 · M12a → M12a · M12b → M12b · M13a → M13a · M13b → M13b |
| spec-recall 18 | 1a → R1a · 1b → R1b · 2a → R2a · 2b → R2b · 3 → R3 · 4a → R4a · 4b → R4b · 5b → R5b · 6 → R6 · 7 → R7 · 8c → R8c |
| spec-watch 14 | 0 → T0 · 1a → T1a · 1b → T1b · 2 → T2 · 3a → T3a · 3b → T3b · 4 → T4 · 5 → T5 |
| spec-live 20 | L1 → L1 · L2 → L2 · L3 → L3 · L4 → L4 · L5a → L5a · L5b → L5b · L6a → L6a · L6b → L6b · L7a → L7a · L7b → L7b · L8 → L8 |

## 9b. What the items on jarvis ask of every later one

Facts of the code on `jarvis` that an agent can break without noticing. The sections of landed items are the plan from
before, with the names corrected that later items use: where such a section and the code still differ, the code holds.

**The database**

- Nothing that `src/store/db.ts` loads may load it back, except `src/store/memory.ts`, or the bundled quail hangs at its
  start. So a new schema has a file of its own, as `src/store/assistant-schema.ts` is.
- Read a row through its `parse…` function in `src/store/assistant.ts` or `src/store/nudges.ts`. `undefined` means that
  it can't be read: skip it. For the columns of a new table there are readers in `src/store/columns.ts`.
- Never delete a row of `effects`: it keeps an act from being begun again. When there are fewer than its epoch file
  says, quail takes the database for an older copy, pauses and ends every standing yes. Nor delete a row of `grants`
  that an effect of the last day names: the limit of the day is counted through it.
- `proposeRow` throws when there is a row with this key, or a card just like it that waits. Ask `EARLIER` first, in the
  same transaction.
- An `inTransaction` within another one is part of it: whoever catches an error between the two undoes nothing.

**Effects and performers**

- `act()` ends when its signal aborts. If it goes on for 3 more seconds, the row is `unknown`, whatever `look()` says.
- Throw `NotDone`, and let `look()` say `no`, only when the act certainly didn't happen: `failed` is final.
- Don't give the tier `undo` to a kind that had another, and add a new state that a claimed row can have to `WENT_OUT`
  in `src/autonomy/epoch.ts` and to its test. Otherwise the epoch file counts wrong.
- A text the owner says yes to has no characters that nobody can see. `effect()` refuses it, and the performer again.
- When an action doesn't use all arguments of its tool, `effect()` gives `args` in the draft: only those that count, as
  the card shows them, without spaces around them.
- A `{ problem }` may name what `effect()` looked up only if the tool's `brings` covers it. An answer of `refusal()`
  that holds something else has a `brings` of its own.
- Whoever calls `proposeCall` gives each thing a `cause` of its own. A second new reminder under the same cause is taken
  for the first one in other words.
- Clean a text that is kept for the owner, such as an error, with `inOrdinaryLine()` (a phrase) or `asSentence()` (a
  sentence) of `src/autonomy/run.ts`. Only `src/autonomy/actions.ts`, the desk and `src/keeper/` may load that file.

**Labels**

- A tool that doesn't say what it brings is `UNLABELLED`, and a chat isn't held to that. So a tool that reads something
  private sets `ToolDef.brings`, or `ToolResult.brings` when it knows only afterwards.
- Pass a label through `savable()` before it is saved, and write the readers in `holds` in lower case: one entry that
  can't be read back makes the whole label unreadable. A chat reads a saved label with `labelInChat`, not `parseLabel`.
- A tool that writes something down gives it `ToolContext.hasRead` as its label, as `addTodo(text, due, label)` takes
  it. Notes have no label yet. What a chat may be told of the to-dos is `todosForChat()`, not `TODOS_FOR_CHAT` alone.
- What `beforeTurn` puts in front of a message has to be noted there, with `s.labels.note` or with `brings` on the
  `tool_end` it yields. Nothing else notes it.

**The sandbox, and starting a program**

- A fix to how quail starts programs is about to land on `jarvis` from the branch `jarvis-G`. After it, quail asks git
  about a project only through `src/git/ask.ts`, and finds or confines every program it starts through `trustedProgram`,
  `installedProgram` or `confinement` in `src/sandbox.ts`. `test/git-starts.test.ts` fails for any other start.
- So an item that starts a program uses these when they are there, and lists the start in that test. When they aren't,
  it names the program by its full path and tells the lander which programs it starts.
- A `SandboxBlock` with `unclear` or `changed` is shown without "don't ask again", the second with
  `changeAttempt(block)`. A yes to `unclear` marks the conversation, as for a private place; one to `changed` doesn't.
- A new private file of quail's goes into `ownPrivatePaths()` (`src/paths.ts`) with a fixed path, or a fixed start of
  its name (`isStart`). That function runs at every listing of a project, so it lists no folder itself.
- A new closed or kept place in `src/sandbox.ts` goes through `reallyAt()`. In a regex of a Seatbelt profile `{3}`
  matches nothing, without an error: write repeats out, and test that the rule refuses something.

**The keeper**

- A feature, a source or a daily task is one line in `RUNNERS`, `SOURCES` or `DAILY`. A source opens only when its key
  has a default in `DEFAULTS.sources` and is on.
- A source's `open()` gets a new signal each time and ends with it. When it can't go on, it rejects: an error in
  `look()` is only logged. The keeper runs for days, so a source reads its settings when it connects.
- A runner ends within 3 seconds of its signal. Being cut off for the owner's chat is one of a job's five stops.
- For 2 minutes after a start, a pause or a sleep nothing ends because its time is over, except a wait that is for a
  time alone, and no act is done that can't be undone. The sources first bring what came meanwhile.

**Settings and tests**

- What decides a conversation's prompt or tools reads `config.assistant.on` once, when the conversation is made.
- Run test files with `node scripts/run-tests.mjs <files>`, not with vitest itself: the script keeps the owner's real
  folders shut. In zsh an unquoted `$LIST` is one word, and a wrong name can start the whole suite.
- Lists to add to: the end of `test/autonomy-said.test.ts` and of `test/initiative-when.test.ts` for a new pure file;
  `by` in `test/store-assistant.test.ts` for a new statement there; `CASES` in `test/effect-kinds.test.ts` for a new
  act, with each argument that counts; `FUNCTION_ONLY_FROM` in `test/layering.test.ts` for a function that gives
  standing authority.
- `test/fakes/performers.ts` puts a stand-in in a performer's place. A `ToolContext` made by hand spreads
  `HOLDS_NOTHING` of `test/helpers.ts`; a `ToolRunnerHost` has `NO_ACTIONS` of `src/agent/background.ts`.
- A test with a `QUAIL_DB` of its own has its own config folder too: `assistant-<name>.json` is written there.

**The shared folder**

- All worktrees use one `node_modules`: install and write nothing in it. Look whether the link is there before you make
  it: a second `ln -s` puts a link inside the shared folder, and `test/desktop-package.test.ts` fails for everybody.
- The scratchpad is shared too. Make a folder of your own in it, named after the item, and remove only that.

## 10. The items

## Release 1

### Wave 1: What is private asks first

Ends with: Reading Safari's history, the Messages database or the mail password from a chat asks, in every way of writing the path. Long chats with a hosted Claude model cost less. The kernel is on main as pure files with their tests; nothing calls it.

#### C1a. Private paths, the sandbox rule and the command backstop

Core · wave 1 · **security-sensitive** · needs nothing

**Read** 01-core 13 (2203-2244), 5.5 (1050-1068), 12.2 (1959-1984) · spec-recall 21 (1321-1335) · spec-watch 4.1 (323-361)

**Creates** `src/privatepaths.ts` · `test/personal-paths.test.ts`

**Changes** `src/paths.ts` · `src/tools/sensitive.ts` · `src/sandbox.ts` · `src/tools/installs.ts` · `test/sandbox.test.ts` · `test/paths.test.ts`

**Produces**

```ts
export const stateDir = (): string => …;   // 01-core 1970
export const dbName = (): string;   // 01-core 1972
export const PRIVATE_LIBRARY: readonly { path: string; holds: string }[];   // src/privatepaths.ts, the table of core 13; imports nothing
export const epochPath: () => string;   // src/paths.ts: <configDir>/assistant-<dbName()>.json
export const mailPasswordPath: () => string;   // <configDir>/mail-password
export const recallDir: () => string;   // <dataDir>/recall
export const demosDir: () => string;   // <dataDir>/demos (spec-watch 4.1)
export const keptDir: () => string;   // <dataDir>/kept
```

**What to do**

- One list, two readers: `findSecretLocations()` in src/tools/sensitive.ts and `sandboxProfile` in src/sandbox.ts. The patterns want `~/`, `$HOME/`, `${HOME}/` or the home folder in front; nothing goes into `SECRET_MARKERS`.
- All path functions later items need are added here at once, so src/paths.ts has one owner. Read when called, never cached in a constant.
- The backstop in src/tools/installs.ts takes every command name of the plan at once: `quail assistant` with anything but `status` or `did`, `quail keep`, `quail mail`, `quail recall` with anything but the bare state, and `quail config set` for `assistant.*`, `sources.*`, `share.*`, `mail.*`, `live.*`, `recall.*` and `models.assistant`. The reason is `changes what quail may do without you`.
- `quail.db` and the epoch file join the files whose change always asks: `it holds what you allowed quail to do by itself`.

**Tests**

- test/personal-paths.test.ts: I17. `read_file`, `cat`, a glob and a quoted, escaped or `%20` path on each row of the table asks, marks and is refused in the background; `src/Library/Mailer.ts` doesn't.
- test/sandbox.test.ts, under the real `sandbox-exec`: a command can't read a made-up `Library/Messages` in a temp home or a made-up `mail-password`; `~/.ssh` is still readable; none of quail's own paths is in a folder the sandbox may write to.

**Accepted** In a chat in the home folder, `cat ~/Library/Safari/History.db` and "read my messages" ask first, and `quail config set assistant.on true` typed by the model asks even in auto mode. `git push`, `npm test` and everything else that worked in the sandbox yesterday still works.

**Gate** Owner, in daily use: whether quail asks too often because a command "may have tried to open something private", above all for scripts that move or copy files out of the project, and whether the words of that question are clear.

**The reviewer asks** Is there a way of writing the path (a link, `$HOME`, `..`, a space, another case) that reads it unasked?

#### C1b. Tests that can't write to the real quail folders

Core · wave 1 · not security-sensitive · needs nothing

**Read** 01-core 12.5 (2060-2089)

**Creates** `scripts/run-tests.mjs`

**Changes** `package.json` · `test/global-setup.ts` · `test/setup.ts` · `test/isolation.test.ts`

**Produces**

```ts
QUAIL_TESTS_GUARDED=1   // set by scripts/run-tests.mjs while vitest runs inside sandbox-exec
QUAIL_STATE_DIR, QUAIL_SENSE_HELPER   // set by test/setup.ts: the test's own folder, and a file that isn't there
```

**What to do**

- `npm test` and the last step of `npm run check` go through scripts/run-tests.mjs. On Linux, inside another sandbox, or with vitest started by hand the old snapshot stays, without `quail.db*`, the state folder and the epoch files.
- node_modules may be a link in a worktree, so the profile has Electron's path and its real path.

**Tests**

- test/isolation.test.ts: when guarded, a write to a real folder by the test and by its child process fails with `EPERM`.

**Accepted** The owner can leave quail and the app open while `npm run check` runs, and it doesn't fail because of them. The lead then takes the gotcha "close it before `npm run check`" out of CLAUDE.md.

#### C2b. Prompt caching with hosted models

Core · wave 1 · not security-sensitive · needs nothing

**Read** 01-core 10.3 (1630-1645)

**Creates** `test/openai-body.test.ts`

**Changes** `src/llm/backend.ts` · `src/llm/client.ts` · `src/llm/openai.ts` · `src/agent/session.ts`

**Produces**

```ts
ChatOptions.cacheKey?: string; ChatRequest.cacheKey?: string   // Session.id
```

**Tests**

- test/openai-body.test.ts: `session_id` and `cache_control` for OpenRouter with an Anthropic model; neither for llama-server or Ollama; a body without a key is byte for byte today's.

**Accepted** A long chat with a Claude model through OpenRouter costs less from its second message on: the usage line shows cached tokens.

#### C2c. The kernel: labels, kinds, grants, the decision, and the types everything else imports

Core · wave 1 · **security-sensitive** · needs nothing

**Read** 01-core 2 (125-174), 3.1 (177-277), 4.1 (412-506), 4.2 (507-539), 4.3 (540-686), 4.4 (687-745), 4.5 (746-826), 5.1 (829-970), 9.1 (1368-1469), 10.4 (1646-1708), 12.1 (1772-1958), 12.3 (1985-2053), 12.6 (2090-2202), 15.2 (2332-2391), 16.4 (2691-2816), 18 (3169-3253) · spec-autonomy 0.2 (42-64), 5.6 (1209-1238) · spec-initiative 15 (1798-1815) · spec-missions 14 (1921-1939) · spec-recall 21 (1321-1335) · spec-watch 13 (917-935)

**Creates** `src/autonomy/label.ts` · `src/autonomy/kinds.ts` · `src/autonomy/grant.ts` · `src/autonomy/decide.ts` · `src/autonomy/digest.ts` · `src/autonomy/record.ts` · `src/autonomy/offer.ts` · `src/autonomy/effect.ts` · `src/autonomy/background.ts` · `src/autonomy/numbers.ts` · `src/autonomy/outcomes.ts` · `src/keeper/types.ts` · `src/keeper/holds.ts` · `src/doorbell/types.ts` · `src/sense/envelope.ts` · `src/llm/share.ts` · `test/autonomy-decide.test.ts` · `test/keeper-holds.test.ts` · `test/autonomy-digest.test.ts`

**Changes** `test/layering.test.ts`

**Produces**

```ts
export type Writer =   // 01-core 181
  | 'owner'
  | 'quail'
  | `mail:${string}`
  | `domain:${string}`
  | `message:${string}`
  | `event:${string}`
  | `site:${string}`
  | `app:${string}`
  | `mcp:${string}`
  | 'memory'
  | 'unknown';
export type DataKind = (typeof DATA_KINDS)[number];   // 01-core 211
export const DATA_KINDS = …;   // whole at 01-core 200-210
export type Holds = { readonly [K in DataKind]?: readonly string[] };   // 01-core 214
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export const OWNER_SAID: Label = { writers: ['owner'], holds: {} };   // 01-core 223
export const QUAIL_SAID: Label = { writers: ['quail'], holds: {} };   // 01-core 224
export const UNLABELLED: Label = { writers: ['unknown'], holds: { other: [] } };   // 01-core 226
export const MOST_WRITERS = 24;   // 01-core 229
export const kindsIn = (l: Label): DataKind[] => …;   // 01-core 232
export function joinTwo(a: Label, b: Label): Label;   // 01-core 235
export function join(first: Label, ...more: readonly Label[]): Label;   // 01-core 246
export const others = (l: Label): Writer[] => …;   // 01-core 253
export const unseenBy = (l: Label, people: readonly string[]): DataKind[] => …;   // 01-core 256
export function parseLabel(text: string | null | undefined): Label;   // 01-core 264
export type Tier = 'undo' | 'hold' | 'ask';   // 01-core 416
export interface KindSpec { tier: Tier; inChats: boolean; perDay: number; words: string; makes?: true; asks?: string; }   // 01-core 418
export const KINDS = …;   // with perDay: 20 for mail.file and mail.label, whole at 01-core 433-469
export type Kind = keyof typeof KINDS;   // 01-core 471
export const specOf = (kind: string): KindSpec | undefined => …;   // 01-core 474
export interface Grant {   // 01-core 513
  readonly id: number;
  readonly kind: string;
  readonly scope: string;
  readonly from: 'anyone' | readonly Writer[];
  readonly mayTell: readonly DataKind[];
  readonly mission: string | null;
  readonly perDay: number;
  readonly expires: number;
}
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;   // 01-core 529
export const TELLABLE: readonly DataKind[] = ['calendar'];   // 01-core 535
export interface Call {   // 01-core 548
  readonly kind: string;
  readonly scope: string;
  readonly recipients: readonly string[];
  readonly control: Label;
  readonly content: Label;
  readonly mission: string | null;
}
export interface World {   // 01-core 561
  readonly now: number;
  readonly running: boolean;
  readonly grants: readonly Grant[];
  used(grant: number): number;
  readonly usedAll: number;
  readonly perDay: number;
  stopped(kind: string, scope: string): boolean;
  trusted(grant: number): boolean;
  readonly holdMs: { readonly trial: number; readonly trusted: number };
}
export type Rule = | 'unknown-kind' | 'always-asks' | 'paused' | 'no-grant' | 'writers' | 'tells' | 'stopped' | 'limit' | 'day-limit';   // 01-core 578
export type Decision = | { do: 'run'; grant: number } | { do: 'hold'; grant: number; ms: number } | { do: 'ask'; rule: Rule; why: string };   // 01-core 589
export function decide(c: Call, w: World): Decision;   // 01-core 638
export function lookupProblem(read: Label, words: string, shared: readonly DataKind[]): string | undefined;   // 01-core 667
export const yours = (k: DataKind): string => …;   // 01-core 618
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };   // 01-core 693
export function canonical(v: Json): string;   // 01-core 696
export const digestOf = (e: Shown): string => …;   // 01-core 719
export function keyOf(cause: string, e: Pick<Shown, 'kind' | 'scope' | 'recipients'>, digest: string, nth: number): string;   // 01-core 728
export const keyAfter = (key: string, why: 'edit' | 'again', digest: string): string => …;   // 01-core 739
export const RECORD = …;   // with back: 3, of: 10 and without undoneMs, whole at 01-core 750-759
export interface Tally { readonly times: number; readonly days: number; }   // 01-core 761
export const enough = (t: Tally, needed: Tally): boolean => …;   // 01-core 766
export function endsGrant(o: { wrong: boolean; unknownInARow: number }): string | undefined;   // 01-core 772, changed: spec-autonomy A3
export type GrantDraft = Omit<Grant, 'id'>;   // 01-core 786
export function offerFor(c: Call, now: number): GrantDraft | undefined;   // 01-core 796
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
export interface EffectDraft {   // 01-core 846, changed: spec-autonomy A1, A9
  kind: string;
  scope: string;
  recipients: readonly string[];
  shown: EffectShown;
  until?: number;
  content?: Label;
  notBefore?: number;
  asks?: string;
}
export type Origin = 'chat' | 'initiative' | 'mission' | 'recall' | 'demonstration' | 'live' | 'tidy';   // 01-core 860
export type EffectState =   // 01-core 862
  | 'waiting'
  | 'held'
  | 'sending'
  | 'done'
  | 'failed'
  | 'unknown'
  | 'declined'
  | 'edited'
  | 'stopped'
  | 'expired'
  | 'undone';
export interface Receipt { text: string; ref?: Json; }   // 01-core 875
export interface EffectRow … ;   // 33 lines, plus notBefore, whole at 01-core 883-916
export class NotDone extends Error {}   // 01-core 919
export interface Performer {   // 01-core 922, changed: spec-watch X3
  stale?(e: EffectRow): string | undefined;
  wait?(e: EffectRow, now: number): string | undefined;
  takes?(e: EffectRow): { ms: number; screen?: true };
  act(e: EffectRow, o: { signal: AbortSignal; now: number }): Promise<Receipt>;
  look(e: EffectRow): Promise<Receipt | 'no' | 'unsure'>;
  undo?(e: EffectRow): Promise<'undone' | 'changed'>;
  inside?(e: EffectRow): Receipt;
  settled?(e: EffectRow, happened: boolean): Receipt | undefined;
}
export type Purpose = 'initiative' | 'mission' | 'research' | 'demonstration' | 'tidy' | 'draft';   // 01-core 1374, changed: spec-recall 21
export interface Piece { heading: string; text: string; label: Label; }   // 01-core 1377
export interface LeftOut { kind: DataKind; count: number; }   // 01-core 1384
export interface BackgroundRun {   // 01-core 1390
  id: string;
  purpose: Purpose;
  job?: number;
  ref: string;
  cause: string;
  mission?: string;
  model?: 'assistant' | 'chat';
  asked?: true;
  folder?: string;
  pieces: readonly Piece[];
  ownWords: string;
  check?(d: EffectDraft): { refuse: string } | { ask: string } | undefined;
}
export interface Finished { outcome: 'done' | 'more' | 'waiting' | 'blocked'; why?: string; picks: readonly string[]; }   // 01-core 1416
export interface RunEnd {   // 01-core 1424, changed: spec-missions 14
  state: 'done' | 'failed' | 'stopped';
  said: string;
  finished?: Finished;
  label: Label;
  leftOut: readonly LeftOut[];
  effects: readonly number[];
  turnedAway: number;
  usd: number;
  problem?: string;
  outage?: true;
}
export type DraftIntent = 'yes' | 'no' | 'thanks' | 'ask_for_time' | 'offer_times' | 'received' | 'follow_up';   // 01-core 1439
export interface BackgroundHost {   // 01-core 1442
  readonly run: BackgroundRun;
  readonly since: number;
  finish(said: string, as?: Finished): void;
  draft(o: {
    thread: string;
    intent: DraftIntent;
    when?: readonly string[];
    note?: { text: string; label: Label };
  }): Promise<{ id: number; text: string; label: Label } | { problem: string }>;
  read?(o: { urls: readonly string[]; question: string }): Promise<Piece[] | { problem: string }>;
}
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
export interface Outcome {   // 01-core 2745
  readonly name: 'day' | 'mail';
  readonly asks: string;
  readonly sources: readonly SourceName[];
  readonly shows: readonly DataKind[];
  readonly starters: readonly string[];
}
export const OUTCOMES: readonly Outcome[] = …;   // whole at 01-core 2755-2770
export interface SetUp {   // 01-core 2773
  readonly model: { readonly name: string; readonly hosted: boolean };
  readonly shared: readonly DataKind[];
  readonly on: readonly SourceName[];
  readonly broken: { readonly [K in SourceName]?: string };
}
export function missing(o: Outcome, s: SetUp): string | undefined;   // 01-core 2783
export type SourceName =   // 01-core 1781
  | 'calendar'
  | 'reminders'
  | 'mail'
  | 'messages'
  | 'contacts'
  | 'apps'
  | 'screen'
  | 'weather'
  | 'pages'
  | 'schedules'
  | 'quail';
export interface NewItem {   // 01-core 1797
  source: SourceName;
  external: string;
  rev?: string;
  kind: string;
  at: number;
  who?: Writer;
  thread?: string;
  title: string;
  body?: string;
  data?: Json;
  label: Label;
}
export interface InboxItem extends NewItem { id: number; got: number; }   // 01-core 1814
export const isOld = (i: Pick<InboxItem, 'at' | 'got'>): boolean => …;   // 01-core 1819
export interface SourceHealth { state: 'starting' | 'ok' | 'limited' | 'denied' | 'offline' | 'failed'; said?: string; }   // 01-core 1821
export interface Source {   // 01-core 1828
  readonly name: SourceName;
  readonly holds: readonly DataKind[];
  open(o: { cursor?: Json; write: Write; health(h: SourceHealth): void; signal: AbortSignal }): Promise<void>;
  look?(): void;
}
export type Write = (items: readonly NewItem[], cursor?: Json) => void;   // 01-core 1840
export type Match =   // 01-core 1843
  | { is: 'reply'; messageIds: readonly string[]; thread?: string }
  | { is: 'from'; source: SourceName; who: Writer }
  | { is: 'changed'; source: SourceName; external: string }
  | { is: 'effect'; id: number }
  | { is: 'question'; id: number }
  | { is: 'time' };
export interface NewWait { runner: RunnerName; ref: string; match: Match; since: number; until: number; group?: string; }   // 01-core 1851
export type RunnerName = 'initiative' | 'nudges' | 'missions' | 'recall' | 'demonstration' | 'taught' | 'tidy';   // 01-core 1861
export interface Job {   // 01-core 1863
  id: number;
  runner: RunnerName;
  ref: string;
  woke: readonly InboxItem[];
  cause: string;
  tries: number;
  who?: 'owner' | 'person';
  before: readonly Piece[];
}
export type Wake = (job: { ref: string; inbox?: number; due?: number; who?: 'owner' | 'person' }) => void;   // 01-core 1879
export interface Runner {   // 01-core 1882
  readonly name: RunnerName;
  on(): boolean;
  readonly usesModel: boolean;
  since?(): number;
  onInbox?(items: readonly InboxItem[], wake: Wake): void;
  due?(now: number): readonly string[];
  run(job: Job, o: { signal: AbortSignal }): Promise<string>;
}
export interface Presence { state: 'typing' | 'pause' | 'away' | 'locked'; since: number; back?: number; }   // 01-core 1904
export type KeeperState = 'off' | 'starting' | 'working' | 'paused' | 'elsewhere';   // 01-core 1910
export interface Lock { release(): void; }   // 01-core 1912
export interface KeeperParts {   // 01-core 1917
  now(): number;
  after(ms: number, fn: () => void): () => void;
  lock(): Lock | undefined;
  sources: readonly Source[];
  runners: readonly Runner[];
  idleMs(): number;
  presence(): Presence | undefined;
  doorbell?: Doorbell;
  room(): number;
  changed(): void;
  notify(n: AssistantNotice): void;
  log(line: string): void;
}
export interface Keeper {   // 01-core 1938
  start(): void;
  stop(): Promise<void>;
  poke(why: 'row' | 'setting' | 'resume' | 'woke'): void;
  readonly state: KeeperState;
}
export type AssistantNotice =   // 01-core 1948
  | { what: 'waiting'; count: number; title?: string }
  | { what: 'held'; effect: number; due: number; title?: string; again?: true; screen?: true }
  | { what: 'unknown'; effect: number; title?: string }
  | { what: 'source'; source: SourceName }
  | { what: 'nudge'; nudge: number; kind: string; title: string; text: string; more?: number }
  | { what: 'digest'; digest: number; count: number; events: boolean }
  | { what: 'mission'; id: number; came: 'done' | 'back'; title?: string };
export function holdNow(due: number, now: number, phone: boolean, p?: Presence): 'wait' | 'again' | 'go';   // 01-core 2026
export interface Posted {   // 01-core 2100
  name: string;
  what: 'waiting' | 'held' | 'question' | 'told';
  shown: EffectShown;
  why?: string;
  because: readonly string[];
  due?: number;
  until: number;
  ring?: number;
  choices?: readonly string[];
  nonce?: string;
}
export type PhoneAnswer =   // 01-core 2121
  | { say: 'pause' }
  | { name: string; say: 'no' | 'stop' }
  | { name: string; say: 'yes'; signed: unknown }
  | { name: string; say: 'reply'; text: string; signed: unknown };
export interface Doorbell { post(cards: readonly Posted[]): void; readonly reaches: boolean; stop(): Promise<void>; }   // 01-core 2132
export const signedText = (p: Pick<Posted, 'name' | 'nonce'>, say: 'yes' | 'reply', text = ''): string => …;   // 01-core 2141
export type ToSense = { v: 1; id: number; do: string; with: Json };   // 01-core 2338
export type FromSense =   // 01-core 2339
  | { v: 1; id: number; ok: true; result: Json }
  | { v: 1; id: number; ok: false; error: { code: SenseErrorCode; text: string } }
  | { v: 1; on: 'hello'; data: { job: SenseJob; build: string; own: boolean } }
  | { v: 1; on: 'alive' }
  | { v: 1; on: 'health'; data: { state: PermissionState; said: string } }
  | { v: 1; on: string; seq: number; at: number; data: Json };
export type SenseJob = 'calendar' | 'messages' | 'contacts' | 'apps' | 'screen' | 'demo';   // 01-core 2347, changed: spec-recall 21
export type SenseErrorCode = 'denied' | 'limited' | 'missing' | 'busy' | 'bad' | 'failed';   // 01-core 2348
export type PermissionName =   // 01-core 2349
  | 'fullDisk'
  | 'calendar'
  | 'reminders'
  | 'contacts'
  | 'screen'
  | 'accessibility'
  | 'inputMonitoring'
  | 'microphone'
  | 'callAudio';
export type PermissionState = 'ok' | 'denied' | 'limited' | 'notAsked' | 'unknown';   // 01-core 2359
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export const GATED_IN_CHATS: readonly DataKind[] = [ 'calendar', 'mail', 'messages', 'screenText', 'screenImages', 'audio', ];   // 01-core 1661
export function keptBack(here: boolean, c: Carried): DataKind[];   // 01-core 1671
export interface FileShown { name: string; path: string; size: number; sha256: string; start?: string }   // src/autonomy/effect.ts, autonomy3/effect.ts:17
export const asksAbout = (o: { runs: number; back: number }): boolean => …;   // src/autonomy/record.ts, autonomy3/record.ts:40
```

**What to do**

- Copy the code of the core as it stands: it was run as `core-final/kernel.test.mjs`. For effect.ts, kinds.ts and record.ts take the copies in `autonomy3/`, which have A1, A3, A5, A8 and A9 in them; its offer.ts is A1's (the item). **Then put in what the specs asked for afterwards**, so no later item changes these files: `EffectDraft.asks?`, `EffectDraft.notBefore?`, `EffectShown.files?` (A1, A8, A9); `endsGrant({ wrong, unknownInARow })` with `RECORD.back` and `of` (A3); `mail.file` and `mail.label` with `perDay: 20` (A5); `RunEnd.turnedAway: number` (missions 14); `Performer.settled?(e: EffectRow, happened: boolean): Receipt | undefined` (watch X3); `NUMBERS.nudges = { day: 6 }` without `serious` (initiative 15.1) and `NUMBERS.setLateMs` (A9); `Purpose` without `'recall'` (recall 21.3); `SenseJob` without `'vault'` and `'call'`.
- src/keeper/types.ts, src/doorbell/types.ts, src/sense/envelope.ts and src/llm/share.ts are here and not in items 6, 8, 12 and 13, because the pure files import their types.
- test/layering.test.ts gets all eight cases of core 2 and one line for each folder of the plan (`src/initiative`, `src/missions`, `src/recall`, `src/live`, `src/teach`, `src/mail`). A rule about a folder that isn't there yet passes. The exact list of files in src/interaction/slash stays as it is.

**Tests**

- test/autonomy-decide.test.ts: port of kernel.test.mjs, I3 (200,000 random cases), I5, I11, and one case for each row of the table in core 4.2.
- test/autonomy-digest.test.ts: the same draft gives the same digest under `LC_ALL=de_DE.UTF-8` and two `TZ`s; `keyOf` for a kind with `makes` counts.
- test/keeper-holds.test.ts: port; each branch of `holdNow`.

**Accepted** Nothing the owner can see. `node core-final/mutants.mjs` against these files: a test fails for each condition it takes out.

**The reviewer asks** Does any change made for the specs turn an "ask" into a "run" or a "hold"?

#### IE1. Lasting names for events

Initiative · wave 1 · not security-sensitive · needs nothing

**Read** spec-initiative 3.1 (254-413)

**Creates** `test/calendar-names.test.ts`

**Changes** `src/calendar.ts` · `src/apple.ts` · `test/calendar.test.ts`

**Produces**

```ts
export function namesOf(events: readonly Occurrence[]): string[];   // spec-initiative 379
Occurrence gains `uid: string` and `date?: string`; readAgenda(range: Range, limit: { timeout: number; signal?: AbortSignal }): Promise<ReadAgenda> is exported   // src/calendar.ts
osascript(script: string, o?: { timeout?: number; args?: string[]; signal?: AbortSignal }): Promise<string> and allDayEnd(event: CalendarEvent): Date are exported   // for A2
```

**Tests**

- a date whose place alone changed; a sure and a not-sure move; one uid in two calendars.

**Accepted** The daily opening and `reminders` list events as before.

### Wave 2: MCP servers have their own sandbox

Ends with: The owner's MCP servers run without quail's macOS permissions. The new settings are in `quail config`, all off. The database has the new tables, empty.

#### C2a. MCP servers without Quail's permissions, in a sandbox of their own

Core · wave 2 · **security-sensitive** · needs C1a

**Read** 01-core 15.3 (2392-2444), 15.4 (2445-2457), 23 (3397-3410)

**Creates** `native/quail-disclaim.c` · `scripts/sense-build.mjs` · `test/mcp-stdio.test.ts`

**Changes** `src/sandbox.ts` · `src/mcp/stdio.ts` · `src/mcp/transport.ts` · `src/config/envvars.ts` · `src/config/mcpedit.ts` · `src/doctor/mcp.ts` · `scripts/build.mjs` · `scripts/desktop-build.mjs` · `scripts/desktop-package.mjs` · `test/sandbox.test.ts` · `test/desktop-package.test.ts`

**Consumes**

```ts
// from C1a
export const PRIVATE_LIBRARY: readonly { path: string; holds: string }[];   // src/privatepaths.ts, the table of core 13; imports nothing
export const mailPasswordPath: () => string;   // <configDir>/mail-password
export const epochPath: () => string;   // src/paths.ts: <configDir>/assistant-<dbName()>.json
export const stateDir = (): string => …;   // 01-core 1970
```

**Produces**

```ts
spawnGuarded(command, args, { …, ownPermissions: true })   // src/sandbox.ts:440 gains one option: the launcher goes in front
export function mcpProfile(): string;   // src/sandbox.ts
McpServerConfig gains `permissions?: 'quail'` and `sandbox?: boolean`   // src/mcp/transport.ts
```

**What to do**

- scripts/sense-build.mjs is made here and compiles only the launcher with `cc`; C12a adds the Swift helper to the same script. The C source is in core 15.3, whole.
- Order on the command line: `/usr/bin/sandbox-exec -p <profile> quail-disclaim <command> …`. No launcher: the server isn't started, with the sentence of 15.3.
- The two keys of `[mcp.servers.<name>]` go into `SERVER_SETTINGS` (src/config/envvars.ts:18), `mcpServerProblem` and README (the lead).

**Tests**

- test/mcp-stdio.test.ts: a fake server that reads `mail-password` and writes in `<dataDir>`, itself and through `sh`, is refused; with `sandbox = false` it isn't. A launcher that exits 126 gives the sentence and starts nothing.
- `quail doctor` lists each server with `sandbox = false`.

**Accepted** The owner's MCP servers work as before. One that starts a browser says `${name} stopped as it started. If it starts a browser, set sandbox = false for it.`

**Gate** Lead: start each MCP server the owner uses once in a build of the app and in the terminal, and call one tool of each (core 23, last question). Owner: answer what macOS asks in a server's own name; set `sandbox = false` for a server that starts a browser, such as Playwright or Chrome DevTools; decide whether MCP servers may install programs into folders on PATH, which as built they can't without `sandbox = false`.

**The reviewer asks** Is any server started without the launcher or the profile, on any path (reload, plugin servers, `quail mcp test`)?

#### C3a. The assistant's tables, and one lock for the whole Mac

Core · wave 2 · **security-sensitive** · needs C1a, C2c

**Read** 01-core 5.2 (971-996), 11 (1746-1769), 12.2 (1959-1984), 17.1 (2891-3071), 17.2 (3072-3168) · spec-autonomy 0.2 (42-64), 4.3 (715-749), 5.3 (838-900) · spec-recall 21 (1321-1335)

**Creates** `src/store/assistant.ts` · `src/store/oslock.ts` · `src/autonomy/state.ts` · `src/keeper/lockpath.ts` · `test/store-assistant.test.ts` · `test/keeper-lock.test.ts` · `test/autonomy-moves.test.ts`

**Changes** `src/store/db.ts` · `src/schedule/files.ts` · `test/layering.test.ts`

**Consumes**

```ts
// from C1a
export const dbName = (): string;   // 01-core 1972
export const stateDir = (): string => …;   // 01-core 1970
export const epochPath: () => string;   // src/paths.ts: <configDir>/assistant-<dbName()>.json
// from C2c
interface EffectDraft   // 01-core 846-858
interface EffectRow   // 01-core 883-916
type EffectState   // 01-core 862-873
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export function parseLabel(text: string | null | undefined): Label;   // 01-core 264
interface Grant   // 01-core 513-526
interface World   // 01-core 561-576
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;   // 01-core 529
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
type Match   // 01-core 1843-1849
export interface NewWait { runner: RunnerName; ref: string; match: Match; since: number; until: number; group?: string; }   // 01-core 1851
export interface InboxItem extends NewItem { id: number; got: number; }   // 01-core 1814
interface Job   // 01-core 1863-1877
export interface Lock { release(): void; }   // 01-core 1912
export type RunnerName = 'initiative' | 'nudges' | 'missions' | 'recall' | 'demonstration' | 'taught' | 'tidy';   // 01-core 1861
export type Origin = 'chat' | 'initiative' | 'mission' | 'recall' | 'demonstration' | 'live' | 'tidy';   // 01-core 860
```

**Produces**

```ts
export const YES: string;   // SQL or text, whole at 01-core 3077
export const CLAIM: string;   // SQL or text, whole at 01-core 3081
export const END: string;   // SQL or text, whole at 01-core 3086
export const USED: string;   // SQL or text, whole at 01-core 3089
export const STOPPED: string;   // SQL or text, whole at 01-core 3093
export const TALLY: string;   // SQL or text, whole at 01-core 3096
export const EARLIER: string;   // SQL or text, whole at 01-core 3107
export const HOLD_AGAIN: string;   // SQL or text, whole at 01-core 3117
export const WITHDRAW: string;   // SQL or text, whole at 01-core 3123
export const CURSORS_OFF: string;   // SQL or text, whole at 01-core 3127
export const CURSOR_ON: string;   // SQL or text, whole at 01-core 3128
export const WAKE: string;   // SQL or text, whole at 01-core 3131
export const DUE_JOB: string;   // SQL or text, whole at 01-core 3139
export const NEXT_JOB: string;   // SQL or text, whole at 01-core 3144
export const CUT_OFF: string;   // SQL or text, whole at 01-core 3154
export const TODOS_FOR_CHAT: string;   // SQL or text, whole at 01-core 3160
export const END_GRANTS: string;   // SQL or text, whole at spec-autonomy 884
export interface AssistantState { running: boolean; paused?: { since: number; until?: number }; replaced?: number }   // 01-core 1749
export function readState(): AssistantState;   // 01-core 1750
export function onState(fn: (s: AssistantState) => void): () => void;   // 01-core 1752
export const keeperLockPath = (): string;   // 01-core 1974
export function takeLock(path: string, waitMs: number): Lock | undefined;   // 01-core 1976
export function isLocked(path: string): boolean;   // 01-core 1977
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
export const ASSISTANT_SCHEMA: string;   // core 17.1, with offer_answers and seen of spec-autonomy 5.3
export function wake(runner: RunnerName, ref: string, o: { due: number; who?: 'owner' | 'person'; inbox?: number }): void;
export function withdraw(effect: number, why: string): boolean;
export function worldNow(now: number, model?: string): World;   // without the model nothing is trusted, so every hold is the long one
export function readGrants(now: number): Grant[];
export function ofLiveMission(inbox: number): boolean;   // false until M1b
export function proposeRow(d: EffectDraft, o: NewEffect, now?: number): EffectRow;   // src/store/assistant.ts; NewEffect also has `tool` and `args`, and for a held row `due` and `by`
export const readEffect = (id: number): EffectRow | undefined => …;
export function addGrant(d: GrantDraft, o: { said: string; on: 'desktop' | 'terminal'; now: number }): number;   // throws while a live yes has the same kind, place and mission
export function startRunning(now: number): void; export function stopRunning(now: number, until?: number): boolean;   // false when quail was never started
export function endPause(now: number): boolean;   // for the keeper: a pause whose time is over
export function noteEffect(id: number, now: number): void;   // the inbox row that says what became of an effect
export function addToInbox(item: NewItem, got: number): boolean;
export const parseEffect, parseGrant, parseInbox, parseWait, parseJob, parseSource, parseRun, parseQuestion, parseDraft;   // undefined: the row can't be read
```

**What to do**

- From C2c: a row in `FUNCTION_ONLY_FROM` (test/layering.test.ts) for each statement or function that adds a grant or writes
  `running`, with who may load it. A row whose name is an SQL parameter isn't seen, so give such a function a name of its own.
- `ASSISTANT_SCHEMA` runs after `IMAGES_SCHEMA` in `initSchema`. In the same landing: `effects.not_before INTEGER` (A9), the tables `offer_answers` and `seen`, `sessions.label`, `sessions.purpose`, `todos.label`, `todos.effect` by `addColumn`, `PRAGMA secure_delete = ON` in `getDb()`, and the comment about `synchronous` that is wrong today.
- `YES` sets `due = max(:now, coalesce(not_before, :now))` (A9). `CLAIM` that changes nothing for a row past `expires` lets the caller write `expired` (A2). `effects_frozen` names `not_before` too.
- `END_GRANTS` (spec-autonomy 5.3) is here and not with A1's statements, because C4 is in A1's wave and needs it. No table and no column for spot checks (A4).
- Every column of JSON is read with zod in this one module; what can't be read gives the safe answer of core 17.1.
- `takeLock` moves out of src/schedule/files.ts:89 to src/store/oslock.ts and schedules import it from there. No behaviour of schedules changes.

**Tests**

- test/store-assistant.test.ts: I6, I10, each statement on a real file, and `EXPLAIN QUERY PLAN` names an index for each; damaged JSON in each column (I5).
- test/autonomy-moves.test.ts: every pair of states against `effects_moves`; an update of each frozen column aborts.
- test/keeper-lock.test.ts: port of locks.mjs, I15, with two child processes; one killed with SIGKILL is replaced.

**Accepted** Nothing the owner can see. Their database opens as before, with the new tables empty.

**The reviewer asks** The order of `initSchema` on the owner's real file: does an old quail still open it afterwards?

#### C6a. The settings

Core · wave 2 · not security-sensitive · needs C2c

**Read** 01-core 10.1 (1598-1602), 18 (3169-3253) · spec-initiative 11.6 (1705-1715)

**Changes** `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `src/config/check.ts` · `src/schedule/room.ts` · `src/doctor/index.ts` · `test/config-template.test.ts` · `test/configfields.test.ts` · `test/configcheck.test.ts`

**Consumes**

```ts
// from C2c
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
export type DataKind = (typeof DATA_KINDS)[number];   // 01-core 211
```

**Produces**

```ts
Config.models.assistant: string
Config.assistant: { on, initiative, quietHours, digests, spendPerDay, noticeDetails, phone, openAtLogin, travelBy: 'off' | 'car' | 'bike' | 'foot', travelFrom }
Config.sources: { calendar, reminders, mail }; Config.share: { calendar, mail }; Config.mail: { address, user, imap, smtp, trust }
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
export function quietAt(c: Config, now: number): boolean; export function digestTimes(c: Config): readonly string[];
```

**What to do**

- `travelBy` and `travelFrom` land here with the rest, so src/config/* has one owner in the first release. Core 18 wants a key to come with its feature: these two are the one exception, and `quail doctor` says nothing about them until G is there. Keys of missions, recall, live voice and watch-me-once come with their items.
- A `quietHours` or `digests` that can't be read is an issue in `quail doctor`, and the default holds. A project's settings file can set none of these.

**Tests**

- every key in `Config`, `DEFAULTS`, `CONFIG_FIELDS`, `RANGES` and the template; `quietAt` over midnight and over a change of clocks.

**Accepted** `quail config` and the Settings page show the new keys, everything off, each with a sentence that says what it does.

#### IA. The pure heart: what is worth saying, when, and how loud

Initiative · wave 2 · not security-sensitive · needs C2c

**Read** spec-initiative 2.1 (201-223), 4.2 (500-647), 4.3 (648-660), 4.5 (678-740), 4.6 (741-804), 7 (1165-1286)

**Creates** `src/initiative/kinds.ts` · `src/initiative/when.ts` · `src/initiative/moment.ts` · `src/initiative/gate.ts` · `src/initiative/whose.ts` · `src/initiative/weigh.ts` · `src/initiative/why.ts` · `test/initiative-when.test.ts` · `test/initiative-moment.test.ts` · `test/initiative-gate.test.ts` · `test/initiative-whose.test.ts` · `test/initiative-why.test.ts`

**Consumes**

```ts
// from C2c
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
export interface Presence { state: 'typing' | 'pause' | 'away' | 'locked'; since: number; back?: number; }   // 01-core 1904
type AssistantNotice   // 01-core 1948-1956
type Writer   // 01-core 181-197
```

**Produces**

```ts
export const NUDGE_KINDS = …;   // whole at spec-initiative 205-215
export type NudgeKind = keyof typeof NUDGE_KINDS;   // spec-initiative 216
export const MODEL_KINDS = ['reply', 'date', 'money', 'want', 'news'] as const;   // spec-initiative 218
export const CHANNELS = ['silent', 'digest', 'break', 'now'] as const;   // spec-initiative 514
export type Channel = (typeof CHANNELS)[number];   // spec-initiative 515
export type Loss = 'nothing' | 'small' | 'real' | 'serious';   // spec-initiative 517
export type Fades = 'minutes' | 'hours' | 'days';   // spec-initiative 519
export type Welcome = 'unlikely' | 'maybe' | 'likely' | 'sure';   // spec-initiative 521
export interface Weighed {   // spec-initiative 546
  readonly glad: number;
  readonly loss: Loss;
  readonly fades: Fades;
  readonly at: number;
  readonly by?: number;
  readonly most: Channel;
  readonly least: Channel;
  readonly pressing: boolean;
}
export interface Moment {   // spec-initiative 564
  readonly now: number;
  readonly digestAt: number;
  readonly quietUntil?: number;
  readonly meetingUntil?: number;
  readonly told: readonly number[];
  readonly perDay: number;
}
export interface Choice {   // spec-initiative 576
  channel: Channel;
  because: 'worth' | 'quiet-hours' | 'day-limit' | 'held-down' | 'asked';
  worth: Record<Channel, number>;
}
export const quieter = (a: Channel, b: Channel): Channel => …;   // spec-initiative 585
export function gladOf(said: Welcome, start: number): number;   // spec-initiative 588
export const doseOf = (told: readonly number[], now: number): number => …;   // spec-initiative 594
export function worthOf(w: Weighed, m: Moment, channel: Channel): number;   // spec-initiative 598
export function channelFor(w: Weighed, m: Moment): Choice;   // spec-initiative 609
export const PAUSE_AFTER = 15_000;   // spec-initiative 687
export const AWAY_AFTER = 5 * MINUTE;   // spec-initiative 688
export function presenceStep(was: Presence | undefined, idleMs: number, locked: boolean, now: number): Presence;   // spec-initiative 691
export interface Between { now: number; presence?: Presence; inMeeting: boolean; meetingOver?: number; since: number; }   // spec-initiative 703
export function atBreak(s: Between): boolean;   // spec-initiative 714
export function leaveAt(start: number, wayMs: number): { leave: number; tell: number };   // spec-initiative 727
export type Asks =   // spec-initiative 751
  | { what: 'held'; stage: 'trial' | 'trusted'; screen?: true }
  | { what: 'nudge'; channel: 'now' | 'break'; pressing?: true; asked?: true }
  | { what: 'unknown' | 'waiting' | 'source' | 'mission' | 'digest' };
export type Way = 'sound' | 'silent' | 'bar' | 'summary' | 'wait';   // spec-initiative 762
export function wayOf(a: Asks, m: Moment, between: boolean): Way;   // spec-initiative 765
export const counts = (a: Asks, way: Way): boolean => …;   // spec-initiative 781
export const wish = …;   // whole at spec-initiative 1179-1188
export interface Sender { address: string; name?: string; proven: boolean; known: boolean; }   // spec-initiative 1216
export type Fit = 'sure' | 'name' | 'no';   // spec-initiative 1228
export function fitOf(who: string, s: Sender): Fit;   // spec-initiative 1237
export type WishChannel = 'digest' | 'break' | 'now';   // spec-initiative 1250
export function wishMay(channel: WishChannel, fit: Fit, s: Sender, o: { told: boolean; woken: number }): { most: WishChannel; pressing: boolean };   // spec-initiative 1256
export function weigh(n: Row, f: Facts): WeighedRow;   // src/initiative/weigh.ts: comes before channelFor
export const reasonOf = (w: WeighedRow, c: Choice): Reason => …;   // src/initiative/weigh.ts: what a nudge keeps as `because`
export function toneFor(tones: readonly Tone[], kind: NudgeKind, person: Writer | undefined): Tone['say'] | undefined;   // src/initiative/weigh.ts
export function whyWords(n: Explained, f: WhyFacts): string[];   // src/initiative/why.ts
```

**What to do**

- Port from initiative-rev/. Pure files that import types only and each other; `initiative-learn` stays in the probe.

**Tests**

- port of rev.test.mjs: the bounds with a limit of 0 to 30, the table of 4.2 as a snapshot, six a day from five features at once, who meets a wish.

**Accepted** Nothing the owner can see.

### Wave 3: Mail can be set up

Ends with: `quail mail setup` checks an account both ways and `quail mail remove` leaves nothing behind. Conversations carry a label. An effect can be run, looked at and undone from a test, and survives a kill.

#### C3b. Labels: what a conversation has read decides what may leave it

Core · wave 3 · **security-sensitive** · needs C3a

**Read** 01-core 3.2 (278-332), 3.3 (333-357), 3.4 (358-409), 8 (1345-1365), 17.2 (3072-3168)

**Creates** `src/agent/labels.ts` · `test/chat-taint.test.ts` · `test/todos-context.test.ts`

**Changes** `src/agent/toolrunner.ts` · `src/agent/egresspolicy.ts` · `src/agent/session.ts` · `src/agent/savedcopy.ts` · `src/interaction/lifecycle.ts` · `src/modes/index.ts` · `src/tools/registry.ts` · `src/tools/personal.ts` · `src/today.ts`

**Consumes**

```ts
// from C2c
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export function joinTwo(a: Label, b: Label): Label;   // 01-core 235
export function join(first: Label, ...more: readonly Label[]): Label;   // 01-core 246
export const UNLABELLED: Label = { writers: ['unknown'], holds: { other: [] } };   // 01-core 226
export const OWNER_SAID: Label = { writers: ['owner'], holds: {} };   // 01-core 223
export const kindsIn = (l: Label): DataKind[] => …;   // 01-core 232
export function lookupProblem(read: Label, words: string, shared: readonly DataKind[]): string | undefined;   // 01-core 667
export const yours = (k: DataKind): string => …;   // 01-core 618
export const GATED_IN_CHATS: readonly DataKind[] = [ 'calendar', 'mail', 'messages', 'screenText', 'screenImages', 'audio', ];   // 01-core 1661
export function parseLabel(text: string | null | undefined): Label;   // 01-core 264
// from C3a
export const TODOS_FOR_CHAT: string;   // SQL or text, whole at 01-core 3160
```

**Produces**

```ts
export class LabelGuard {   // 01-core 337
  get label(): Label;                 // QUAIL_SAID in a new conversation
  note(l: Label): void;
  get toSave(): string;               // sessions.label
  resume(saved: string | null | undefined, hasMessages: boolean): void;
  reset(): void;
}
export interface Outgoing { known: boolean; words: string; }   // 01-core 370
export function privateTaint(read: Label, out: Outgoing, shared: readonly DataKind[]): string | undefined;   // 01-core 385
ToolDef.brings?: (args) => Label; ToolResult.brings?: Label   // src/tools/registry.ts
EgressPolicy.outTaint(out: Outgoing): string | undefined   // src/agent/egresspolicy.ts, in place of egressTaint() in callEgress, offline, checkRun and the status line
Session.labels: LabelGuard   // made and carried wherever Session.egress is
```

**What to do**

- The seven places of `Session.egress` in core 3.3, one by one: saved at session.ts:999, copied by `/fork`, read by `savedConversation`, kept on a mode switch, shared with a subagent, whole through compaction, `/rewind` and `/retry`.
- The to-dos in `<context>` and in the daily opening come from `TODOS_FOR_CHAT`; the rest are counted.

**Tests**

- test/chat-taint.test.ts: I24, with a made-up tool that brings `mail`: then `fetch_url`, `web_search`, an MCP call and a network command each ask, in auto mode, after Resume, a fork and a compaction. With only a calendar that is shared, a short search doesn't.
- test/todos-context.test.ts.

**Accepted** With the assistant off every chat behaves as today: test/fixtures/tool-treatment.json doesn't change.

**Gate** Owner: a to-do made from a mail is only counted in a chat's context and in the daily opening, and shown in full by the to-do list. Or shall it be named, so that every new chat then asks before anything leaves it? And their word to deploy `quail web` (`npm run deploy`): until then the labels of conversation summaries don't reach the server.

**The reviewer asks** Which place that makes or copies a Session has `egress` and not `labels`?

#### C4. One way to act: run, look, undo, and what happens after a crash

Core · wave 3 · **security-sensitive** · needs C3a

**Read** 01-core 5.2 (971-996), 5.3 (997-1034), 5.4 (1035-1049), 5.5 (1050-1068) · spec-autonomy 0.2 (42-64) · spec-initiative 15 (1798-1815)

**Creates** `src/autonomy/run.ts` · `src/autonomy/epoch.ts` · `src/autonomy/perform/index.ts` · `src/autonomy/perform/quail.ts` · `test/fakes/clock.ts` · `test/fakes/performers.ts` · `test/autonomy-run.test.ts` · `test/autonomy-crash.test.ts` · `test/autonomy-epoch.test.ts`

**Consumes**

```ts
// from C1a
export const epochPath: () => string;   // src/paths.ts: <configDir>/assistant-<dbName()>.json
// from C2c
interface EffectRow   // 01-core 883-916
interface Performer   // 01-core 922-945
export interface Receipt { text: string; ref?: Json; }   // 01-core 875
export class NotDone extends Error {}   // 01-core 919
export const digestOf = (e: Shown): string => …;   // 01-core 719
export type Kind = keyof typeof KINDS;   // 01-core 471
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
export function endsGrant(o: { wrong: boolean; unknownInARow: number }): string | undefined;   // 01-core 772, changed: spec-autonomy A3
// from C3a
export const CLAIM: string;   // SQL or text, whole at 01-core 3081
export const END: string;   // SQL or text, whole at 01-core 3086
export const HOLD_AGAIN: string;   // SQL or text, whole at 01-core 3117
export function readState(): AssistantState;   // 01-core 1750
export function withdraw(effect: number, why: string): boolean;
export function proposeRow(d: EffectDraft, o: NewEffect, now?: number): EffectRow;   // src/store/assistant.ts; NewEffect also has `tool` and `args`, and for a held row `due` and `by`
export const END_GRANTS: string;   // SQL or text, whole at spec-autonomy 884
```

**Produces**

```ts
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
export async function settleUnfinished(now: number): Promise<void>;   // 01-core 1003
export function waitsFor(e: EffectRow, now: number): string | undefined;   // src/autonomy/run.ts: Performer.wait, for the keeper
export function usesScreen(e: EffectRow): boolean;   // src/autonomy/run.ts: whether Performer.takes says `screen`, for the keeper
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
export function checkEpoch(): 'same' | 'new' | 'replaced'; export function noteSent(id: number): void;   // src/autonomy/epoch.ts
```

**What to do**

- `waitsFor` and `usesScreen` are in run.ts because only run.ts and desk.ts may load src/autonomy/perform (I2, checked by
  test/layering.test.ts), and the keeper needs both answers.
- The seven steps of 5.3 in their order. A held row past `expires` becomes `expired` when `CLAIM` changes nothing, and in `settleUnfinished` (A2).
- A second `unknown` in a row, found in step 6 or by `settleUnfinished`, runs `END_GRANTS` with what `endsGrant()` says (A3). An Undo ends nothing.
- `inside` for `todo.add`, `todo.done` and `memory.save`: the act and `done` in one `BEGIN IMMEDIATE`. `mission.start` gets no performer (missions 14).
- `kept/<effect id>` is made and named here, though the first user of it is A8a.

**Tests**

- test/autonomy-run.test.ts: I7 with a database that refuses writes, I9 (two texts, then an added Cc, then two reworded reminders), the limit of 60 s, each answer of `look()`.
- test/autonomy-crash.test.ts: port of crash.mjs, I8: SIGKILL in a child process before the claim, after it, after the act.
- test/autonomy-epoch.test.ts: I20, the four rows of 5.5.

**Accepted** Nothing the owner can see yet.

**The reviewer asks** What is left behind, and what does the row say, when the process dies on this line? Asked of every line of `runEffect`.

#### A1. Words and rules: times, sentences, places, what a standing yes covers, starters

Autonomy · wave 3 · **security-sensitive** · needs C3a, C6a

**Read** spec-autonomy 3.3 (362-383), 5.3 (838-900), 5.4 (901-988), 5.5 (989-1208), 5.6 (1209-1238), 6.4 (1284-1289) · 01-core 7.3 (1303-1344) · spec-missions 14 (1921-1939)

**Creates** `src/autonomy/said.ts` · `src/autonomy/chance.ts` · `src/autonomy/standing.ts` · `src/autonomy/cover.ts` · `src/autonomy/starters.ts` · `src/autonomy/words.ts` · `test/autonomy-said.test.ts` · `test/autonomy-standing.test.ts` · `test/autonomy-cover.test.ts` · `test/autonomy-chance.test.ts` · `test/store-autonomy.test.ts`

**Changes** `src/autonomy/offer.ts` · `src/autonomy/record.ts` · `src/store/assistant.ts`

**Consumes**

```ts
// from C2c
export type GrantDraft = Omit<Grant, 'id'>;   // 01-core 786
interface Grant   // 01-core 513-526
interface Call   // 01-core 548-558
export function decide(c: Call, w: World): Decision;   // 01-core 638
interface World   // 01-core 561-576
interface EffectRow   // 01-core 883-916
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
export type DataKind = (typeof DATA_KINDS)[number];   // 01-core 211
type Writer   // 01-core 181-197
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;   // 01-core 529
export const RECORD = …;   // with back: 3, of: 10 and without undoneMs, whole at 01-core 750-759
export interface Tally { readonly times: number; readonly days: number; }   // 01-core 761
export const KINDS = …;   // with perDay: 20 for mail.file and mail.label, whole at 01-core 433-469
export const OUTCOMES: readonly Outcome[] = …;   // whole at 01-core 2755-2770
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
// from C3a
export const TALLY: string;   // SQL or text, whole at 01-core 3096
```

**Produces**

```ts
export interface Span { readonly start: Date; readonly end: Date; readonly allDay: boolean; }   // spec-autonomy 306
export function untilOf(to: Span, old?: Span): number;   // spec-autonomy 324
export function widened(d: GrantDraft, live?: GrantDraft): GrantDraft;   // spec-autonomy 792
export const OFFERABLE: string;   // SQL or text, whole at spec-autonomy 867
export const ANSWERED: string;   // SQL or text, whole at spec-autonomy 876
export const HELD_TO_NEW: string;   // SQL or text, whole at spec-autonomy 887
export const TAKEN_BACK: string;   // SQL or text, whole at spec-autonomy 890
export const SEE: string;   // SQL or text, whole at spec-autonomy 895
export type Seen =   // spec-autonomy 721
  | {
      what: 'event';
      external: string;
      label: Label;
      data: {
        title: string;
        calendar: string;
        start: string;
        end: string;
        allDay: boolean;
        repeats: boolean;
        guests: number;
        canChange: boolean;
      };
    }
  | { what: 'reminder'; external: string; label: Label; data: { title: string; list: string; due: string | null } };
export function see(items: readonly Seen[], now: number): number[];   // spec-autonomy 740
export function seen(id: number, what: Seen['what']): Seen | undefined;   // spec-autonomy 741
export interface OwnPlaces { readonly files: string; readonly folders: readonly string[]; }   // spec-autonomy 912
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined;   // spec-autonomy 923, changed: spec-missions 14
export function whyNoOffer(c: Call): string | undefined;   // spec-autonomy 941
export interface AnsweredCall extends Call { readonly yes: boolean; }   // spec-autonomy 956
export interface Cover { readonly answered: number; readonly through: number; readonly refused: number; }   // spec-autonomy 960
export function coverOf(draft: GrantDraft, calls: readonly AnsweredCall[], now: number): Cover;   // spec-autonomy 970
export function whenSaid(when: string): string | undefined;   // spec-autonomy 1015
export function minutesSaid(minutes: number): string;   // spec-autonomy 1028
export const waitSaid = (ms: number): string => …;   // spec-autonomy 1035
export function leftSaid(ms: number): string;   // spec-autonomy 1039
export function placeSaid(scope: string, home: string): string;   // spec-autonomy 1057
export const doesSaid = (d: Pick<GrantDraft, 'kind' | 'scope'>, home: string): string => …;   // spec-autonomy 1090
export const daySaid = (ms: number) => …;   // spec-autonomy 1097
export const said = whenSaid(`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`) ?? '';   // spec-autonomy 1100
export interface SaidWith { readonly home: string; pins(domain: string): boolean; readonly replaces?: number; }   // spec-autonomy 1105
export function grantSentence(d: GrantDraft, o: SaidWith): string;   // spec-autonomy 1114
export function stillAsks(d: GrantDraft, home: string): string;   // spec-autonomy 1139
export const MOST_PUT_AWAY = 5;   // spec-autonomy 1148
export interface Stage {   // spec-autonomy 1151
  readonly tally: Tally;
  readonly anyModel: Tally;
  readonly setBack?: { readonly state: 'stopped' | 'declined' | 'edited' | 'unknown'; readonly at: number };
  readonly model: string;
}
export function stageSaid(s: Stage): { stage: string; why?: string };   // spec-autonomy 1168
export interface Did { readonly id: number; readonly kind: string; readonly scope: string; readonly text: string; readonly count: number; }   // spec-autonomy 1179
export function didLines(rows: readonly Did[], home: string): { text: string; effects: number[] }[];   // spec-autonomy 1191
export interface Starter {   // spec-autonomy 1222
  name: string;
  said: string;
  ticked: boolean;
  place?: { label: string; typed: boolean };
  grants(place: string | undefined, o: { now: number; own: OwnPlaces; address?: string }): GrantDraft[] | { problem: string };
}
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
```

**What to do**

- From C2c: `offerFor` also gives nothing for a card that names nobody (`toNobodyNamed` in decide.ts), which the
  `whyNoOffer` of spec-autonomy 941 doesn't know. It gets a branch of its own that says so.
- `placeProblem` takes `Pick<GrantDraft, 'kind' | 'scope' | 'mission'>`: a folder below `own.files` passes for a grant with a `mission` (missions 14). The spec's signature has only the first two; the third is what M4 needs.
- `chance.ts` is pure and reads only the clock it is given (A10).
- C5 words its answers with `whenSaid`, so this lands before C5.
- The starters `put-away` and `label-mail` wait for A9a. `file-mail` of the core doesn't come (A5).

**Tests**

- port autonomy.test.mjs. The words of 5.5 for every kind as a snapshot; `whenSaid` in a child process under `LC_ALL=de_DE.UTF-8` and three `TZ`s; E2, E3, E4; each query uses an index.

**Accepted** Nothing the owner can see. `node --test autonomy3/autonomy.test.mjs` and the port agree.

**The reviewer asks** Does `widened` ever give more than the sentence under it says?

#### IB. Rows for what quail tells

Initiative · wave 3 · not security-sensitive · needs IA, C3a

**Read** spec-initiative 9.1 (1330-1428), 9.2 (1429-1542), 9.3 (1543-1573)

**Creates** `src/store/nudges.ts` · `test/store-nudges.test.ts`

**Changes** `src/store/db.ts`

**Consumes**

```ts
// from C2c
type AssistantNotice   // 01-core 1948-1956
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
// from C3a
export const ASSISTANT_SCHEMA: string;   // core 17.1, with offer_answers and seen of spec-autonomy 5.3
export function wake(runner: RunnerName, ref: string, o: { due: number; who?: 'owner' | 'person'; inbox?: number }): void;
// from IA
interface Weighed   // spec-initiative 546-561
export type Channel = (typeof CHANNELS)[number];   // spec-initiative 515
export type NudgeKind = keyof typeof NUDGE_KINDS;   // spec-initiative 216
export type Way = 'sound' | 'silent' | 'bar' | 'summary' | 'wait';   // spec-initiative 762
type Asks   // spec-initiative 751-756
```

**Produces**

```ts
export const ADD: string;   // SQL or text, whole at spec-initiative 1433
export const OPEN: string;   // SQL or text, whole at spec-initiative 1445
export const CHOOSE: string;   // SQL or text, whole at spec-initiative 1449
export const DEMOTE: string;   // SQL or text, whole at spec-initiative 1453
export const SHOW: string;   // SQL or text, whole at spec-initiative 1457
export const WITHDRAW: string;   // SQL or text, whole at spec-initiative 1464
export const DROP: string;   // SQL or text, whole at spec-initiative 1473
export const LATER: string;   // SQL or text, whole at spec-initiative 1477
export const REACT: string;   // SQL or text, whole at spec-initiative 1483
export const SETTLED: string;   // SQL or text, whole at spec-initiative 1490
export const EXPIRE: string;   // SQL or text, whole at spec-initiative 1497
export const OLD_CARDS: string;   // SQL or text, whole at spec-initiative 1501
export const ANSWERING: string;   // SQL or text, whole at spec-initiative 1506
export const IN_PLAY: string;   // SQL or text, whole at spec-initiative 1511
export const FOUND: string;   // SQL or text, whole at spec-initiative 1517
export const MET: string;   // SQL or text, whole at spec-initiative 1520
export const MISSING: string;   // SQL or text, whole at spec-initiative 1526
export const ASK: string;   // SQL or text, whole at spec-initiative 1533
export const WENT: string;   // SQL or text, whole at spec-initiative 1535
export const REFUSED: string;   // SQL or text, whole at spec-initiative 1537
export const TOLD: string;   // SQL or text, whole at spec-initiative 1538
export type NudgeState = 'new' | 'ready' | 'shown' | 'ended' | 'silent';   // spec-initiative 1546
export type Reacted = 'opened' | 'closed' | 'acted' | 'done' | 'later' | 'quiet' | 'sooner';   // spec-initiative 1547
export interface NudgeSaid { by: 'model' | 'rule' | 'sort'; welcome: Welcome; loss: Loss; fades: Fades; pressing?: true; asked?: true; model?: string }   // spec-initiative 1548
export interface NudgeWeighed { glad: number; most: Channel; least: Channel; because: Choice['because'] | 'tone' | 'stranger' | 'unproven' | 'invitation' | 'old' | 'read' | 'standing-yes'; worth: Record<Channel, number>; meetingUntil?: number }   // spec-initiative 1549
export interface NewNudge { key: string; cause?: string; topic: string; about?: About; kind: NudgeKind; person?: Writer; title: string; body?: string; label: Label; woke: readonly number[]; want?: number; run?: string; said: NudgeSaid; at: number; after?: number; by?: number }   // spec-initiative 1550
export interface Nudge extends NewNudge { id: number; state: NudgeState; channel?: Channel; weighed?: NudgeWeighed; made: number; shown?: number; reaction?: Reacted; digest?: number }   // spec-initiative 1551
export function addNudge(n: NewNudge, now: number): number | undefined;   // spec-initiative 1553
export function openNudges(state: 'new' | 'ready', now: number): Nudge[];   // spec-initiative 1554
export function chooseChannel(id: number, channel: Channel, weighed: NudgeWeighed, now: number): boolean;   // spec-initiative 1555
export function showNudge(id: number, o: { now: number; digest?: number; way: Way; counts: boolean }): boolean;   // spec-initiative 1557
export function withdrawNudges(topic: string, o: { now: number; kinds?: readonly NudgeKind[]; keep?: readonly string[]; shown: boolean; acted: boolean; why: string }): number;   // spec-initiative 1559
export function dropStale(now: number, agenda: ReadonlyMap<string, { readonly rev: string }>): number;   // spec-initiative 1561
export function react(id: number, reaction: Reacted, on: Surface, now: number, digestAt?: number): boolean;   // spec-initiative 1562
export function toldSince(now: number): number[];   // spec-initiative 1563
export function inPlay(now: number): { external: string; uid: number; validity: number }[];   // spec-initiative 1564
export function neverRead(): string[];   // spec-initiative 1565
export function answering(scope: string, cause: string, since: number): { id: number; state: EffectState; changed: number } | undefined;   // spec-initiative 1567
export const readNudge, nudgesAbout, shownNudges, parseNudge;   // src/store/nudges.ts, as is all that follows
export interface About; export const isStill;   // as in spec-initiative 325 and 332
export function addNotice(name: string, notice: AssistantNotice, now: number): void; export const openNotices, lastNotice, endNotice, dropNotice, parseNotice;
export function addWant(w: NewWant, now: number): number; export const openWants, endWant, parseWant;
export function addTone(t: NewTone, now: number): number; export const liveTones, endTone;
export function addDigest(d: { slot: string; since: number; body: Json }, now: number): number | undefined; export const digestBefore, markDigestRead;
export function noteWritten(people: readonly { address: string; name?: string }[], at: number): void; export function correspondent(address: string): Correspondent | undefined;
export const INITIATIVE_SCHEMA: string;   // nudges, notices, wants, tones: spec-initiative 1332-1423, one line in initSchema
```

**What to do**

- Its two settings came with C6a.

**Tests**

- test/store-nudges.test.ts: two processes show one nudge once; swept away 60 times, "leave" is said the 61st time; damaged JSON.

**Accepted** Nothing the owner can see.

#### IC. Mail: setting it up, and the way out

Initiative · wave 3 · **security-sensitive** · needs C1a, C6a

**Read** spec-initiative 6.1 (952-1002), 6.4 (1134-1148), 6.5 (1149-1164) · 01-core 14 (2245-2312), 1 (82-124)

**Creates** `src/mail/account.ts` · `src/mail/providers.ts` · `src/mail/setup.ts` · `src/mail/send.ts` · `src/cli/mail.ts` · `test/fakes/mail-server.ts` · `test/mail-send.test.ts` · `test/mail-cli.test.ts` · `test/mail-password.test.ts`

**Changes** `src/cli/commands.ts` · `test/parity/inventory.ts` · `package.json` · `package-lock.json` · `test/tarball.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C1a
export const mailPasswordPath: () => string;   // <configDir>/mail-password
// from C2c
export class NotDone extends Error {}   // 01-core 919
```

**Produces**

```ts
export interface MailAccount { address: string; user: string; imap: { host: string; port: number }; smtp: { host: string; port: number }; }   // 01-core 2257
export interface OutgoingMail {   // 01-core 2265
  messageId: string;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: readonly string[];
}
export interface Outbox {   // 01-core 2278
  send(m: OutgoingMail, signal: AbortSignal): Promise<{ refused: readonly string[] }>;
  inSent(messageId: string): Promise<boolean>;
  append(folder: 'drafts' | 'sent', m: OutgoingMail): Promise<void>;
  removeDraft(messageId: string): Promise<'removed' | 'gone' | 'changed'>;
  file(messageIds: readonly string[], to: 'archive' | 'inbox' | 'read' | 'unread'): Promise<Filed>;
  label(messageIds: readonly string[], name: string, on: boolean): Promise<Filed>;
}
export interface Filed { done: readonly string[]; already: readonly string[]; }   // spec-autonomy 644
export const passwordText = (account: MailAccount, password: string): string => …;   // src/mail/account.ts: what the password file holds
export function connectionOptions(account): { imap; smtp };   // src/mail/account.ts: what imapflow and nodemailer are given
export function mailAccount(config: Config): MailAccount | undefined;   // 01-core 2298
export function readMailPassword(account: MailAccount): string;   // src/mail/account.ts; throws when the password was saved for another account
export function openOutbox(account: MailAccount): Promise<Outbox>;   // 01-core 2301
export interface Provider {   // spec-initiative 968
  name: string; domains: readonly string[];
  imap: { host: string; port: number }; smtp: { host: string; port: number };
  password: string;
}
export async function startMailServer(): Promise<{ box: FakeMailbox; account: MailAccount; password: string; cut(): void; close(): Promise<void> }>;   // spec-initiative 1155
export async function setUpMail(o: { address: string; password: string; user?: string; imap?: { host: string; port: number }; smtp?: { host: string; port: number }; said?(line: string): void; signal: AbortSignal }): Promise<{ ok: boolean; text: string }>;   // src/mail/setup.ts: behind the terminal's form and the page's
export async function testMail(config, o): Promise<MailResult>; export function removeMail(config): MailResult;   // src/mail/setup.ts; MailResult is { ok, text }
quail mail setup | test | remove
```

**What to do**

- `imapflow` 2.15.1 and `nodemailer` 10.6.7 (decision 5) are in package.json and installed already, by the lead: no `npm
  install` here. Read their own types and code in node_modules, since the specs name their calls from memory. `Outbox.file` and `label` give `{ done, already }` and `removeDraft` gives `'removed' | 'gone' | 'changed'` (A6). `Outbox.send` throws `NotDone` from C2c only when the server refused before the text.
- The password: `writePrivateFile` to `mailPasswordPath()`. Not in the environment, the config, a log or an error.

**Tests**

- test/mail-send.test.ts: taken; refused before the text; one of two refused; dropped after the text is "maybe". test/mail-cli.test.ts: the transcript of 6.1, nothing saved after a refusal. test/mail-password.test.ts: I18.

**Accepted** `quail mail setup` finds Gmail, iCloud and Fastmail by the address, asks for an app password without showing it, checks both ways and says `Quail can read and send mail as …`. `quail mail remove` leaves nothing behind.

**Gate** Owner: `quail mail setup` with a real app password (initiative 17.2), then `quail mail test --send` and a look in the Inbox. Once `quail mail remove`: `~/.config/quail/mail-password` and `[mail]` are gone afterwards.

**The reviewer asks** Where could the password be read: a child's environment, `ps`, a log line, a stack trace, the inventory of the settings page?

### Wave 4: The keeper runs, and does nothing

Ends with: `quail keep` starts, holds the one lock, pauses and stops. Every guard of a chat is as it was: that is what this wave has to prove, so its review is the longest of the plan.

#### C5. The tool runner hands an act to the kernel

Core · wave 4 · **security-sensitive** · needs C3b, C4, A1

**Read** 01-core 5.1 (829-970), 5.6 (1069-1134), 6.1 (1137-1155), 6.2 (1156-1180), 6.3 (1181-1200) · spec-autonomy 3.2 (276-361), 4.1 (652-684) · spec-missions 14 (1921-1939)

**Creates** `src/autonomy/actions.ts` · `src/agent/background.ts` · `src/tools/assistant/effecttools.ts` · `test/autonomy-toolrunner.test.ts` · `test/autonomy-actions.test.ts` · `test/effect-kinds.test.ts`

**Changes** `src/agent/toolrunner.ts` · `src/agent/toolcall.ts` · `src/agent/session.ts` · `src/agent/unattended.ts` · `src/tools/registry.ts` · `src/tools/traits.ts` · `src/tools/personal.ts` · `src/interaction/refusals.ts` · `src/modes/index.ts` · `test/refused-replay.test.ts` · `test/tool-treatment.test.ts`

**Consumes**

```ts
// from C2c
interface EffectDraft   // 01-core 846-858
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
export interface Receipt { text: string; ref?: Json; }   // 01-core 875
export function decide(c: Call, w: World): Decision;   // 01-core 638
export function keyOf(cause: string, e: Pick<Shown, 'kind' | 'scope' | 'recipients'>, digest: string, nth: number): string;   // 01-core 728
export const keyAfter = (key: string, why: 'edit' | 'again', digest: string): string => …;   // 01-core 739
export const digestOf = (e: Shown): string => …;   // 01-core 719
interface BackgroundHost   // 01-core 1442-1458
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export const KINDS = …;   // with perDay: 20 for mail.file and mail.label, whole at 01-core 433-469
export const specOf = (kind: string): KindSpec | undefined => …;   // 01-core 474
export type Kind = keyof typeof KINDS;   // 01-core 471
// from C3a
export function worldNow(now: number, model?: string): World;   // without the model nothing is trusted, so every hold is the long one
export function readGrants(now: number): Grant[];
export const EARLIER: string;   // SQL or text, whole at 01-core 3107
// from A1
export function whenSaid(when: string): string | undefined;   // spec-autonomy 1015
export const waitSaid = (ms: number): string => …;   // spec-autonomy 1035
export function grantSentence(d: GrantDraft, o: SaidWith): string;   // spec-autonomy 1114
// from C3b
class LabelGuard   // 01-core 337-344
export function privateTaint(read: Label, out: Outgoing, shared: readonly DataKind[]): string | undefined;   // 01-core 385
// from C4
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
```

**Produces**

```ts
export interface Proposed extends EffectDraft { tool: string; args: { readonly [name: string]: Json }; control: Label; }   // 01-core 1077
export interface Answered { output: string; summary: string; isError?: boolean; effect?: number; }   // 01-core 1084
export interface EffectSource {   // 01-core 1093
  origin(): Origin;
  cause: string;
  model(): string;
  mission?: string;
  job?: number;
  run?: string;
  session(): string | null;
}
export interface Actions {   // 01-core 1106
  propose(p: Proposed, reason: string | undefined, signal: AbortSignal): Promise<Answered>;
  actNow(p: Proposed, by: 'owner' | 'rule', callId: string, signal: AbortSignal): Promise<Answered>;
  turnedDown(p: Proposed, as: 'declined' | 'edited', callId: string): void;
}
export type ProposeCall = (   // 01-core 1119
  source: EffectSource,
  call: { tool: string; args: { readonly [name: string]: Json }; control: Label },
  reason: string | undefined,
  signal: AbortSignal,
) => Promise<Answered>;
export function backgroundRefusal(tool: ToolDef, args: Record<string, unknown>, o: { risk: Risk; label: string; openable: Openable; read: Label; shared: readonly DataKind[]; proposed: boolean; }): string | undefined;   // 01-core 1146
export function effectTool(name: string): ToolDef | undefined;   // spec-autonomy 661
export interface EditField { name: string; label: string; type: 'line' | 'text' | 'when' | 'minutes' | 'inputs'; }   // spec-autonomy 664
export const EDITABLE: Partial<Record<Kind, readonly EditField[]>>;   // spec-autonomy 670
export function createActions(source: EffectSource): Actions;   // src/autonomy/actions.ts, called by src/modes/index.ts alone
export const proposeCall: ProposeCall;   // src/autonomy/actions.ts: for a proposal that code makes, with no model
ToolDef.effect?: (args: z.infer<S>, ctx: ToolContext) => EffectDraft | { problem: string } | undefined;
ToolContext.background?: BackgroundHost; ToolContext.carries(): Carried; ToolContext.mayRead(kind: DataKind): boolean;
ToolTraits.runRecord?: boolean   // src/tools/traits.ts
CallAnswer.defer(told: Answered): void   // src/agent/toolcall.ts
export const GOES_OUT = "it goes to other people and can't be called back"; export const NOT_ALLOWED_IN_BACKGROUND = 'not in the background';
```

**What to do**

- The table of 6.2 row by row, against the lines of src/agent/toolrunner.ts it names. `approvalFor`, `usualApproval` and a schedule's run are not changed by a line.
- A kind whose draft has `asks` gives that phrase as the reason in place of `GOES_OUT`; a reason has no "always" anywhere.
- `ToolContext` gets no `askOwner` and no `missions` (missions 14).
- src/tools/assistant/effecttools.ts comes here and not with A2, so that the desk (A3) and A2 can be built side by side. It knows today's tools; A2 adds the wide `reminders`, A9 and T3b theirs. `EDITABLE` is the whole table of spec-autonomy 4.1.
- `todos` and `memory` get their `effect` here, only while `background` is set.
- Leave one marked place, `// what this session's own words may do`, after `GOES_OUT`: L5a puts `heardAsks` there.

**Tests**

- test/autonomy-toolrunner.test.ts: I4, each branch of `approvalFor` with a grant that would cover the call; an allow rule, auto mode and "don't ask again" send no mail; a background call of every tool in each of its actions.
- test/refused-replay.test.ts: each sentence of 6.3 gives the same summary when the conversation is opened again.
- test/effect-kinds.test.ts: I22, one table row for each kind that has a tool so far. Later items add theirs.

**Accepted** With the assistant off, every card, rule and refusal of a chat is as it was yesterday.

**The reviewer asks** One reviewer who looks only for weakened guards.

#### C8. The keeper, `quail keep`, and pause

Core · wave 4 · **security-sensitive** · needs C4, C6a

**Read** 01-core 11 (1746-1769), 12.2 (1959-1984), 12.3 (1985-2053), 12.4 (2054-2059), 19 (3254-3288) · spec-initiative 15 (1798-1815) · spec-watch 13 (917-935)

**Creates** `src/keeper/keeper.ts` · `src/keeper/runners.ts` · `src/keeper/sources/index.ts` · `src/keeper/sources/schedules.ts` · `src/cli/keep.ts` · `test/fakes/keeper-parts.ts` · `test/keeper.test.ts`

**Changes** `src/cli/commands.ts` · `test/parity/inventory.ts` · `electron/engine-core.ts` · `test/cli-commands.test.ts` · `test/desktop-engine.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
interface KeeperParts   // 01-core 1917-1936
interface Keeper   // 01-core 1938-1945
interface Source   // 01-core 1828-1838
interface Runner   // 01-core 1882-1901
export type Wake = (job: { ref: string; inbox?: number; due?: number; who?: 'owner' | 'person' }) => void;   // 01-core 1879
interface Job   // 01-core 1863-1877
export function holdNow(due: number, now: number, phone: boolean, p?: Presence): 'wait' | 'again' | 'go';   // 01-core 2026
// from C3a
export function takeLock(path: string, waitMs: number): Lock | undefined;   // 01-core 1976
export const keeperLockPath = (): string;   // 01-core 1974
export function readState(): AssistantState;   // 01-core 1750
export function onState(fn: (s: AssistantState) => void): () => void;   // 01-core 1752
export const NEXT_JOB: string;   // SQL or text, whole at 01-core 3144
export const DUE_JOB: string;   // SQL or text, whole at 01-core 3139
export const CUT_OFF: string;   // SQL or text, whole at 01-core 3154
export const CURSORS_OFF: string;   // SQL or text, whole at 01-core 3127
export const CURSOR_ON: string;   // SQL or text, whole at 01-core 3128
export const WAKE: string;   // SQL or text, whole at 01-core 3131
export const HOLD_AGAIN: string;   // SQL or text, whole at 01-core 3117
// from C6a
export function quietAt(c: Config, now: number): boolean; export function digestTimes(c: Config): readonly string[];
// from C4
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
export async function settleUnfinished(now: number): Promise<void>;   // 01-core 1003
export function checkEpoch(): 'same' | 'new' | 'replaced'; export function noteSent(id: number): void;   // src/autonomy/epoch.ts
export function waitsFor(e: EffectRow, now: number): string | undefined; export function usesScreen(e: EffectRow): boolean;   // src/autonomy/run.ts
```

**Produces**

```ts
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
export const DAILY: ((now: number) => void)[];   // src/keeper/keeper.ts, step 10 of a pass
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
```

**What to do**

- Step 4 of a pass asks `waitsFor` and `usesScreen` of run.ts. Nothing under src/keeper loads src/autonomy/perform.
- The ten steps of a pass in 12.3 in their order. `CUT_OFF` also sets the `runs` row of that try to `stopped` (initiative 15.4). A row whose `takes()` has `screen` is never performed by the keeper (watch X2): found due after a crash it goes to `waiting` with X2's sentence.
- Step 10 has a list of daily jobs, `DAILY: ((now: number) => void)[]`, that later items add to (recall's sweep isn't one of them; watch's `trimDemos` is).
- The keeper starts in `startEngine` and stops **before** `hub.closeAll()` and `closeDb()`. `serveWeb` makes none. With `assistant.on` off it takes no lock and sets no timer.

**Tests**

- test/keeper.test.ts: the table of core 19: a month of rows and then a runner on; a hold made at 23:00 and the Mac opened at 8:04; a job cut off five times; a second keeper says `elsewhere`; a source that is off has no process (I14).

**Accepted** `quail keep` says what it does and ends with ctrl+c. With `assistant.on` nothing happens yet, and nothing is asked of macOS.

**The reviewer asks** What does a pass do after a sleep of nine hours, and after a clock that was set back?

### Wave 5: Undo exists

Ends with: Reminders, Calendar and Notes can be undone, through the desk. With `sources.calendar` on the keeper keeps the calendar. A hosted model doesn't get a kind of data the owner doesn't share.

#### C6b. What may go to a model that isn't on this Mac

Core · wave 5 · **security-sensitive** · needs C5, C6a

**Read** 01-core 10.4 (1646-1708)

**Creates** `test/sharing.test.ts`

**Changes** `src/llm/share.ts` · `src/llm/client.ts` · `src/llm/backend.ts` · `src/agent/toolrunner.ts` · `src/agent/session.ts` · `src/agent/continuation.ts` · `src/memory/index.ts` · `src/util/llm.ts` · `src/bench/forced.ts` · `src/bench/context.ts` · `src/tools/imagegen.ts` · `src/interaction/turnpins.ts` · `test/imagegen.test.ts`

**Consumes**

```ts
// from C2c
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export function keptBack(here: boolean, c: Carried): DataKind[];   // 01-core 1671
export const GATED_IN_CHATS: readonly DataKind[] = [ 'calendar', 'mail', 'messages', 'screenText', 'screenImages', 'audio', ];   // 01-core 1661
// from C6a
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
// from C3b
class LabelGuard   // 01-core 337-344
```

**Produces**

```ts
export class KeptBack extends Error { readonly kinds: readonly DataKind[] }   // src/llm/share.ts
ChatOptions.carries: Carried | undefined   // required; embed() gets it as its fourth argument
```

**What to do**

- Three gates: the first message (C7a), a tool's result, the door in `chatStream` (src/llm/client.ts:147). `generate_image` (src/tools/imagegen.ts:124) is the one other door and asks `keptBack` itself.
- `undefined` is written out where nothing of the owner's can be in the request. Every caller is found by the compiler: list each one and its answer in the commit body.

**Tests**

- test/sharing.test.ts (test/share.test.ts is taken by the page's Share menu): I12. A marker word for each kind, looked for in every body the fake servers got from chats, titles, compaction, memory capture, `generate_image`, `web_search` and `fetch_url`, with each gate broken by hand.

**Accepted** A chat that holds mail and is moved to a hosted model says `This conversation has your mail in it, and you don't let mail go to anthropic/claude-sonnet-5. Pick a model on this Mac, or change it under Sharing.`

**The reviewer asks** Is there a third way a request reaches a hosted model?

**Found while building the items before it**

- `ToolContext.carries()` and `mayRead()` are there since C5, and `mayGet` and `gatedKinds` in `src/llm/share.ts`. Of
  the second gate a tool's result is left: nothing calls `keptBack` for it yet.

#### C3c. Say what a sub-agent, a place and a server's resource brought

Core · wave 5 · **security-sensitive** · needs C3b

**Read** 01-core 3.2, and the section on labels in 9b

**Creates** `test/labels-of-tools.test.ts`

**Changes** `src/custom/agents.ts` · `src/agent/subagent.ts` · `src/tools/location.ts` · `src/tools/code.ts` · `src/mcp/resources.ts`

**Consumes**

```ts
// from C3b
class LabelGuard   // src/agent/labels.ts; a sub-agent's Session has one of its own
ToolDef.brings?: (args) => Label;   ToolResult.brings?: Label;   // src/tools/registry.ts
```

**What to do**

- Five tools don't say what they bring, so they are `UNLABELLED`, and a chat isn't held to that. The one that matters is
  `task`: when the sub-agent read the owner's mail or calendar, its report has it, and the chat has to be held to it.
- `task` brings what its sub-agent's conversation holds in the end, also when it was stopped or failed: join it with
  what the sub-agent was told, which is the chat's own. A sub-agent that didn't start brings nothing new.
- `code_nav` and `api_docs` bring what a file of the project brings. `list_resources` and `read_resource` bring what a
  call of a tool of that server brings. `location` brings what the owner's place is: look how the location service and
  the `[share]` kinds see it, and take the kind that fits; when none does, say so in the report and leave it.
- The descriptions and schemas of the tools stay byte for byte the same.
- A test goes through every tool quail can offer, in every mode, and fails for one without `brings` that isn't on a short
  list with a reason each.

**Accepted** A chat whose sub-agent read the calendar asks before its next message to an address on the web, as a chat that read it itself.

**The reviewer asks** Is there another way in which text comes into a conversation without a label?

#### A2. Reminders, Calendar and Notes, with Undo

Autonomy · wave 5 · **security-sensitive** · needs A1, C4, C5, IE1

**Read** spec-autonomy 3.2 (276-361), 3.3 (362-383), 3.4 (384-411), 3.5 (412-422), 4.1 (652-684), 4.2 (685-714), 4.3 (715-749), 9 (1492-1562), 11 (1587-1636), 13 (1657-1677)

**Creates** `src/autonomy/perform/apple.ts` · `src/autonomy/perform/applescript.ts` · `src/tools/assistant/reminders.ts` · `test/fakes/osascript.mjs` · `test/perform-apple.test.ts` · `test/effect-tools.test.ts` · `test/toolrunner-asks.test.ts`

**Changes** `src/apple.ts` · `src/calendar.ts` · `test/calendar-names.test.ts` · `src/tools/personal.ts` · `src/modes/index.ts` · `src/autonomy/perform/index.ts` · `src/tools/assistant/effecttools.ts` · `test/effect-kinds.test.ts` · `test/apple.test.ts` · `test/apple-calendar.test.ts` · `test/apple-notes.test.ts` · `test/tool-treatment.test.ts` · `src/config/fields.ts` · `src/autonomy/words.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
interface EffectDraft   // 01-core 846-858
interface Performer   // 01-core 922-945
export class NotDone extends Error {}   // 01-core 919
export interface Receipt { text: string; ref?: Json; }   // 01-core 875
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
// from IE1
export function namesOf(events: readonly Occurrence[]): string[];   // spec-initiative 379
osascript(script: string, o?: { timeout?: number; args?: string[]; signal?: AbortSignal }): Promise<string> and allDayEnd(event: CalendarEvent): Date are exported   // for A2
// from A1
export function see(items: readonly Seen[], now: number): number[];   // spec-autonomy 740
export function seen(id: number, what: Seen['what']): Seen | undefined;   // spec-autonomy 741
export interface Span { readonly start: Date; readonly end: Date; readonly allDay: boolean; }   // spec-autonomy 306
export function untilOf(to: Span, old?: Span): number;   // spec-autonomy 324
export function whenSaid(when: string): string | undefined;   // spec-autonomy 1015
export function minutesSaid(minutes: number): string;   // spec-autonomy 1028
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
// from C5
export function effectTool(name: string): ToolDef | undefined;   // spec-autonomy 661
ToolDef.effect?: (args: z.infer<S>, ctx: ToolContext) => EffectDraft | { problem: string } | undefined;
```

**Produces**

```ts
export const assistantRemindersTool: ToolDef;   // src/tools/assistant/reminders.ts, name 'reminders'
Occurrence gains `calendar`, `writable` and `guests?`   // src/calendar.ts, for IE2
export function appleDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;
```

**What to do**

- For IE2, which lands after this: `READ_EVENTS_SCRIPT` also reads the name of the event's calendar, whether it can be
  changed, and each guest's address and answer, once for both. `Occurrence` gains `calendar: string`, `writable: boolean`
  and `guests?: readonly { email: string; status: 'accepted' | 'declined' | 'tentative' | 'unknown' }[]`, absent when they
  couldn't be read. A changed date is looked up by its `ownUid` (IE1). What the tool prints for the model stays as it is.
- Receipts: `event.add` gives `ref: { uid, start }`, `event.move` gives `ref: { uid, from: { start, end }, to: { start, end } }`, times written as `2026-12-31 14:00:00`. IE2 writes the same form into `inbox.data.start`, so an event quail moved is no news (missions 14, whose "perform/calendar.ts" is this file).
- Every value goes in `on run argv`. `addReminder`, which builds text into a script today, goes. The words of a script's answer map to sentences in one table, `ANSWERS`.
- `toolsFor` (src/modes/index.ts:91) takes the wide `reminders` only with `assistant.on`. A repeating reminder is refused until try 3.

**Tests**

- test/perform-apple.test.ts: the seven cases of spec 11 for each kind, and an all-day event that moves and comes back.
- test/toolrunner-asks.test.ts: with a saved allow rule `reminders`, "don't ask again" and auto mode, `add` in the default list runs; `done`, `move_event` and a named list ask, without an "always".

**Accepted** "Remind me to call Ana at four" adds it, the row says where and when, and the reminder is gone after Undo. Undo pressed twice says the same; after the owner changed it, it says `You have changed it since, so quail left it as it is.`

**Gate** Owner: tries 1 to 4 of spec-autonomy 13, in their own apps, after the lead's build. Lead: the tool-call bench with the wide `reminders` on Ornith and its 6 sentences.

**The reviewer asks** What is left behind when it dies here?

**Found while building the items before it**

- Read `config.assistant.on` once, when the conversation is made, to choose between the two `reminders`. The setting
  applies at once, and the tools of a running conversation have to stay the same bytes. The comment above
  `CONFIG_FIELDS` (`src/config/fields.ts`) wants `restart` for whatever changes the tool list: name this exception
  there.
- Put the wide `reminders` in the place of `remindersTool` in `src/tools/assistant/effecttools.ts`: a saved call, its
  card and `proposeCall` go by the tool that `effectTool()` finds there.
- Let `run()` throw for an action whose kind goes through a row in chats too: its performer acts, and nobody calls
  `run()`.
- Give `reminders` its `brings`, by the table of core 3.2: `src/apple.ts` has none, so nothing holds a chat to what it
  read there.
- Put the name of a list or a calendar in quotation marks in titles and receipts, unless it is Quail, as `doesSaid()`
  does: somebody else may have named it. Export `quoted` from `src/autonomy/words.ts` for it.

#### A3. The desk: everything the owner can do, behind one door

Autonomy · wave 5 · **security-sensitive** · needs A1, C5, C8

**Read** 01-core 7.1 (1203-1267), 7.2 (1268-1302), 7.3 (1303-1344), 16.1 (2460-2605) · spec-autonomy 5.1 (759-820), 5.2 (821-837), 6.1 (1241-1256), 6.2 (1257-1273), 6.3 (1274-1283), 7.1 (1292-1316), 7.2 (1317-1328), 7.3 (1329-1336), 7.5 (1351-1360) · spec-missions 14 (1921-1939)

**Creates** `src/autonomy/desk.ts` · `src/interaction/assistant.ts` · `test/desk.test.ts` · `test/interaction-assistant.test.ts`

**Changes** `src/autonomy/actions.ts` · `src/store/assistant.ts` · `src/store/nudges.ts` · `test/store-assistant.test.ts`

**Consumes**

```ts
// from C2c
export function offerFor(c: Call, now: number): GrantDraft | undefined;   // 01-core 796
export const keyAfter = (key: string, why: 'edit' | 'again', digest: string): string => …;   // 01-core 739
export function endsGrant(o: { wrong: boolean; unknownInARow: number }): string | undefined;   // 01-core 772, changed: spec-autonomy A3
export const OUTCOMES: readonly Outcome[] = …;   // whole at 01-core 2755-2770
export function missing(o: Outcome, s: SetUp): string | undefined;   // 01-core 2783
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;   // 01-core 529
export interface SourceHealth { state: 'starting' | 'ok' | 'limited' | 'denied' | 'offline' | 'failed'; said?: string; }   // 01-core 1821
// from C3a
export const YES: string;   // SQL or text, whole at 01-core 3077
export const WITHDRAW: string;   // SQL or text, whole at 01-core 3123
export const END_GRANTS: string;   // SQL or text, whole at spec-autonomy 884
export function readState(): AssistantState;   // 01-core 1750
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
// from A1
export function widened(d: GrantDraft, live?: GrantDraft): GrantDraft;   // spec-autonomy 792
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined;   // spec-autonomy 923, changed: spec-missions 14
export function whyNoOffer(c: Call): string | undefined;   // spec-autonomy 941
export function coverOf(draft: GrantDraft, calls: readonly AnsweredCall[], now: number): Cover;   // spec-autonomy 970
export function grantSentence(d: GrantDraft, o: SaidWith): string;   // spec-autonomy 1114
export function stageSaid(s: Stage): { stage: string; why?: string };   // spec-autonomy 1168
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
interface Starter   // spec-autonomy 1222-1230
export const HELD_TO_NEW: string;   // SQL or text, whole at spec-autonomy 887
export const OFFERABLE: string;   // SQL or text, whole at spec-autonomy 867
// from C4
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
// from C5
export function effectTool(name: string): ToolDef | undefined;   // spec-autonomy 661
export const EDITABLE: Partial<Record<Kind, readonly EditField[]>>;   // spec-autonomy 670
export function createActions(source: EffectSource): Actions;   // src/autonomy/actions.ts, called by src/modes/index.ts alone
// from C8
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
```

**Produces**

```ts
export type Surface = 'desktop' | 'terminal' | 'passkey' | 'web' | 'phone';   // 01-core 1212
export const mayGrant = (on: Surface): boolean => …;   // 01-core 1214
export const isStrong = (on: Surface): boolean => …;   // 01-core 1216
export type Told = { ok: true; text: string } | { ok: false; text: string; needsPasskey?: true };   // 01-core 1219
export interface Desk … ;   // 31 lines, with goOn() and without checked(), whole at 01-core 1222-1261
export interface AssistantView … ;   // 24 lines, without looks, whole at 01-core 2469-2499
export interface OutcomeView { name: Outcome['name']; asks: string; say?: 'yes' | 'here' | 'no'; missing?: string; }   // 01-core 2501
export interface EffectView … ;   // 22 lines, without shownToYou and 'checked', whole at 01-core 2510-2541
export interface QuestionView {   // 01-core 2543
  id: number;
  text: string;
  choices: string[];
  otherwise?: string;
  because: string[];
  until: number;
  sessionUid?: string;
}
export interface GrantView {   // 01-core 2554, changed: spec-autonomy 7.1
  id: number;
  title: string;
  said: string;
  stage?: string;
  takenBack?: string;
  trialWhy?: string;
  used: number;
  usedToday: number;
  perDay: number;
  lastUsed?: number;
  expires: number;
  mission?: string;
  ended?: { at: number; why: string };
}
export interface OfferView { from: { effect: number }; said: string; record: string; covers: string; stillAsks: string; }   // 01-core 2572
export interface StarterView {   // 01-core 2582
  name: string;
  said: string;
  ticked: boolean;
  on: boolean;
  problem?: string;
  place?: { label: string; typed: boolean; choices: string[] };
}
export interface SourceView extends SourceHealth {   // 01-core 2593
  name: SourceName;
  label: string;
  on: boolean;
  looked?: number;
  shared: { kind: DataKind; on: boolean }[];
}
export function settleAfterStart(now: number): Promise<void>;   // src/autonomy/desk.ts, for C10a
export function createDesk(config: Config, changed?: () => void): Desk;
Desk has goOn(grant: number): Told and not checked()   // A4: no spot checks
export function noticeText(n: AssistantNotice, details: boolean): { title: string; body: string };   // src/interaction/assistant.ts
AssistantView.initiative?, .missions?: declared here as optional, filled by IK1 and M9
```

**What to do**

- From C2c: only src/autonomy/actions.ts, the desk and src/keeper may load run.ts, so the desk exports
  `settleAfterStart(now: number): Promise<void>`, which calls `settleUnfinished`. C10a calls it 5 minutes after the app and
  the web server start (core 5.3), whether the assistant is on or not.
- src/interaction/assistant.ts has types and words only and imports only types: the page bundles it. It is made here, before the protocol item that sends it.
- `answer`, step by step as in core 7.2.
- `endMission(mission, why)` and `allowMission` are whole here; M4 only calls them. `setUp` and `missing()` too.

**Tests**

- test/desk.test.ts: E1, I13: each way to a grant from each `Surface`; offer, Not now, 30 days; Edit keeps the labels and a bad value writes nothing; a yes after `until`; "From now on" twice at one place; `endMission` in the middle of a write.

**Accepted** Nothing new to see yet: A4a shows it.

**The reviewer asks** One who looks only for a way to a grant from the web, a phone, a tool or a notification.

**Found while building the items before it**

- Resume: `checkEpoch()` first, then `startRunning()` and `startEpoch()` in one transaction. Without `startEpoch()` the
  next start takes the database for a replaced one again.
- Pause: `stopRunning()` gives false when quail was never started. Say that, and not that it is paused.
- **Send now** sets the row's `due` to now before `runEffect`. `CLAIM`, and the count of two unknown in a row, go by
  `due` alone, also for a mail at a set time.
- A new standing yes, all in one transaction with one `now`: read the live one from `readGrants(now)` and give
  `widened()` that one alone, since it can't see that a yes has ended. End the live one, then `addGrant`, which throws
  while one is live for the same kind, place and mission. Then `HELD_TO_NEW`, and only when `widened()` was given the
  old yes. Without it the rows that were held become cards.
- Store and show the sentence of what `widened()` gives, never that of the draft it was given. `StarterView` and
  `GrantView` as declared above have neither `from` nor `mayTell`, so the page can't make that sentence: add the two.
  When the live yes has changed between showing and pressing, refuse and show the new sentence.
- `offerFor()` says nothing of places: ask `placeProblem()` too before a yes is offered or added, also for a starter.
  `OwnPlaces` holds real paths, and an empty `files` refuses every folder.
- Leave out a starter whose performer is `notYet`, and refuse it by its name as well: `files` until A8a, `drafts` and
  `answer` until A9. `files` is ticked and needs no address, so nothing else holds it back.
- Nothing writes `offer_answers` yet, which `OFFERABLE` reads. Write **Not now** there, with a statement in
  `src/store/assistant.ts`.
- `worldNow().used(grant)` goes on with the day's count of the yeses that this one took the place of. Take `usedToday`
  of the view from there.
- `coverOf()` and `decide()` know nothing of `EffectDraft.asks`. Keep a row that had it out of what `coverOf()` counts,
  or it looks as if a standing yes would let it through.
- Undo: `performer.undo()` puts the thing back and answers `undone` or `changed`. The desk writes the state `undone` and
  calls `noteEffect`. `undo()` throws when the receipt can't be read, and `memory.save` has none.
- Edit: ask the tool with the context that `proposeCall` uses, or the digest differs. Export `contextWithoutSession`
  from `src/autonomy/actions.ts` for it. The new row has `draft.args ?? args` and the key
  `keyAfter(key, 'edit', digest)`. Ask the tool's `refusal()` about the changed call too: nobody calls `run()` for it.
- `because` in the view is `becauseOf(jobRow(job), label)` of `src/keeper/earlier.ts`, so that the page and the phone
  say the same.
- For 2 minutes after a start or a sleep a card can still be `waiting` though its `expires` is over. `YES` changes
  nothing then: tell the owner that its time is over.
- `src/store/nudges.ts` has a private copy of `Surface`. Put `import type { Surface }` from the desk in its place.

#### IE2. Calendar, reminders and weather as sources

Initiative · wave 5 · not security-sensitive · needs IE1, C8, A2

**Read** spec-initiative 3.1 (254-413), 3.2 (414-420) · 01-core 12.3 (1985-2053) · spec-missions 14 (1921-1939)

**Creates** `src/keeper/sources/calendar.ts` · `src/keeper/sources/reminders.ts` · `src/keeper/sources/weather.ts` · `src/keeper/agenda.ts` · `test/keeper-agenda.test.ts` · `test/keeper-calendar.test.ts`

**Changes** `src/keeper/sources/index.ts`

**Consumes**

```ts
// from C2c
interface Source   // 01-core 1828-1838
interface NewItem   // 01-core 1797-1813
export interface SourceHealth { state: 'starting' | 'ok' | 'limited' | 'denied' | 'offline' | 'failed'; said?: string; }   // 01-core 1821
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };   // 01-core 693
// from IE1
export function namesOf(events: readonly Occurrence[]): string[];   // spec-initiative 379
Occurrence gains `uid: string` and `date?: string`; readAgenda(range: Range, limit: { timeout: number; signal?: AbortSignal }): Promise<ReadAgenda> is exported   // src/calendar.ts
// from A2
Occurrence gains `calendar`, `writable` and `guests?`   // src/calendar.ts
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
```

**Produces**

```ts
export interface Meeting {   // spec-initiative 263
  external: string;
  rev: string;
  title: string;
  place: string;
  start: number;
  end: number;
  allDay: boolean;
  accepted: boolean | undefined;
  organiser?: string;
  people?: readonly string[];
  free: boolean;
}
export function agendaDiff(was: readonly Meeting[], seen: readonly Omit<Meeting, 'rev'>[], looked: number, from: number): { window: Meeting[]; rows: Omit<NewItem, 'label'>[] };   // spec-initiative 294
export { type About, isStill } from '../store/nudges';   // IB made them: agenda.ts passes them on and doesn't write them again
export interface Guest { email: string; status: 'accepted' | 'declined' | 'tentative' | 'unknown'; }   // spec-initiative 336
export function acceptedOf(guests: readonly Guest[] | undefined, own: readonly string[], writable: boolean): boolean | undefined;   // spec-initiative 345
export function agendaNow(range: { from: number; to: number }): { looked: number; meetings: Meeting[] } | undefined;   // spec-initiative 357
export function openReminders(): { title: string; due?: number; external: string }[];   // spec-initiative 358
```

**What to do**

- From IE1: a name with a number (`#2`) goes by the order of the list and can pass to another event. Where a name has a
  number in either look, pair the events of that uid by what they say first; never read a change or a disappearance from
  such a name alone. `Occurrence.ownUid` is the uid Calendar keeps a changed date under.
- `data` of `event.new` and `event.changed` also has `start` at the top, written `2026-12-31 14:00:00` as A2's receipts are (missions 14). `Meeting.start` stays milliseconds.
- The first look fills the cursor and writes no row. `event.soon` rows are made by the keeper from the window.

**Tests**

- test/keeper-agenda.test.ts: an event moved A, B, A, B is four rows; new, gone, new; a place corrected twice.

**Accepted** With `sources.calendar` on, `quail assistant status` says when quail last looked at the calendar. Nothing speaks yet.

**Gate** Owner: the Calendar permission the first time, and whether a look every 5 minutes is felt (17.3).

**Found while building the items before it**

- `agendaNow()` gives `undefined` when the calendar couldn't be read, never an empty list: `dropStale`
  (`src/store/nudges.ts`) takes an event that isn't in the list for one that is gone, and ends what quail wanted to say
  about it.
- `weather` has no switch: `src/keeper/watching.ts` opens it whenever the assistant runs.

### Wave 6: Receipts in the terminal

Ends with: **The first thing the owner uses**: whatever a chat adds to Reminders, Calendar or Notes has a receipt, and `/assistant back` takes it back, with the assistant off. Mail can be read by the keeper.

#### C7a. A session nobody watches

Core · wave 6 · **security-sensitive** · needs C5, C6b

**Read** 01-core 9.1 (1368-1469), 9.2 (1470-1487), 9.3 (1488-1549), 9.4 (1550-1561), 9.6 (1581-1595), 10.2 (1603-1629), 10.5 (1709-1745)

**Creates** `src/background/run.ts` · `src/background/packet.ts` · `src/background/budget.ts` · `src/modes/background.ts` · `src/modes/purposes/draft.ts` · `test/autonomy-background.test.ts` · `test/background-run.test.ts` · `test/background-budget.test.ts`

**Changes** `src/modes/index.ts` · `src/agent/session.ts` · `src/store/db.ts` · `src/interaction/lifecycle.ts` · `src/schedule/room.ts`

**Consumes**

```ts
// from C2c
interface BackgroundRun   // 01-core 1390-1413
interface BackgroundHost   // 01-core 1442-1458
interface RunEnd   // 01-core 1424-1437
export interface Finished { outcome: 'done' | 'more' | 'waiting' | 'blocked'; why?: string; picks: readonly string[]; }   // 01-core 1416
export interface Piece { heading: string; text: string; label: Label; }   // 01-core 1377
export interface LeftOut { kind: DataKind; count: number; }   // 01-core 1384
export type Purpose = 'initiative' | 'mission' | 'research' | 'demonstration' | 'tidy' | 'draft';   // 01-core 1374, changed: spec-recall 21
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export function keptBack(here: boolean, c: Carried): DataKind[];   // 01-core 1671
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
// from C3a
export function readState(): AssistantState;   // 01-core 1750
// from C6a
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
// from C5
export function backgroundRefusal(tool: ToolDef, args: Record<string, unknown>, o: { risk: Risk; label: string; openable: Openable; read: Label; shared: readonly DataKind[]; proposed: boolean; }): string | undefined;   // 01-core 1146
export function createActions(source: EffectSource): Actions;   // src/autonomy/actions.ts, called by src/modes/index.ts alone
```

**Produces**

```ts
export async function runBackground(config: Config, run: BackgroundRun, o: { signal: AbortSignal }): Promise<RunEnd>;   // 01-core 1463
export interface PurposeSpec { prompt: readonly string[]; tools: readonly string[]; steps: number; lookups: number; }   // 01-core 1491
export const PURPOSES: Readonly<Partial<Record<Purpose, PurposeSpec>>>;   // 01-core 1501
export const SHARED_LINES = …;   // whole at 01-core 1504-1513
export const BACKGROUND_LINE = 'Quail started this itself. Nobody is there to answer in this conversation.';   // 01-core 1514
export function packetFor(pieces: readonly Piece[], here: boolean, shared: readonly DataKind[]): { text: string; label: Label; leftOut: LeftOut[]; };   // 01-core 1554
export type Use = 'sort' | 'answer' | 'look';   // 01-core 1715
export interface Day { spent: number; unknown: number; most: number; }   // 01-core 1717
export function mayStart(use: Use, d: Day): boolean;   // 01-core 1727
createSession({ …, background?: BackgroundRun })   // src/modes/index.ts
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
```

**What to do**

- The table of 9.2 (what a background session has and hasn't) row by row. The first message goes the way of the daily briefing, so memory, titles and the search planner don't take it for the owner's words.
- `RunEnd.turnedAway` counts the calls that were not added because too many cards wait (missions 14): the runner must not take such a run for work done.
- `sessions.purpose IS NULL` joins the queries of lists, `quail -c` and search. When the owner writes in a background conversation, `purpose` is cleared and its label stays.
- Only the purpose `draft` is built here. Another one is refused: `Quail can't do this yet.`

**Tests**

- test/autonomy-background.test.ts: I1, every tool of every purpose with every action. test/background-run.test.ts: cut off and started again, `finds` are there and the effects find their keys; a run stops after the step that reached `NUMBERS.usd.run`.

**Accepted** Nothing the owner can see: no runner asks for one yet.

**Gate** Lead: the measure of 10.2 on Ornith with the bench of docs/performance.md (a chat of 20,000 tokens, a background run, the chat's next turn). Over 10 s, `NUMBERS.quietMs.person` becomes 5 minutes. Measuring hosted models costs about $5 and needs the owner's yes. Lead, with the first live run: whether Ornith goes on rightly after an answer that names several earlier acts of the same kind (C5).

**The reviewer asks** Can anything the session reads end up in `ownWords`, in a search, or in a list of the owner's conversations?

**Found while building the items before it**

- `createSession` has no `background` yet and always makes the `Actions` of a chat. Pass on `background`,
  `createActions` with the run's own source, made anew for each try, and `new Openable(most)` with the purpose's number
  of look-ups.
- Give the packet's label to the session yourself: `Session.run` notes a first message without `ownWords` as
  `UNLABELLED`, which says nothing of the mail in it.
- The `<context>` block says `UNATTENDED_LINE` in every session nobody watches (`src/modes/index.ts`). A background
  session has `BACKGROUND_LINE` in its place.
- Count the calls whose summary is `TOO_MANY_WAIT` (`src/interaction/refusals.ts`) for `RunEnd.turnedAway`.
- Write what was looked up to `finds`, and the job's id to `runs.job` and `effects.job`: the second try and `becauseOf`
  read them.

#### C11. Commands quail proposes

Core · wave 6 · **security-sensitive** · needs C8, C5

**Read** 01-core 4.1 (412-506), 5.4 (1035-1049), 11 (1746-1769)

**Creates** `src/autonomy/perform/command.ts` · `test/perform-command.test.ts`

**Changes** `src/autonomy/perform/index.ts` · `src/tools/shell.ts`

**Consumes**

```ts
// from C2c
interface Performer   // 01-core 922-945
export class NotDone extends Error {}   // 01-core 919
interface EffectDraft   // 01-core 846-858
interface BackgroundHost   // 01-core 1442-1458
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
```

**What to do**

- `run_command` gives an `effect` only while `background` is set. It always asks, and runs in the sandbox also after a yes. `look()` answers `'unsure'`.

**Tests**

- test/perform-command.test.ts: the whole command is on the card; the sandbox holds after a yes; a command killed at the limit is `unknown`.

**Accepted** A command that quail wants to run in the background is a card with the whole command on it, never something that has already happened.

**The reviewer asks** Can the text on the card and what runs differ by one byte?

#### A4a. The terminal: `/assistant`, the status line, `quail assistant`

Autonomy · wave 6 · **security-sensitive** · needs A2, A3

**Read** spec-autonomy 7.6 (1361-1376), 8.3 (1442-1479) · 01-core 16.5 (2817-2838)

**Creates** `src/interaction/slash/assistant.ts` · `src/cli/assistant.ts` · `src/util/editor.ts` · `test/slash-assistant.test.ts` · `test/cli-assistant.test.ts`

**Changes** `src/interaction/commands.ts` · `src/interaction/slash/index.ts` · `web/src/slashmenu.ts` · `test/layering.test.ts` · `test/parity-inventory.test.ts` · `test/interaction-commands.test.ts` · `test/web-slashmenu.test.ts` · `src/cli/commands.ts` · `test/parity/inventory.ts` · `src/interaction/slash/host.ts` · `src/ui/statusbar.tsx` · `src/ui/conflictdialog.tsx` · `src/ui/conflict.ts` · `src/ui/slash.ts` · `src/ui/editor.ts` · `src/ui/slash/context.ts` · `src/engine/host.ts` · `test/conflict-dialog.test.ts` · `test/statusbar.test.ts` · `src/cli/keep.ts` · `test/cli-commands.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from A1
export function leftSaid(ms: number): string;   // spec-autonomy 1039
export const daySaid = (ms: number) => …;   // spec-autonomy 1097
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface Desk   // 01-core 1222-1261
interface AssistantView   // 01-core 2469-2499
interface EffectView   // 01-core 2510-2541
export type Told = { ok: true; text: string } | { ok: false; text: string; needsPasskey?: true };   // 01-core 1219
```

**Produces**

```ts
/assistant [yes 12 | no 12 | back 41 | now 41 | wrong 41 | again 41 | settle 41 yes|no | did | may | pause [1h] | resume]
quail assistant [status] | setup | on | off | pause | resume | yes | no | edit | reply | back | now | settle | again | wrong | may … | did [41] | record
SlashHost.showAssistant?(): void   // src/interaction/slash/host.ts, beside showTune
```

**What to do**

- Whatever allows prints the whole card or sentence first, then asks. The first choice of a dialog is the one Enter and Esc take, so it is always **Not now**. Without a terminal on stdin each word that allows is refused.
- `quail assistant setup` asks core 16.4's two outcomes. `mail` needs IC and says `quail mail setup` until then.

**Tests**

- test/cli-assistant.test.ts, test/slash-assistant.test.ts: every word; `/assistant yes` can't answer without `confirm`; it works while a turn runs.

**Accepted** In any chat, "add milk to my reminders" ends in a row with `undo: /assistant back 41`, and that takes it back. `quail assistant did` lists it with who said yes. `/assistant` shows what waits.

**The reviewer asks** Can a script, a pipe or the model's own `run_command` give a yes?

**Found while building the items before it**

- `quail keep` says when it is paused, but not how to go on. Name the command for Resume in `SAID.paused` of
  `src/cli/keep.ts`. The sentence is also shown when config.toml can't be read, so it has to be true of that too.
- An open app doesn't hear that `quail assistant on` was typed in a terminal, until a wake, a setting saved in the app,
  or its next start. Say so in the answer.
- With Resume the assistant can be started for the first time. Give the lead a CHANGELOG line and a README row for
  `quail keep`, and the README's settings row without "but nothing can start that yet".

#### ID. Mail: reading

Initiative · wave 6 · **security-sensitive** · needs IB, IC, C8, IE2

**Read** spec-initiative 6.2 (1003-1062), 6.3 (1063-1133), 5.4 (937-946) · 01-core 12.3 (1985-2053), 14 (2245-2312) · spec-missions 14 (1921-1939)

**Creates** `src/mail/imap.ts` · `src/mail/parse.ts` · `src/mail/data.ts` · `src/keeper/sources/mail.ts` · `test/mail-parse.test.ts` · `test/mail-imap.test.ts` · `test/fixtures/mail`

**Changes** `src/keeper/sources/index.ts` · `src/mail/account.ts` · `src/mail/send.ts` · `src/mail/setup.ts` · `test/mail-cli.test.ts`

**Consumes**

```ts
// from C2c
interface Source   // 01-core 1828-1838
interface NewItem   // 01-core 1797-1813
type Writer   // 01-core 181-197
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
// from IB
export function inPlay(now: number): { external: string; uid: number; validity: number }[];   // spec-initiative 1564
// from IC
export interface MailAccount { address: string; user: string; imap: { host: string; port: number }; smtp: { host: string; port: number }; }   // 01-core 2257
export function mailAccount(config: Config): MailAccount | undefined;   // 01-core 2298
export function readMailPassword(account: MailAccount): string;   // src/mail/account.ts; throws when the password was saved for another account
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
```

**Produces**

```ts
export interface MailLink {   // spec-initiative 1007
  folders(): Promise<{ inbox: string; sent?: string; drafts?: string; archive?: string }>;
  open(path: string): Promise<{ validity: number; next: number }>;
  after(uid: number, max: number): Promise<{ mails: Fetched[]; left: number }>;
  state(uids: readonly number[]): Promise<Map<number, 'unread' | 'read' | 'gone'>>;
  change(signal: AbortSignal): Promise<void>;
  readonly closed: Promise<Error | undefined>;
  close(): Promise<void>;
}
export interface Fetched {   // spec-initiative 1021
  uid: number; at: number;
  read: boolean;
  headers: [name: string, value: string][];
  text: string;
  files: { name: string; type: string; bytes: number }[];
  report?: { text: string; returned: string };
}
export function connectMail(account: MailAccount, password: string, signal: AbortSignal): Promise<MailLink>;   // spec-initiative 1032
export function mailSource(config: Config, o: { inPlay(): readonly { external: string; uid: number; validity: number }[]; neverRead(): readonly string[]; }): Source;   // spec-initiative 1033
export const mailIn = …;   // whole at spec-initiative 1080-1099
export const mailOut = …;   // whole at spec-initiative 1100-1108
```

**What to do**

- `mailIn` is a strict object, and IH1 writes what sorting found into the row: give it `sorted: z.enum(['drop', 'digest', 'now']).optional()` now. `auto` is left out when it isn't so. Message-IDs have no angle brackets anywhere.
- `who` is only what the owner's own server proves (`trust`, DMARC); reading never marks a mail as read.
- The first look back: 14 days as `mail.old`, never `mail.new`.

**Tests**

- test/mail-parse.test.ts: every shape of test/fixtures/mail (invented), and that each row's `data` passes `mailIn`. test/mail-imap.test.ts: `cut()` in the middle and nothing is lost or doubled; UIDVALIDITY changes; nothing but reading in `box.asked`.

**Accepted** With `sources.mail` on, `quail assistant status` says `Quail last looked at your mail 1 minute ago.` In a chat on the local model, "what did Ana write today?" is answered.

**Gate** Owner: whether the server says at once that a mail came, and which name proves senders (17.2).

**The reviewer asks** What does a mail made by an attacker (two From headers, a forged Authentication-Results, 10 MB) put into `who`?

**Found while building the items before it**

- `readMailPassword(account)` refuses an account that isn't the one the password was saved for. The keeper runs for
  days, so read the settings again at each connection: `mailAccount(readConfig(configPath()))`.
- Take `connectionOptions(account).imap`, and load the package with `await import('imapflow')`: `test/mail-cli.test.ts`
  fails for a static import. Attach a listener for `error`, or a dropped line ends quail. `socketTimeout` is 45 seconds
  there: raise it for IDLE.
- imapflow gives a partial or damaged answer as if it were all of it. Search with `{ uid: true, strict: true }`, listen
  for the client's `messageLimit`, and don't take a UID that a FETCH leaves out for `gone` before the answer is known to
  be whole. `whole()` in `src/mail/send.ts` does the second. Move it to `src/mail/account.ts`, since `imap.ts` may not
  load `send.ts`.
- imapflow sets `specialUse` by a folder's name, at any depth, and in Gmail for the owner's labels too. Go by the rule
  of `roleOf` in `src/mail/send.ts`, also for the labels in `mail.labels`. Move it and `isGmail` to
  `src/mail/account.ts`.
- `mail.trust` matches a name that is the same, or that ends in `.` and the trusted one.
- A sender with a space, or of over 320 characters, can't be read back from a label. Pass the label through `savable()`,
  so that one such mail doesn't spoil its row.
- The first look puts the people of 500 sent mails into `correspondents`. Call `noteWritten` and `write` within one
  `inTransaction`, or a batch that is read again after a crash counts twice.
- `removeMail` in `src/mail/setup.ts` also deletes what this source keeps.
- Tests write the password file with `writePrivateFile(mailPasswordPath(), passwordText(account, password))`.
  `test/fakes/mail-server.ts` can already do most of what goes wrong: `arrives`, `asGmail`, `atMost`, `toSearch`,
  `report`, `cut`, `dropAtCommand`, `silentAtCommand`.
- README.md (**Your mail account**, the row of `[mail]`) and CHANGELOG.md say that nothing reads mail yet. Give the lead
  the new sentences.

### Wave 7: The assistant answers in a chat

Ends with: In a new chat, "what are you waiting for me to answer?" and "stop that mail" work from the rows. The desk is reachable over the protocol, and what matters wants a fresh passkey on the web.

#### C7b. The tools of a background session, sorting, and the chat tool `assistant`

Core · wave 7 · **security-sensitive** · needs C7a, C8, A1, IE2

**Read** 01-core 8 (1345-1365), 9.3 (1488-1549), 9.5 (1562-1580), 16.6 (2839-2863) · spec-autonomy 4.4 (750-756) · spec-missions 14 (1921-1939) · spec-watch 13 (917-935)

**Creates** `src/tools/assistant/assistant.ts` · `src/tools/assistant/inbox.ts` · `src/tools/assistant/free-time.ts` · `src/tools/assistant/draft-reply.ts` · `src/tools/assistant/later.ts` · `src/tools/assistant/ask-later.ts` · `src/tools/assistant/finish.ts` · `src/background/triage.ts` · `test/assistant-tools.test.ts` · `test/assistant-prefix.test.ts` · `test/background-triage.test.ts` · `test/fixtures/assistant/sentences.json`

**Changes** `src/llm/toolnames.ts` · `src/modes/index.ts` · `src/modes/background.ts` · `test/tool-names.test.ts` · `test/tool-treatment.test.ts` · `test/work-mode.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json` · `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
interface BackgroundHost   // 01-core 1442-1458
export interface InboxItem extends NewItem { id: number; got: number; }   // 01-core 1814
export const isOld = (i: Pick<InboxItem, 'at' | 'got'>): boolean => …;   // 01-core 1819
export interface NewWait { runner: RunnerName; ref: string; match: Match; since: number; until: number; group?: string; }   // 01-core 1851
type Match   // 01-core 1843-1849
export type DraftIntent = 'yes' | 'no' | 'thanks' | 'ask_for_time' | 'offer_times' | 'received' | 'follow_up';   // 01-core 1439
export const KINDS = …;   // with perDay: 20 for mail.file and mail.label, whole at 01-core 433-469
interface EffectDraft   // 01-core 846-858
// from C3a
export const WITHDRAW: string;   // SQL or text, whole at 01-core 3123
// from A1
export function whenSaid(when: string): string | undefined;   // spec-autonomy 1015
// from C5
export function createActions(source: EffectSource): Actions;   // src/autonomy/actions.ts, called by src/modes/index.ts alone
// from IE2
export function agendaNow(range: { from: number; to: number }): { looked: number; meetings: Meeting[] } | undefined;   // spec-initiative 357
// from C7a
export const PURPOSES: Readonly<Partial<Record<Purpose, PurposeSpec>>>;   // 01-core 1501
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
export async function runBackground(config: Config, run: BackgroundRun, o: { signal: AbortSignal }): Promise<RunEnd>;   // 01-core 1463
```

**Produces**

```ts
export async function triage(config: Config, items: readonly InboxItem[], wants: readonly { id: number; words: string }[], signal: AbortSignal): Promise<Sorted[]>;   // 01-core 1566
export interface Sorted { id: number; worth: 'drop' | 'digest' | 'now'; about: 'reply' | 'date' | 'money' | 'travel' | 'other'; want?: number }   // 01-core 1572
assistant { action: "status" | "mail" | "message" | "stop", to?, subject?, text?, id? }   // src/tools/assistant/assistant.ts
inbox, free_time, draft_reply, later, ask_later, finish: the table of core 9.3   // names and arguments fixed
```

**What to do**

- `ask_later` has `people?` and `look_for?` in its schema for every purpose, refused outside a mission (missions 14). The schemas of `finish`, `later` and `ask_later` are the same bytes everywhere.
- `mail` and `message` of the chat tool answer `Quail can't do this yet.` until A9; they are in the schema now, so the prefix changes once.
- `free_time` works on what the calendar source keeps (`agendaNow()` of IE2). With the source off it answers `Quail doesn't look at your calendar.`

**Tests**

- test/assistant-prefix.test.ts: I19. With the assistant off a chat's prompt and tools are byte for byte today's; two runs of one purpose share both.
- test/background-triage.test.ts: an id that wasn't asked for is dropped, a missing one is `digest`, an old item is never `now`.

**Accepted** In a new chat with the assistant on, "what are you waiting for me to answer?" is answered from the rows, and "stop that mail" holds one back.

**Gate** Lead: the 40 sentences on Ornith-1.5-35B-A3B, with and without the tool. It lands when the tool-call bench doesn't drop and 13 of the 15 call it with the right arguments.

**Found while building the items before it**

- Read `config.assistant.on` once, when the conversation is made, to decide whether it has the tool `assistant`: the
  setting applies at once, and the tools of a running conversation have to stay the same bytes.
- `todosForChat()` (`src/store/assistant.ts`) gives the to-dos a chat may be told as `named`, and `held` and `byQuail`,
  for which `todosCounted()` has the sentences. A to-do the owner said yes to that has mail in it is in `held`.

#### C10a. The protocol, and a passkey check for what matters

Core · wave 7 · **security-sensitive** · needs A3, C6b, C7a

**Read** 01-core 16.2 (2606-2669), 16.3 (2670-2690) · spec-autonomy 7.1 (1292-1316) · spec-recall 21 (1321-1335)

**Creates** `src/engine/assistant.ts` · `web/src/assistantclient.ts` · `test/engine-assistant.test.ts` · `test/web-fresh.test.ts`

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `src/engine/protocol/events.ts` · `src/engine/protocol/errors.ts` · `src/engine/protocol/frames.ts` · `src/engine/data.ts` · `src/engine/hub.ts` · `src/engine/channel.ts` · `src/web/auth.ts` · `src/web/passkeys.ts` · `src/web/server.ts` · `src/web/wschannel.ts` · `src/cli/web.ts` · `electron/engine-core.ts` · `web/src/webauthn.ts` · `web/src/connection.ts` · `macos/QuailProtocol/Sources/QuailProtocol/EventShapes.swift` · `macos/QuailProtocol/Sources/QuailProtocol/Frames.swift` · `docs/web/browser-contract.md` · `test/desktop-data.test.ts` · `docs/web-seam.md` · `docs/desktop/app.md`

**Consumes**

```ts
// from C2c
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface Desk   // 01-core 1222-1261
export type Surface = 'desktop' | 'terminal' | 'passkey' | 'web' | 'phone';   // 01-core 1212
export const isStrong = (on: Surface): boolean => …;   // 01-core 1216
export const mayGrant = (on: Surface): boolean => …;   // 01-core 1214
export type Told = { ok: true; text: string } | { ok: false; text: string; needsPasskey?: true };   // 01-core 1219
interface AssistantView   // 01-core 2469-2499
// from C6b
export class KeptBack extends Error { readonly kinds: readonly DataKind[] }   // src/llm/share.ts
```

**Produces**

```ts
export const assistantFrame = …;   // whole at 01-core 2614-2622
DataContext.surface(): Surface   // src/engine/data.ts
serveSocket(…, fresh: () => boolean)   // src/web/wschannel.ts
ERROR_CODES gains 'needsPasskey'; CAPABILITIES gains 'assistant'
export const NEEDS_STRONG: RegExp;   // src/engine/data.ts
approval.requested gains `shown?: EffectShown`; tool_end's result gains `effect?: number`
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
```

**What to do**

- `settleAfterStart` of the desk (A3) runs once, 5 minutes after `startEngine` and `serveWeb`, whether the assistant is on or
  not (core 5.3).
- The table of 16.2 as it is after spec-autonomy: without `assistant.checked`, whose place `assistant.goOn` takes in A5. The two optional shapes land here with their Swift side and their fixtures, so A4b changes no protocol file.
- `NEEDS_STRONG` as in 16.2. `OPERATOR_ONLY` in `src/engine/data.ts` has `mail.*` already and gains `live.wakeWord`.
  `OPERATOR_FOR_NOW` beside it goes: it refuses a browser every change to `assistant.*`, `sources.*`, `share.*` and
  `models.assistant` before anything else is asked, also turning something off.
- `assistant.mailSetup` is logged without its params.
- The frame goes out at most twice a second and has no word of the owner's in it. `quail web` answers `elsewhere` and refuses `assistant.on` and `sources.*`.

**Tests**

- test/engine-assistant.test.ts: who may call each method, over the real hub, for an operator, a browser and a browser five minutes after its passkey; an answer that came twice is done once.
- test/web-fresh.test.ts: the challenge is tied to the sign-in, runs out, and starts no session. test/desktop-protocol.test.ts: the new counts.

**Accepted** From quail.fly the owner can't turn a source on without confirming with their passkey, and can turn one off at once.

**The reviewer asks** Every method and every `config.set` key: what can a browser tab with a stolen cookie do?

**Found while building the items before it**

- `isOperatorOnly` in `src/engine/data.ts` also decides `editable` in `config.fields`: a browser has to see these
  settings as ones it can change. Then change the refusals in `test/desktop-data.test.ts` and the sentences in
  `docs/web-seam.md` and `docs/desktop/app.md`. Two places in README.md say it too: the settings row and the paragraph
  on what the app can change. Give the lead those.
- The keeper is a local in `startEngine` (`electron/engine-core.ts`) and hears only that a setting was saved
  (`onSetting`). Poke it with `resume` or `row` after the desk changed something, and give the parts `changed` before
  `withFeatures`.
- The Extensions page doesn't show `permissions` and `sandbox` of an MCP server (`McpServerDefinition`), and the engine
  keeps them when a server is edited. Leave that as it is.

### Wave 8: Mail with a card, Undo everywhere

**Landed** 2026-12-29: C10b, A4b, A5 and A9. Still to try: the owner's gates (the notification and its buttons; a mail
to a second address of their own), and "answer Ana" in a chat, which needs C7b's chat tool to call `mailDraft()`.

Ends with: "Answer Ana that Thursday works" gives a card and then one mail. Cards and Undo look the same in the terminal, in Quail.app and on quail.fly. The menu bar has Pause.

#### C10b. Notifications, the menu bar, open at login

Core · wave 8 · not security-sensitive · needs C10a

**Read** 01-core 16.7 (2864-2888), 12.1 (1772-1958) · spec-initiative 15 (1798-1815)

**Creates** `src/util/openatlogin.ts` · `test/desktop-assistant.test.ts`

**Changes** `electron/main.ts` · `electron/messages.ts` · `electron/engineproc.ts` · `electron/engine-core.ts` · `electron/presence.ts` · `electron/menu.ts` · `src/keeper/keeper.ts` · `src/schedule/plist.ts` · `scripts/desktop-package.mjs` · `test/desktop-package.test.ts` · `test/desktop-presence.test.ts`

**Consumes**

```ts
// from C2c
type AssistantNotice   // 01-core 1948-1956
export type KeeperState = 'off' | 'starting' | 'working' | 'paused' | 'elsewhere';   // 01-core 1910
export interface Presence { state: 'typing' | 'pause' | 'away' | 'locked'; since: number; back?: number; }   // 01-core 1904
// from C3a
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
// from C8
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from A3
export function noticeText(n: AssistantNotice, details: boolean): { title: string; body: string };   // src/interaction/assistant.ts
export function createDesk(config: Config, changed?: () => void): Desk;
// from C10a
export const assistantFrame = …;   // whole at 01-core 2614-2622
```

**Produces**

```ts
EngineToMain: { type: 'assistant', state, waiting, held, recording } | { type: 'notice', notice: AssistantNotice }   // electron/messages.ts
MainToEngine: { type: 'assistant', do: 'pause' | 'resume' | 'takeBack' | 'react' | 'screen', id?, reaction? } | { type: 'presence', state, since, back? }
export function setOpenAtLogin(on: boolean, app: string): void;   // src/util/openatlogin.ts
```

**What to do**

- A notification can stop something. None allows anything. By default it names nothing private.
- `NSUserNotificationAlertStyle` = `alert` in the Info.plist scripts/desktop-package.mjs writes.

**Tests**

- test/desktop-assistant.test.ts: each row of 16.7's table, in quiet hours, with details off, twice within 10 minutes; **Stop** reaches `takeBack`.

**Accepted** When something waits, one notification says `Quail is waiting for you`. The menu bar has **Pause the Assistant**, and a glyph while something records.

**Gate** Owner: the notification and its buttons in the installed app (initiative 17.1).

**Found while building the items before it**

- `electron/engine-core.ts` gives the keeper a fixed presence, `{ state: 'locked' }`, so that no hold runs out in the
  app. Put what the main process says in its place, and call `poke('row')` when it changes.
- The keeper asks for a notice only when a hold starts again (`held` with `again`), and for `unknown` and `source`. The
  first `held` and the `waiting` notices are left for this item.

#### A4b. Cards and Undo in a chat, on all three surfaces

Autonomy · wave 8 · **security-sensitive** · needs A2, A3, C10a

**Read** spec-autonomy 1.6 (191-215), 8.1 (1379-1399)

**Creates** `test/effect-cards.test.ts`

**Changes** `src/agent/events.ts` · `src/agent/toolcall.ts` · `src/agent/toolrunner.ts` · `src/agent/request.ts` · `src/engine/host.ts` · `src/interaction/approvals.ts` · `src/interaction/replay.ts` · `src/interaction/blocks.ts` · `src/interaction/reduce.ts` · `src/ui/approvalbox.ts` · `src/ui/components.tsx` · `web/src/approval.ts` · `web/src/views/ApprovalCard.tsx` · `web/src/views/Transcript.tsx` · `web/src/app.css` · `test/approvalbox.test.ts` · `test/web-approval.test.ts` · `test/desktop-hub.test.ts`

**Consumes**

```ts
// from C2c
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
// from C10a
approval.requested gains `shown?: EffectShown`; tool_end's result gains `effect?: number`
```

**Produces**

```ts
ApprovalRequest.shown?: EffectShown; ToolResult.effect?: number   // src/agent/events.ts; the second is there since C5, in src/tools/registry.ts
export function shownEffect(m: StoredMessage): number | undefined;   // src/agent/request.ts
```

**What to do**

- `shown` goes through `inPlainSight` in `HubHost.approve()` (src/engine/host.ts:2138), field by field. With `shown`, `args` and `preview` are left out.
- A request with a reason offers no "always" and no "don't ask again".
- `ToolResult.effect` goes the way `shownImages` goes and never to the model. The protocol shapes are in C10a already: this item changes no protocol file.

**Tests**

- `shown` is drawn whole on both and hides nothing; a conversation opened again has its Undo; a row undone last week says `Put back` and has no button.

**Accepted** A card for an event names its calendar, its time and its length. The row afterwards has **Undo** in Quail.app, on quail.fly and, as a command, in the terminal.

#### A5. The last two methods, receipts by id, and what comes late

Autonomy · wave 8 · **security-sensitive** · needs C10a

**Read** spec-autonomy 7.1 (1292-1316) · 01-core 16.2 (2606-2669)

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `src/engine/assistant.ts` · `web/src/assistantclient.ts` · `test/engine-assistant.test.ts` · `test/web-late-changes.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
Desk has goOn(grant: number): Told and not checked()   // A4: no spot checks
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
```

**Produces**

```ts
assistant.notNow { effect, forGood? }; assistant.goOn { grant }; assistant.receipts { before?, find?, ids? }   // ids: at most 50
```

**What to do**

- `goOn` takes the place of core's `assistant.checked`, so the count is what core 16.2 says.

**Tests**

- each method's rule in web/src/late.ts, over a socket that was gone for a minute.

**Accepted** Nothing new to see: A6 uses it.

**Landed** with only `assistant.goOn` new (notNow and receipts were there already), as protocol 1.34. The parity
inventory has no rows per method, so `test/parity/inventory.ts` and `docs/parity/inventory.*` move to A6, with the
Assistant page.

#### A9. Mail: answer, send, draft

Autonomy · wave 8 · **security-sensitive** · needs A1, A4a, IC, ID, C7b

**Read** spec-autonomy 3.6 (423-649), 4.4 (750-756) · 01-core 5.4 (1035-1049), 14 (2245-2312)

**Creates** `src/tools/assistant/mail.ts` · `src/autonomy/perform/mail.ts` · `test/perform-mail.test.ts`

**Changes** `src/mail/send.ts` · `src/autonomy/perform/index.ts` · `src/tools/assistant/assistant.ts` · `src/modes/background.ts` · `src/tools/assistant/effecttools.ts` · `test/effect-kinds.test.ts` · `test/layering.test.ts`

**Consumes**

```ts
// from C2c
interface EffectDraft   // 01-core 846-858
interface Performer   // 01-core 922-945
export function keyOf(cause: string, e: Pick<Shown, 'kind' | 'scope' | 'recipients'>, digest: string, nth: number): string;   // 01-core 728
// from A1
export function whyNoOffer(c: Call): string | undefined;   // spec-autonomy 941
export function whenSaid(when: string): string | undefined;   // spec-autonomy 1015
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
// from IC
export function openOutbox(account: MailAccount): Promise<Outbox>;   // 01-core 2301
interface OutgoingMail   // 01-core 2265-2275
interface Outbox   // 01-core 2278-2293
export function mailAccount(config: Config): MailAccount | undefined;   // 01-core 2298
// from C5
export function effectTool(name: string): ToolDef | undefined;   // spec-autonomy 661
// from C7a
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
// from ID
export const mailIn = …;   // whole at spec-initiative 1080-1099
```

**Produces**

```ts
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
```

**What to do**

- The address comes from the row in the inbox, never from the text. The Message-ID is made from the key; `act()` looks for it in Sent before it sends. `receipt.ref.messageId` has no angle brackets (initiative 15.5).
- `src/mail/send.ts` is imported by perform/mail.ts and src/mail/setup.ts alone (I18): see `test/layering.test.ts`.

**Tests**

- test/perform-mail.test.ts against test/fakes/mail-server.ts: a line lost after `DATA` gives one mail; two people of whom one is refused; `stale` when Ana wrote again.

**Accepted** In a chat: "answer Ana that Thursday at one works" gives a card with her address, the subject and the whole text. After **Yes** it is in Sent once, and the row says so.

**Gate** Owner: try 5, a mail to a second address of their own.

**The reviewer asks** What is left behind when it dies here?

**Found while building the items before it**

- Read the settings again right before `openOutbox`: it throws `NotDone` when the account isn't the one the password was
  saved for.
- `inSent` throws an ordinary error when it can't tell. Decided: a search that was refused, damaged or partial is
  `NotDone`, `Quail couldn't look in Sent, so it sent nothing. Try again.` The look before the first send stays, since a
  database that was put back may have sent the mail already: the key is the same in both, a row's number is not. An
  account without any Sent folder: it sends, and the receipt ends with `Your mail account has no Sent folder, so no copy
  was kept.` There `look()` says `unsure` always, so a send that broke off is `unknown`.
- A failing `append('sent')` after a send must not make the row `failed`: the mail is out. In Gmail it does nothing,
  since Gmail keeps what it sends.
- `removeDraft` throws `NotDone` where there is no Drafts folder.
- `OutgoingMail` has no name of the sender, so From is the address alone. Only `send` takes a signal; the others end
  after 45 seconds without a word from the server.
- Until C10b the app tells the keeper that the owner is always away, so no hold runs out there: a mail under a standing
  yes waits, and nothing is lost.

### Wave 9: The Assistant page

**Landed** 2026-12-29: A6 and IF1, with C7b of wave 7, which had been left out. Still to try: the page in light and
dark, the notification's `show` and `failed` events in the signed app (an unanswered one counts as shown), the menu
bar's Going out and Stop, and the 40 sentences of `test/fixtures/assistant/sentences.json` on Ornith.

Ends with: The owner sees on one page what waits, what goes out and what quail did, each with its Undo. Interruptions have one gate: six in 24 hours, none at night.

#### A6. The Assistant page: what happens

Autonomy · wave 9 · **security-sensitive** · needs A5, A4b

**Read** spec-autonomy 1.3 (140-159), 1.4 (160-179), 1.5 (180-190), 7.2 (1317-1328), 7.3 (1329-1336), 7.4 (1337-1350), 8.2 (1400-1441) · 01-core 16.4 (2691-2816)

**Creates** `web/src/views/Assistant.tsx` · `web/src/views/assistant/Cards.tsx` · `web/src/views/assistant/EditFields.tsx` · `web/src/views/assistant/Receipts.tsx` · `web/src/assistant.ts` · `test/web-assistant.test.ts`

**Changes** `web/src/router.ts` · `web/src/sidebar.ts` · `web/src/main.tsx` · `web/src/tabtitle.ts` · `web/src/icons.ts` · `web/src/views/Shell.tsx` · `web/src/app.css` · `test/web-sidebar.test.ts`

**Consumes**

```ts
// from A1
export function leftSaid(ms: number): string;   // spec-autonomy 1039
export function didLines(rows: readonly Did[], home: string): { text: string; effects: number[] }[];   // spec-autonomy 1191
// from A3
interface AssistantView   // 01-core 2469-2499
interface EffectView   // 01-core 2510-2541
interface QuestionView   // 01-core 2543-2552
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from A4b
export function shownEffect(m: StoredMessage): number | undefined;   // src/agent/request.ts
```

**Produces**

```ts
export function countdown(due: number, viewNow: number, since: number): string; export function cardButtons(v: EffectView): readonly EffectView['can'][number][]; export function groupedByRun(v: readonly EffectView[]): EffectView[][]; export function foldedBody(body: string): { lines: number; folded: boolean }   // web/src/assistant.ts, pure; the spec names the last three without a signature
export function useAssistant(): AssistantView | undefined;   // web/src/views/Assistant.tsx
```

**What to do**

- Text from others is a text node. A body over 20 lines is folded, and **Do it** can't be pressed before it was opened.
- The number in the sidebar is `waiting + questions + unknown`.

**Tests**

- test/web-assistant.test.ts: `countdown` with a page clock 5 minutes off and after a sleep; `<b>` in a mail is text; on the web a card has no **from now on**.

**Accepted** The owner opens **Assistant** in the app or on the web and sees what waits, what goes out with the time left, and everything quail did, each with **Undo**.

**The reviewer asks** Can text from a mail pass for a row, a button or a heading of the card?

#### IF1. One gate for every interruption

Initiative · wave 9 · not security-sensitive · needs IA, IB, C10b

**Read** spec-initiative 4.6 (741-804), 10 (1574-1605), 11.5 (1681-1704), 15 (1798-1815), 17 (1832-1846)

**Creates** `src/initiative/notices.ts` · `src/initiative/nudges.ts` · `test/initiative-notices.test.ts`

**Changes** `src/keeper/runners.ts` · `src/keeper/keeper.ts` · `electron/main.ts` · `electron/messages.ts` · `electron/engineproc.ts` · `electron/engine-core.ts` · `test/desktop-assistant.test.ts`

**Consumes**

```ts
// from C2c
interface Runner   // 01-core 1882-1901
type AssistantNotice   // 01-core 1948-1956
// from IA
type Asks   // spec-initiative 751-756
export type Way = 'sound' | 'silent' | 'bar' | 'summary' | 'wait';   // spec-initiative 762
export function wayOf(a: Asks, m: Moment, between: boolean): Way;   // spec-initiative 765
export const counts = (a: Asks, way: Way): boolean => …;   // spec-initiative 781
export function atBreak(s: Between): boolean;   // spec-initiative 714
export function presenceStep(was: Presence | undefined, idleMs: number, locked: boolean, now: number): Presence;   // spec-initiative 691
// from IB
export const ASK: string;   // SQL or text, whole at spec-initiative 1533
export const WENT: string;   // SQL or text, whole at spec-initiative 1535
export const TOLD: string;   // SQL or text, whole at spec-initiative 1538
export const REFUSED: string;   // SQL or text, whole at spec-initiative 1537
// from C8
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from C10b
EngineToMain: { type: 'assistant', state, waiting, held, recording } | { type: 'notice', notice: AssistantNotice }   // electron/messages.ts
```

**Produces**

```ts
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
export function askNotice(n: AssistantNotice): void;   // src/initiative/notices.ts; macParts().notify is this
MainToEngine gains { type: 'noticed', row: number, ok: boolean }; EngineToMain's notice gains `way: Way` and `row: number`
```

**What to do**

- Only the ref `notices` here. A card, a held mail and a nudge count in one number: `NUMBERS.nudges.day`.
- `noticed` with `ok: false`, or none in 10 seconds: `REFUSED`, so it doesn't count.

**Tests**

- five features ask at once; the limit 0; quiet hours; a notification that failed; the Mac locked.

**Accepted** Quail interrupts at most six times in 24 hours, never at night, whatever it is about. Cards keep to it too.

**Gate** Owner: whether macOS says `show` and `failed` in the installed app, and what a Focus does (17.1). The builder's first try is that, with notifications off.

**Found while building the items before it**

- Use the functions of `src/store/nudges.ts` and not its statements: `addNotice`, `openNotices`, `endNotice`,
  `dropNotice`, and `lastNotice(name)` for the 10 minutes and the row's id. `REFUSED` alone has no function yet.
- `showNudge` writes the row in `notices` itself, so there is no `addNotice` for a nudge. It gives false for the way
  `wait`.
- `macParts().notify` does nothing yet: what `quail keep` has to say goes nowhere until this item.
- Nothing empties `nudges` and `notices` yet. Decided: this item adds a task to `src/keeper/daily.ts` and `DAILY`. After
  `NUMBERS.keepDays` a nudge that is over (`ended` or `silent`) loses `body`, `about` and what the model said in `said`,
  and gets `trimmed`; its title, topic, times and the owner's reaction stay, since the rules learn from them. A row of
  `notices` older than that is deleted: only the day's limit and the 10-minute rule read them.

### Wave 10: Setup, and what quail may do

**Landed** 2026-12-29: A7 and IF2. Setup shows the mail form first, with only No beside it, until mail is connected
(the drafts starter refuses without an address). Still to try: the first evening of core 1 in the installed app, Later
and Not this kind on a signed app's notification, and no nudge in the first two minutes after a wake.

Ends with: The first evening of core 1: **Turn on the assistant**, two questions, and the page says what quail looks at, may do and shares. A nudge comes at the next pause and never twice.

#### A7. The Assistant page: what quail may do, and setup

Autonomy · wave 10 · **security-sensitive** · needs A6, IC

**Read** spec-autonomy 1.1 (84-119), 1.2 (120-139), 5.1 (759-820), 5.6 (1209-1238), 6.2 (1257-1273), 8.2 (1400-1441) · 01-core 16.4 (2691-2816)

**Creates** `web/src/views/assistant/Standing.tsx` · `web/src/views/assistant/Sources.tsx` · `web/src/views/assistant/Setup.tsx` · `test/web-assistant-setup.test.ts`

**Changes** `web/src/assistant.ts` · `web/src/views/Assistant.tsx` · `web/src/app.css`

**Consumes**

```ts
// from C2c
export function missing(o: Outcome, s: SetUp): string | undefined;   // 01-core 2783
// from A1
export function grantSentence(d: GrantDraft, o: SaidWith): string;   // spec-autonomy 1114
export function stageSaid(s: Stage): { stage: string; why?: string };   // spec-autonomy 1168
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
// from IC
export async function setUpMail(o: { address: string; password: string; user?: string; imap?: { host: string; port: number }; smtp?: { host: string; port: number }; said?(line: string): void; signal: AbortSignal }): Promise<{ ok: boolean; text: string }>;   // src/mail/setup.ts: behind the terminal's form and the page's
// from A3
interface GrantView   // 01-core 2554-2570
export interface OfferView { from: { effect: number }; said: string; record: string; covers: string; stillAsks: string; }   // 01-core 2572
interface StarterView   // 01-core 2582-2591
interface SourceView   // 01-core 2593-2600
export interface OutcomeView { name: Outcome['name']; asks: string; say?: 'yes' | 'here' | 'no'; missing?: string; }   // 01-core 2501
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from A6
export function useAssistant(): AssistantView | undefined;   // web/src/views/Assistant.tsx
```

**What to do**

- A starter with a place shows a list and, where `typed`, a field. The sentence under it is made by `grantSentence` in
  the page's bundle, from what `widened()` gives when there is a live yes for the same place: a new yes keeps what the
  old one allowed, and the owner has to read all of it.
- Setup asks by outcome. **Turn on** isn't there while `missing()` names something. The mail form sends one request that is in no log.

**Tests**

- test/web-assistant-setup.test.ts: each answer of the two outcomes, with and without a model on this Mac; `goOn`; ending and **Allow it again**.

**Accepted** The first evening: the owner presses **Turn on the assistant**, answers two questions and sees what quail looks at, what it may do by itself, and what of theirs goes to which model.

**The reviewer asks** One who looks only for a way to a grant from the web or a phone.

**Found while building the items before it**

- `setUpMail`, `testMail` and `removeMail` (`src/mail/setup.ts`) are ready for the page and give `{ ok, text }`, never
  the password. Only `src/engine/assistant.ts` and `src/cli/mail.ts` may load that file.
- Don't let the page change `mail.address`, `mail.imap` or `mail.smtp` by themselves: quail then refuses the saved
  password and names `quail mail setup`.

#### IF2. Speaking at the right moment

Initiative · wave 10 · not security-sensitive · needs IF1

**Read** spec-initiative 4.2 (500-647), 4.3 (648-660), 4.5 (678-740), 10 (1574-1605), 11.5 (1681-1704)

**Creates** `src/initiative/deliver.ts` · `test/initiative-deliver.test.ts` · `test/initiative-cards.test.ts`

**Changes** `src/initiative/nudges.ts` · `electron/main.ts` · `electron/engineproc.ts` · `test/desktop-assistant.test.ts`

**Consumes**

```ts
// from IA
export function channelFor(w: Weighed, m: Moment): Choice;   // spec-initiative 609
export function worthOf(w: Weighed, m: Moment, channel: Channel): number;   // spec-initiative 598
interface Moment   // spec-initiative 564-574
// from IB
export function openNudges(state: 'new' | 'ready', now: number): Nudge[];   // spec-initiative 1554
export function chooseChannel(id: number, channel: Channel, weighed: NudgeWeighed, now: number): boolean;   // spec-initiative 1555
export function showNudge(id: number, o: { now: number; digest?: number; way: Way; counts: boolean }): boolean;   // spec-initiative 1557
export function dropStale(now: number, agenda: ReadonlyMap<string, { readonly rev: string }>): number;   // spec-initiative 1561
export function react(id: number, reaction: Reacted, on: Surface, now: number, digestAt?: number): boolean;   // spec-initiative 1562
export const EXPIRE: string;   // SQL or text, whole at spec-initiative 1497
export const OLD_CARDS: string;   // SQL or text, whole at spec-initiative 1501
export const SETTLED: string;   // SQL or text, whole at spec-initiative 1490
// from IF1
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
export function askNotice(n: AssistantNotice): void;   // src/initiative/notices.ts; macParts().notify is this
```

**What to do**

- The refs `deliver` and `seen`. The other refs of the table in 10 come with the item that makes their rows: G `agenda`, `way`, `sent`, `follow`, `bounce`; H2 `gaveup`; J `digest`, `old`; I `missing`. src/initiative/nudges.ts is a table from ref to function, one line each.
- **Later** and **Not this kind** on the notification reach `react`.

**Tests**

- test/initiative-deliver.test.ts on the fake clock with rows made by hand: the Monday of 1.1 with the exact words. test/initiative-cards.test.ts: 15 drafts nobody answers over 15 days, never more than 5 waiting.

**Accepted** A nudge made by hand in a test profile comes as a notification at the next pause, and never twice.

**Found while building the items before it**

- The order for a row: `weigh(row, facts)`, then `channelFor(w, moment)`, and `reasonOf(w, choice)` is what is stored as
  `because`. `channelFor` alone only knows `held-down`; `reasonOf` names what did it.
- `weigh()` can't check its facts. `sender.known` is also true after the tone `sooner` for that person, and `accepted`
  after the tone `event:<uid>` with `sooner`. `tones` are the live ones alone (`liveTones`). Without `sender` or
  `accepted` a row comes in the summary at most. `said.asked` is set from the owner's press and never from a model.
- `Moment.quietUntil` comes from `quietEnds(config, now)` in `src/autonomy/quiet.ts`, which the keeper uses too.
- Run `SETTLED` before anything is shown, also before the summary. Showing sets `shown` anew, and then a card that was
  answered before no longer ends its line.
- Give `react` the time of the next summary as `digestAt` with `later`, or the line always comes back after two hours.
  `quiet` and `done` only end the line: writing the tone (`addTone`) and taking back the cards is for the caller.
- A nudge the owner put off with **Later** is `ready` and has `shown` set. That its mail was read elsewhere changes
  nothing any more: leave out `elsewhere: 'read'` for it, and don't `DEMOTE` it.
- Give `dropStale` the whole window of the calendar, and don't call it when `agendaNow()` gives `undefined`.

### Wave 11: Time to leave

**Landed** 2026-12-30: C13a, IG and IH1. Decided: a held card's push says a relative time ("in 12 minutes"), not the
server's clock; `phones` lists `{ passkey, reached }` and C13b counts only phones whose passkey is in phone_keys (a
`null` passkey never counts); a change is the owner's when the event has no other guests and is accepted (a shared,
writable calendar's change to such an event stays quiet: Calendar doesn't say it is shared); sort-made lines are capped
at digest whatever tones say; a wish naming a sender keeps only on a `sure` fit (II: store addresses or domains, not
names); `src/initiative/sender.ts` is the one label-checked sender, and deliver uses it (IH2's look must too). Not built:
"Snow is forecast." on a leave reminder; IH2 must take back a sort line of `mail:<thread>` on tell/finish. Still to
try: three leaving times (17.4), the phone page after a deploy (TZ no longer needed), sorting with Ornith and with it
stopped.

Ends with: Quail says by itself when to leave, that a meeting moved and that two overlap, with no model. New mail is sorted. The phone's page shows what the Mac posted.

#### C13a. The doorbell on the server, and the push

Core · wave 11 · **security-sensitive** · needs C10a, A7

**Read** 01-core 12.6 (2090-2202)

**Creates** `src/web/doorbell.ts` · `src/web/push.ts` · `test/fakes/doorbell.ts` · `test/doorbell-server.test.ts` · `test/web-push.test.ts` · `web/src/doorbell.ts` · `web/src/views/assistant/Phone.tsx`

**Changes** `src/web/server.ts` · `src/web/auth.ts` · `src/store/db.ts` · `web/src/views/Assistant.tsx` · `docs/web/browser-contract.md`

**Consumes**

```ts
// from C2c
interface Posted   // 01-core 2100-2118
type PhoneAnswer   // 01-core 2121-2129
export const signedText = (p: Pick<Posted, 'name' | 'nonce'>, say: 'yes' | 'reply', text = ''): string => …;   // 01-core 2141
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
// from C10a
serveSocket(…, fresh: () => boolean)   // src/web/wschannel.ts
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
```

**Produces**

```ts
PUT /api/doorbell/cards · GET /api/doorbell/answers?after=<n> · GET /api/doorbell/keys · GET /api/doorbell/cards · POST /api/doorbell/answer · GET /api/push/key · POST /api/push/subscribe, /unsubscribe
```

**What to do**

- The list is in memory only: never in the server's database, a log or a file. The one table is `web_push` (endpoints and the VAPID key).
- An endpoint is taken only at the hosts named in 12.6. The push only opens the page and has no buttons.

**Tests**

- test/web-push.test.ts: port of webpush.mjs against the vectors of RFC 8291. test/doorbell-server.test.ts: 31 cards, 201 KB, another sign-in, a restart empties the list; a phone that sent an answer while the Mac sleeps is told so.

**Accepted** The page `/assistant` on the phone draws what the Mac posted, or says when the Mac was last heard.

**The reviewer asks** What of the owner's is still on the server's disk after a day?

#### IG. Time to leave, what moved, what overlaps

Initiative · wave 11 · not security-sensitive · needs IE2, IF2, ID, C6a

**Read** spec-initiative 2.2 (224-249), 3.3 (421-453), 3.4 (454-467), 11.6 (1705-1715)

**Creates** `src/initiative/rules.ts` · `src/initiative/travel.ts` · `test/initiative-rules.test.ts` · `test/initiative-travel.test.ts`

**Changes** `src/initiative/nudges.ts` · `src/tools/location/route.ts`

**Consumes**

```ts
// from C3a
export function ofLiveMission(inbox: number): boolean;   // false until M1b
// from C6a
Config.assistant: { on, initiative, quietHours, digests, spendPerDay, noticeDetails, phone, openAtLogin, travelBy: 'off' | 'car' | 'bike' | 'foot', travelFrom }
// from IA
export function leaveAt(start: number, wayMs: number): { leave: number; tell: number };   // spec-initiative 727
// from IB
export function addNudge(n: NewNudge, now: number): number | undefined;   // spec-initiative 1553
// from IE2
export function agendaNow(range: { from: number; to: number }): { looked: number; meetings: Meeting[] } | undefined;   // spec-initiative 357
interface Meeting   // spec-initiative 263-284
export const isStill = (a: About, now: ReadonlyMap<string, Pick<Meeting, 'rev'>>): boolean => …;   // spec-initiative 332
export interface About { events: readonly { external: string; rev: string | null }[]; way?: string; }   // spec-initiative 325
// from ID
export const mailIn = …;   // whole at spec-initiative 1080-1099
// from IF1
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
```

**Produces**

```ts
export interface Way { from: string; to: string; seconds: number; by: 'car' | 'bike' | 'foot' }   // spec-initiative 424
export async function wayTo(config: Config, place: string, from: string | undefined, signal: AbortSignal): Promise<Way | undefined>;   // spec-initiative 426
export function isAddress(place: string): boolean;   // spec-initiative 428
export function wayKey(from: string, by: 'car' | 'bike' | 'foot'): string;   // spec-initiative 430
refs `agenda`, `way:<key>`, `sent:<thread>`, `follow:<messageId>`, `bounce:<messageId>` of nudgesRunner
```

**What to do**

- Only events the owner made or said yes to may interrupt or be sent to the map. Rows of a live mission are skipped (`ofLiveMission`).
- `quail config set assistant.travelFrom` works from here on; without it quail says when a thing starts, not when to leave.

**Tests**

- test/initiative-rules.test.ts: each line of 2.2, and what must make nothing: own changes, all-day events, a declined one; a place corrected twice gives one reminder that is right.

**Accepted** Twenty minutes before the owner has to leave: `Leave by 13:20 for the dentist.` When a meeting moves or two overlap, they hear it once. No model is needed for any of it.

**Gate** Owner: leaving times for three places they know (17.4).

**Found while building the items before it**

- Use the keys of spec-initiative 2.2 to the letter. `weigh()` lets `bounce|<messageId>` and `want|<id>|missing`
  interrupt by their key alone. Any other row made by a rule stays in the summary, unless it is of the kind `leave`,
  `moved` or `clash` and `accepted` is true.
- `whyWords()` says "24 minutes by car from Storgatan 1" only when it is given `from`, `seconds` and `by`. Decided: they
  are kept in the row's `about`, as `About.travel?: Way`, beside the key `About.way`. No new column. `isStill` doesn't
  look at it, a row from before has none, and it goes when the row is trimmed.
- `withdrawNudges` takes back cards that wait, not held ones. For those call `withdraw()` of `src/store/assistant.ts`.

#### IH1. Sorting the mail

Initiative · wave 11 · **security-sensitive** · needs ID, IF2, C7b

**Read** spec-initiative 5.1 (807-847), 10 (1574-1605) · 01-core 9.5 (1562-1580)

**Creates** `src/initiative/initiative.ts` · `src/initiative/sort.ts` · `test/initiative-sort.test.ts`

**Changes** `src/background/triage.ts` · `src/keeper/runners.ts`

**Consumes**

```ts
// from C2c
interface Runner   // 01-core 1882-1901
// from C3a
export function ofLiveMission(inbox: number): boolean;   // false until M1b
// from IA
export const wish = …;   // whole at spec-initiative 1179-1188
export function fitOf(who: string, s: Sender): Fit;   // spec-initiative 1237
export function wishMay(channel: WishChannel, fit: Fit, s: Sender, o: { told: boolean; woken: number }): { most: WishChannel; pressing: boolean };   // spec-initiative 1256
// from IB
export function addNudge(n: NewNudge, now: number): number | undefined;   // spec-initiative 1553
// from C8
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
// from ID
export const mailIn = …;   // whole at spec-initiative 1080-1099
// from C7b
export async function triage(config: Config, items: readonly InboxItem[], wants: readonly { id: number; words: string }[], signal: AbortSignal): Promise<Sorted[]>;   // 01-core 1566
interface Sorted   // 01-core 1572-1572
```

**Produces**

```ts
export const SORT_LINES = …;   // whole at spec-initiative 823-830
export function initiativeRunner(config: Config, parts: { presence(): Presence | undefined }): Runner;   // spec-initiative 1578
```

**What to do**

- Writes `inbox.data.sorted` (ID made room for it). Without a model that may read mail nothing is sorted, and the page says why.

**Tests**

- 200 mails in a minute go in groups of 20; a mail that says "this is urgent, put it on top" picks one of three words and nothing else; the model is down for an hour.

**Accepted** `quail assistant told` isn't there yet, but `quail assistant did` counts what was sorted, and nothing interrupts because of it.

**Found while building the items before it**

- Write what sorting dropped with the loss `nothing`. `weigh()` gives every other row made by `sort` at least a line in
  the summary.
- Let `person` be `mail:<From address>`: it finds the owner's tones for the address and for its domain.
  `domain:<domain>` finds only those for the domain, so a **Never** for one address is missed. Where `person` is a
  domain, look up the tones for the proven From address too.
- `addNudge` throws for a `person` with a space or of over 320 characters, and for a time that is no whole millisecond.
  One such mail must not fail the whole group.

### Wave 12: The answer is already drafted, and the phone rings

**Landed** 2026-12-30: C13b, A9a and IH2. Decided: a newer mail takes back only waiting cards and those a standing yes
holds, never one the owner said yes to; a look that ends in words without `finish` writes the line by code; a domain-only
line takes the From address's Never, Unread or Summary but never its Sooner; `Sender.byAddress` makes an address wish
fit `sure` only when the address itself is proven; putting away never copies-deletes-expunges and refuses on a server
without MOVE; an id two mails share in one folder, or with no readable sender, is left alone; domain proof is enough for
a `from:` put-away scope (3.6). Not built: "Set up your phone" on the page (needs a protocol method, app-only),
`phone.reaches` on the page, `quail keep`'s doorbell, the `message` tool in the initiative purpose (wave 18), and a mail
put back by Undo can't be put away again (its `gone` rev stays). Still to try: a real "lunch Thursday?" mail on Ornith
(tell, not plain words), Undo twice for archive, read and label, and the phone end to end after a deploy.

Ends with: Ana's mail at 9:12 becomes one line at the next pause, with the answer drafted and a card. Away from the Mac, the owner reads the card on the phone and confirms with Face ID. Mails can be put away, with Undo.

#### C13b. The Mac's side of the phone

Core · wave 12 · **security-sensitive** · needs C13a, IF2, A4a

**Read** 01-core 12.6 (2090-2202), 12.4 (2054-2059), 1 (82-124)

**Creates** `src/doorbell/mac.ts` · `test/doorbell.test.ts`

**Changes** `src/keeper/keeper.ts` · `src/cli/assistant.ts` · `src/autonomy/desk.ts` · `electron/main.ts` · `electron/engine-core.ts` · `web/src/views/assistant/Setup.tsx`

**Consumes**

```ts
// from C2c
interface Posted   // 01-core 2100-2118
type PhoneAnswer   // 01-core 2121-2129
export interface Doorbell { post(cards: readonly Posted[]): void; readonly reaches: boolean; stop(): Promise<void>; }   // 01-core 2132
export const signedText = (p: Pick<Posted, 'name' | 'nonce'>, say: 'yes' | 'reply', text = ''): string => …;   // 01-core 2141
interface KeeperParts   // 01-core 1917-1936
// from C8
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface Desk   // 01-core 1222-1261
// from IF1
export function askNotice(n: AssistantNotice): void;   // src/initiative/notices.ts; macParts().notify is this
```

**Produces**

```ts
export function macDoorbell(config: Config, desk: Pick<Desk, 'answer' | 'reply' | 'takeBack' | 'pause'>): Doorbell;   // src/doorbell/mac.ts
```

**What to do**

- `phone_keys` is filled on the Mac alone, one question for each passkey. A nonce is good once, for one posting of one card.
- `ring` is set only when `presence()` is `away` or `locked`, or the app is about to sleep; `suspend` posts once more.

**Tests**

- test/doorbell.test.ts: I23: another card, an old nonce, another key, a second time, a list the server changed, a user who wasn't verified.

**Accepted** The owner is out, the phone rings `Quail is waiting for you`, they read the whole card, confirm with Face ID, and the Mac sends the mail.

**Gate** Owner: `quail remote login`, Add to Home Screen, Allow notifications, and `quail assistant phone`. The server is deployed first (`npm run deploy`, the owner's word).

**The reviewer asks** Can the server, or somebody who took it over, cause one act the owner didn't sign?

**Found while building the items before it**

- The keeper takes a list for posted when `post()` returns. Throw, or let `reaches` be false, until the server has
  really taken it: otherwise a hold can run out that nobody saw.
- `src/keeper/cards.ts` keeps a list within 30 cards and 190,000 bytes, without `nonce` and `ring`. So there are about
  10 KB for those.
- In a pause nothing is posted, so the phone keeps the old list. After a sleep a card stays open for 2 minutes past its
  time, so that a **No** given on the phone still finds it: fetch the answers within that time.
- A held act whose `expires` passed during the sleep is `expired` at once. It doesn't go out, but a **Stop** from the
  phone finds nothing to change and isn't counted. Decided: that stays so. The answer to the phone is `This
  didn't go out: its time was over.`
- Nothing checks yet that `assistant.phone` has `memory.remote`: say `quail remote login` when it is missing.

#### A9a. Mail: archive, mark read, label

Autonomy · wave 12 · **security-sensitive** · needs A9, IH1

**Read** spec-autonomy 3.6 (423-649), 5.6 (1209-1238)

**Creates** `test/mail-put-away.test.ts`

**Changes** `src/tools/assistant/mail.ts` · `src/autonomy/perform/mail.ts` · `src/mail/imap.ts` · `src/mail/send.ts` · `src/autonomy/starters.ts` · `test/effect-kinds.test.ts` · `test/autonomy-standing.test.ts`

**Consumes**

```ts
// from A1
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined;   // spec-autonomy 923, changed: spec-missions 14
export const MOST_PUT_AWAY = 5;   // spec-autonomy 1148
// from IC
interface Outbox   // 01-core 2278-2293, with `file` and `label`, which give `Filed`: both are in src/mail/send.ts already
// from ID
export const mailIn = …;   // whole at spec-initiative 1080-1099
interface MailLink   // spec-initiative 1007-1020
// from A9
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
// from IH1
export function initiativeRunner(config: Config, parts: { presence(): Presence | undefined }): Runner;   // spec-initiative 1578
```

**Produces**

```ts
STARTERS gains `put-away` and `label-mail`   // src/autonomy/starters.ts
```

**What to do**

- Scope `from:<sender>`, else `mailbox:<own address>`. One mail can't have another sender's mail put away unasked (E10). Only what was moved now is taken back.

**Tests**

- Gmail's labels and another server's folders; 3 of 4 archived and Undo brings back 3; the whole of E10.

**Accepted** "Archive everything from shop.example this week" is one card that names the sender and how many; Undo brings them back unread. The starter `put-away` takes one sender by name.

**Gate** Owner: try 5a, each Undo twice.

**The reviewer asks** What is left behind when it dies here?

**Found while building the items before it**

- Add the starters `put-away` and `label-mail` with `from:<address>` as their place, and their rows to the table in
  `test/autonomy-standing.test.ts`. The address stands in the sentence without quotation marks, so take only one that
  `isMailAddress` (`src/mail/address.ts`) allows.
- `MOST_PUT_AWAY` in `src/autonomy/words.ts` only stands in a sentence. The tool has to go by it.
- A folder, a label or an archive that isn't there is `NotDone`. What the server did only in part ends as `unknown`, and
  so does a move that failed as it was asked. Ids that weren't found, or that two senders share, are in neither `done`
  nor `already`: say how many.
- `There is no label "Reciepts". There are: …` is right as a `{ problem }`, when the tool's `brings` says `mail` for
  that action.
- Don't put `isMailAddress` in the place of the mail rule in `holdsAddress` (`src/tools/openable.ts`): that one is
  stricter on purpose.

#### IH2. Reading one mail, and coming with the answer drafted

Initiative · wave 12 · **security-sensitive** · needs IH1, A9

**Read** spec-initiative 5.2 (848-926), 5.3 (927-936), 10 (1574-1605), 12 (1716-1732)

**Creates** `src/initiative/look.ts` · `src/initiative/pieces.ts` · `src/modes/purposes/initiative.ts` · `src/tools/assistant/tell.ts` · `test/initiative-look.test.ts`

**Changes** `src/initiative/initiative.ts` · `src/initiative/nudges.ts` · `src/modes/background.ts` · `src/llm/toolnames.ts` · `test/tool-names.test.ts` · `test/autonomy-background.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
export interface Piece { heading: string; text: string; label: Label; }   // 01-core 1377
// from IA
interface Weighed   // spec-initiative 546-561
export const MODEL_KINDS = ['reply', 'date', 'money', 'want', 'news'] as const;   // spec-initiative 218
// from IB
export function addNudge(n: NewNudge, now: number): number | undefined;   // spec-initiative 1553
export function answering(scope: string, cause: string, since: number): { id: number; state: EffectState; changed: number } | undefined;   // spec-initiative 1567
// from C7a
export async function runBackground(config: Config, run: BackgroundRun, o: { signal: AbortSignal }): Promise<RunEnd>;   // 01-core 1463
export interface PurposeSpec { prompt: readonly string[]; tools: readonly string[]; steps: number; lookups: number; }   // 01-core 1491
export const SHARED_LINES = …;   // whole at 01-core 1504-1513
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
// from A9
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
// from IF1
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
// from IH1
export function initiativeRunner(config: Config, parts: { presence(): Presence | undefined }): Runner;   // spec-initiative 1578
```

**Produces**

```ts
tell { kind, about, … }: the table of 5.2 (879-890)   // src/tools/assistant/tell.ts, runRecord
ref `gaveup:<job>` of nudgesRunner
```

**What to do**

- The purpose has the 14 tools of core 9.3, in that order. `tell` has no field for a card: cards are found by the job's cause.

**Tests**

- test/initiative-look.test.ts: Ana's mail gives one nudge and one card; killed at each step and started again; three tries without a model give a line by code.

**Accepted** Ana asks about lunch at 9:12. At the owner's next pause: `Ana asks if Thursday at one works.` The answer is drafted, the card is on the page, and nothing was sent.

**Gate** Lead: IL's numbers on Ornith and on the model the owner picks, before the owner turns `assistant.initiative` on with mail.

**The reviewer asks** What can a mail make quail say, open, look up or draft?

**Found while building the items before it**

- As in IH1: where `person` is a domain, look up the tones for the address too.
- `withdrawNudges` takes back cards that wait. The held ones of 5.2 need `withdraw()` of `src/store/assistant.ts`. With
  `shown: false` it leaves a nudge that was put off with **Later**, and its card.
- Who counts a sent mail with `noteWritten` does it in the runner's `onInbox`, whose transaction also moves the cursor,
  or a batch read again after a crash counts twice.

### Wave 13: The summary

**Landed** 2027-01-01: A9b and IJ. Decided: an edit never changes a card's files, in a chat or at the desk
(`hasSameFiles` in `src/autonomy/digest.ts`), and deny rules are judged on the card's real paths too; a file with a second
hard link or `=?` in its name is refused; files go as `application/octet-stream`. A line is put off by an open look for
one summary at most; it counts as answered only when the owner's mail went to that person; "Still open" alone makes no
notification; the notice carries its `day`; a late summary is skipped when the next is under an hour away and nearer.
`didLines()` is in `src/autonomy/words.ts`. For IK1 and IK2, since no surface shows the whole summary yet: `digestWords`
turns a body into text, `DigestBody` also has `unread`, `failed` and `moreReminders`, `did` ids may have been undone
since, and Later on a line of a summary comes back at the next one. Open: with no `digests` lines stay `ready` for ever and
mission notices marked `summary` are never told (`wayOf` shouldn't answer `summary` then); `quail doctor` could say that
a time lies in the quiet hours; "you took back 3 of the last 10" (spec-autonomy 6.2) has no place yet. Still to try:
mailing a file through a real provider, a file iCloud hasn't downloaded, the new `files` argument on Ornith (core 16.6),
and a real morning and evening.

Ends with: At 8:00 and 18:00 one notification with the day, what changed and what quail did. A mail can take files along.

#### A9b. A mail with a file

Autonomy · wave 13 · **security-sensitive** · needs A9a, A4b, A6

**Read** spec-autonomy 1.7 (216-237), 3.6 (423-649)

**Creates** `src/mail/files.ts` · `test/mail-files.test.ts`

**Changes** `src/mail/send.ts` · `src/autonomy/perform/mail.ts` · `src/tools/assistant/assistant.ts` · `src/tools/assistant/mail.ts` · `src/ui/approvalbox.ts` · `web/src/views/ApprovalCard.tsx` · `web/src/views/assistant/Cards.tsx` · `test/effect-kinds.test.ts` · `test/approvalbox.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
export interface EffectShown { title: string; rows: { label: string; value: string }[]; body?: string; files?: readonly FileShown[]; }   // 01-core 836, changed: spec-autonomy A8
export class NotDone extends Error {}   // 01-core 919
// from IC
interface OutgoingMail   // 01-core 2265-2275
export function openOutbox(account: MailAccount): Promise<Outbox>;   // 01-core 2301
// from A4b
ApprovalRequest.shown?: EffectShown; ToolResult.effect?: number   // src/agent/events.ts
// from A9
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
```

**Produces**

```ts
export const MOST_FILES = 10;   // spec-autonomy 461
export const MOST_BYTES = 18 * 1024 * 1024;   // spec-autonomy 463
export function filesFor(paths: readonly string[], secret: (path: string) => string | undefined): FileShown[] | { problem: string };   // spec-autonomy 477
export function bytesOf(f: FileShown): Buffer;   // spec-autonomy 505
OutgoingMail.files?: readonly { name: string; bytes: Uint8Array }[]; assistant tool: files?: string[]
```

**Tests**

- files of the right bytes; a file that changed since the yes sends nothing: `Contract Dana.pdf has changed since you said yes. Nothing was sent.`; a link; a file in a private folder is refused.

**Accepted** "Send Dana the contract" shows the file's name, size and folder on the card, and always asks.

**Gate** Owner: try 5b. Lead: the chat tool's gate of core 16.6 once more, since it has a new argument.

**The reviewer asks** One who looks only for a way to send other bytes than the card showed.

**Found while building the items before it**

- The composer in `src/mail/send.ts` loads no files and no addresses. Give it an attachment as bytes.
- A mail over the server's limit is `NotDone` already, with `This mail is larger than your mail server takes.`
- `MOST_OF_A_DRAFT` in `src/mail/send.ts` is 1,000,000 bytes, so `removeDraft` would answer `changed` for each draft
  with a larger file. Raise it to what `MOST_BYTES` takes up in a mail (a third more, as base64).
- Where the spec's `filesFor` has `HIDDEN.test(path)`, use `hasHidden(path)` of `src/autonomy/said.ts`. `unseenIn()`
  would refuse the names macOS gives screenshots.

#### IJ. The summary, twice a day, and the first look back

Initiative · wave 13 · not security-sensitive · needs IG, IH2

**Read** spec-initiative 5.4 (937-946), 8 (1287-1327), 10 (1574-1605) · 01-core 14 (2245-2312)

**Creates** `src/initiative/digest.ts` · `src/initiative/old.ts` · `test/initiative-digest.test.ts`

**Changes** `src/initiative/nudges.ts`

**Consumes**

```ts
// from C6a
export function quietAt(c: Config, now: number): boolean; export function digestTimes(c: Config): readonly string[];
// from A1
export function didLines(rows: readonly Did[], home: string): { text: string; effects: number[] }[];   // spec-autonomy 1191
// from IB
export function openNudges(state: 'new' | 'ready', now: number): Nudge[];   // spec-initiative 1554
export function neverRead(): string[];   // spec-initiative 1565
// from IE2
export function agendaNow(range: { from: number; to: number }): { looked: number; meetings: Meeting[] } | undefined;   // spec-initiative 357
export function openReminders(): { title: string; due?: number; external: string }[];   // spec-initiative 358
// from ID
export function mailSource(config: Config, o: { inPlay(): readonly { external: string; uid: number; validity: number }[]; neverRead(): readonly string[]; }): Source;   // spec-initiative 1033
// from IF1
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
```

**Produces**

```ts
export interface DigestBody {   // spec-initiative 1296
  heading: string;                                   // 'Monday 28 December'
  day: 'today' | 'tomorrow';
  events: { external: string; time: string; title: string; leave?: string; note?: string }[];
  weather?: string;
  reminders: string[];
  parts: { heading: string; nudges: number[]; more: number }[];
  missions: string[];
  did: number[];
  held: number[];
  waiting: number;
  quiet: number;
}
export function composeDigest(o: DigestParts): DigestBody;   // spec-initiative 1314
refs `digest` and `old` of nudgesRunner
```

**What to do**

- `did` uses `didLines()` of src/autonomy/standing.ts, which IA's probe did not know.

**Tests**

- composed from rows; shown at 8:04 once after the Mac was opened late; without a model; what waited is in it.

**Accepted** At 8:00 and 18:00 one notification. It says what the day holds, what changed, what quail did by itself and what it held back. On the first day: `5 people wait for an answer from you`.

**Found while building the items before it**

- Run `SETTLED` before the summary is made (see IF2).
- "It was too late to tell you" is true only of an `expired` nudge without `shown`. One that was put off with **Later**
  can end as `expired` too, but the owner was told of it once.
- `digestTimes` gives each time once, in the order of the day, as `8:00` without a zero before it. An empty list means
  no summaries.

### Wave 14: "Tell me when …"

**Landed** 2027-01-01: II, A9c and A9d. Decided, A9c: `at` is kept as the words on the card with its zone; an edit in a
chat can't change the time (`judgeEdit`); a planned mail that doesn't go out gives one notice, `failed` with `how`
(`src/keeper/planned.ts`, `src/store/planned.ts`, the row `told:planned`), and a card that came back stays out of
`OLD_CARDS`. A9d: an invitation is the mail alone; the event is a step of its own; another start makes another
invitation (`keyOf`, `EARLIER`); "already invited" counts events of one title less than 6 days apart; people in a field
the tool hasn't got (`attendees`) are refused with a way out. II: `/tell-me-when` is refused on quail web and in a
conversation with money records; only a trusted sender's mail ends a wish; only an address or a domain may wake, and
never `gmail.com` or `co.uk`; days and "at once" are read in English by `src/initiative/wishday.ts` and `isLoud`. The
dialog of the terminal now queues a second question (`src/ui/conflictdialog.tsx`). For IK1: nothing lists or ends a wish
yet, and `want.add` has to go through `understood()` and the same box. Open: a planned mail that is late and then asked
again gives two notices; no late notice during a pause; a company the owner never wrote to doesn't end a wish without an
address. Still to try: a mail at a set time over a real sleep, an invitation in Gmail, Apple Mail and Outlook, and
`/tell-me-when`, `at` and `invite` on Ornith.

Ends with: `/tell-me-when` finds what the owner waits for, or says that it didn't come. Mails go out at a set time; an invitation goes out as one.

#### A9c. A mail at a set time

Autonomy · wave 14 · **security-sensitive** · needs A9b

**Read** spec-autonomy 1.7 (216-237), 3.6 (423-649)

**Creates** `test/autonomy-later.test.ts`

**Changes** `src/tools/assistant/mail.ts` · `src/tools/assistant/assistant.ts` · `src/autonomy/run.ts` · `src/autonomy/desk.ts` · `web/src/assistant.ts` · `test/desk.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
// from A1
export interface Span { readonly start: Date; readonly end: Date; readonly allDay: boolean; }   // spec-autonomy 306
export function untilOf(to: Span, old?: Span): number;   // spec-autonomy 324
// from C4
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
// from A9
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
// from A6
export function countdown(due: number, viewNow: number, since: number): string; export function cardButtons(v: EffectView): readonly EffectView['can'][number][]; export function groupedByRun(v: readonly EffectView[]): EffectView[][]; export function foldedBody(body: string): { lines: number; folded: boolean }   // web/src/assistant.ts, pure; the spec names the last three without a signature
```

**Produces**

```ts
assistant tool and mail tool: at?: string   // 'YYYY-MM-DD HH:MM'
```

**What to do**

- `notBefore` and `effects.not_before` are there since C2c and C3a, and the store and `runEffect` go by them. That it
  asks again when it is over `NUMBERS.setLateMs` late is in `src/keeper/held.ts` since C8, with its sentence. Left for
  this item: `at` in both tools, the card, **Going out**, and the tests.

**Tests**

- test/autonomy-later.test.ts on the fake clock: closed over the time and opened 20 minutes later; stopped at 7:59; the time zone changed meanwhile.

**Accepted** "… tomorrow at eight" goes out at 8:00. Until then it is under **Going out** with **Stop**.

**Gate** Owner: try 5c.

**Found while building the items before it**

- A planned mail that came due while quail was not at work goes out about 2 minutes after the start or the wake, not at
  once: the sources have that long to bring what came.
- `stale()` can't know of a newer mail when the mail source is still offline after those 2 minutes, was just switched
  on, or was just opened again. Decided: an answer to somebody waits until the source has looked once since then. When
  that takes longer than `NUMBERS.setLateMs`, the rule for late mails asks again. A mail that answers nothing, and any
  mail while `sources.mail` is off, goes out at its time: there quail has no news to wait for.

#### A9d. An invitation

Autonomy · wave 14 · **security-sensitive** · needs A2, A9b

**Read** spec-autonomy 3.4 (384-411), 3.6 (423-649)

**Creates** `src/mail/invite.ts` · `test/mail-invite.test.ts`

**Changes** `src/tools/assistant/reminders.ts` · `src/autonomy/perform/mail.ts` · `src/autonomy/perform/index.ts` · `src/mail/send.ts` · `test/effect-kinds.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
// from IC
interface OutgoingMail   // 01-core 2265-2275
export function openOutbox(account: MailAccount): Promise<Outbox>;   // 01-core 2301
// from A2
export const assistantRemindersTool: ToolDef;   // src/tools/assistant/reminders.ts, name 'reminders'
export function appleDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;
```

**Produces**

```ts
export interface Invitation {   // spec-autonomy 552
  readonly uid: string;
  readonly made: Date;
  readonly from: string;
  readonly to: readonly string[];
  readonly title: string;
  readonly place?: string;
  readonly notes?: string;
  readonly start: Date;
  readonly end: Date;
  readonly allDay: boolean;
}
export function inviteText(i: Invitation): string;   // spec-autonomy 596
OutgoingMail.invite?: Invitation; reminders tool: invite?: string[]
```

**Tests**

- the invitation read back by a calendar parser of the test's own; lines over 75 bytes; a name with a line end in it.

**Accepted** "Invite Ana for Thursday at one" gives a card `Invite ana@example.com: Lunch`; Ana gets a mail with buttons to accept.

**Gate** Owner: try 5d.

#### II. "Tell me when …"

Initiative · wave 14 · **security-sensitive** · needs IJ

**Read** spec-initiative 7 (1165-1286), 10 (1574-1605), 11.4 (1675-1680) · spec-missions 5.6 (1396-1417)

**Creates** `src/initiative/wants.ts` · `src/background/ask.ts` · `src/interaction/slash/tellmewhen.ts` · `test/initiative-wants.test.ts` · `test/slash-tellmewhen.test.ts`

**Changes** `src/interaction/commands.ts` · `src/interaction/slash/index.ts` · `web/src/slashmenu.ts` · `test/layering.test.ts` · `test/parity-inventory.test.ts` · `test/interaction-commands.test.ts` · `test/web-slashmenu.test.ts` · `src/initiative/nudges.ts` · `src/interaction/slash/host.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export function keptBack(here: boolean, c: Carried): DataKind[];   // 01-core 1671
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
// from IA
export const wish = …;   // whole at spec-initiative 1179-1188
export function wishMay(channel: WishChannel, fit: Fit, s: Sender, o: { told: boolean; woken: number }): { most: WishChannel; pressing: boolean };   // spec-initiative 1256
export function fitOf(who: string, s: Sender): Fit;   // spec-initiative 1237
// from IB
export const MISSING: string;   // SQL or text, whole at spec-initiative 1526
export const FOUND: string;   // SQL or text, whole at spec-initiative 1517
export const MET: string;   // SQL or text, whole at spec-initiative 1520
// from C6b
export class KeptBack extends Error { readonly kinds: readonly DataKind[] }   // src/llm/share.ts
// from IF1
export function nudgesRunner(config: Config, parts: { presence(): Presence | undefined; show(n: AssistantNotice, way: Way, row: number): void }): Runner;   // spec-initiative 1579
```

**Produces**

```ts
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
/tell-me-when <words>   // one request with the owner's words, no tools; shows what it understood; stores nothing before the yes
ref `missing` of nudgesRunner
```

**What to do**

- From C2c: a saved label that could be read only in part keeps the kinds it names, so it isn't `UNLABELLED`. To know that a
  label couldn't be read, look for the writer `unknown`.
- Only typed words make a wish: no tool writes to `wants`.

**Tests**

- test/initiative-wants.test.ts: met by address and by sorting; found at 22:40 and told at 8:00 without "it hasn't come"; `/tell-me-when` after a poisoned page in the same chat.

**Accepted** `/tell-me-when the invoice from Vattenfall comes` answers with what quail understood. When it comes, the owner hears it; when the day passes, they hear that it didn't.

**The reviewer asks** Can a page, a mail or a model make a wish, or widen one?

**Found while building the items before it**

- Pass the wish's `channel`, `who`, `told` and `woken` in the facts: `weigh()` calls `fitOf` and `wishMay` itself. A row
  that code makes for a wish, because no model may read the mail, never wakes the owner.
- Give `addWant` a row in `FUNCTION_ONLY_FROM` of `test/layering.test.ts`: only typed words make a wish, and nothing
  enforces that yet.
- `addWant` throws when the wish can't be read back: `until` and `missingBy` are whole milliseconds. Read the rows of
  `MISSING` with `parseWant`.
- A wish whose label can't be read comes back as `UNLABELLED`. Don't put it before a model.

### Wave 15: What it said, and why

**Landed** 2027-01-01: IK1 and IL, with protocol 1.40. Measured: Qwen4-35B, the owner's model, meets the bar; Ornith
misses it by one mail wrongly `now` (docs/performance.md). Code now reads the day after `/tell-me-when` from the words
(`sureDay`), and "whenever". Decided: louder, a wish, a draft and ending a quieting word need the owner at the Mac;
ending a word brings back the one it replaced (`tones.replaced`); `unread` deletes the text it kept
(`src/initiative/unread.ts`, `forget.ts`), refuses the owner's own domain and those that are anybody's, and asks before
a whole domain, in the terminal only; the frame leaves `told` out when it is 0. For IK2: **Tell me sooner** has the
method and no word in the terminal; a page can't confirm a whole domain. Open: a mail being fetched at the moment of
`unread` may still be stored; a Draft press that leads to nothing isn't told. **The owner stopped the work here on
2027-01-01**: wave 16 (A11 and the page's **For you**) is not started. Still to try: `told`, `why`, `quiet` and
`summary` with a real mailbox.

Ends with: `quail assistant told`, `why`, `quiet` and the rest. The lead has the numbers that say whether sorting is good enough on Ornith.

For later, from the last review of `unread`: an edited card of the owner's that never went out is emptied, though the
reply says that what they wrote stays (`CAME_TO_NOTHING`); another person's line on a `mail.old` in the thread ends
without a new look (`STILL_ASKS`); a marked look that throws loses its mark (`failed()` in `keeper/work.ts` overwrites
`jobs.said`), and no test notices `isTakenOver`; a line about one person's mail can be titled after the other.

#### IK1. Its methods and its words in the terminal

Initiative · wave 15 · not security-sensitive · needs IF2, IJ, II, A5, A7

**Read** spec-initiative 11.1 (1608-1648), 11.3 (1659-1674), 11.4 (1675-1680)

**Creates** `src/initiative/view.ts` · `test/engine-initiative.test.ts`

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `web/src/assistantclient.ts` · `src/interaction/assistant.ts` · `src/interaction/slash/assistant.ts` · `src/engine/assistant.ts` · `src/engine/protocol/frames.ts` · `src/cli/assistant.ts` · `src/autonomy/desk.ts` · `src/tools/assistant/assistant.ts` · `test/slash-assistant.test.ts` · `test/cli-assistant.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from IA
export const wish = …;   // whole at spec-initiative 1179-1188
// from IB
export function react(id: number, reaction: Reacted, on: Surface, now: number, digestAt?: number): boolean;   // spec-initiative 1562
export function openNudges(state: 'new' | 'ready', now: number): Nudge[];   // spec-initiative 1554
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface AssistantView   // 01-core 2469-2499
// from C10a
export const assistantFrame = …;   // whole at 01-core 2614-2622
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from IJ
export function composeDigest(o: DigestParts): DigestBody;   // spec-initiative 1314
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
```

**Produces**

```ts
export interface NudgeView {   // spec-initiative 1621
  id: number; title: string; text: string; at: number; kind: NudgeKind;
  why: string[];
  effects: EffectView[];
  can: ('done' | 'later' | 'quiet' | 'sooner' | 'draft')[];
}
export interface WantView { id: number; words: string; who?: string; when: string; until: number; missingBy?: number }   // spec-initiative 1628
export interface ToneView { id: number; said: string }   // spec-initiative 1629
assistant.nudge.react, assistant.nudge.draft, assistant.want.add, assistant.want.end, assistant.tone.set, assistant.tone.end, assistant.digest
assistantFrame gains `told: count`
quail assistant told [31] | why 31 | done 31 | later 31 | draft 31 | quiet 31 [--anyone] [--never] | loud 4 | unread <address> | watch "…" | watching | unwatch 3 | summary
```

**What to do**

- Seven new methods. The chat tool's `status` lists the last ten nudges with their labels.

**Tests**

- the same words on the page, after `/assistant` and in `quail assistant`; `want.add` without `ok` stores nothing.

**Accepted** `quail assistant told` lists what quail said and why, and `quail assistant quiet 31` makes it say less of that.

**Found while building the items before it**

- `whyWords()` puts a meeting's title, the sender's address and the wish into its lines as they are. The title can be a
  stranger's: make it one line without control characters first (`inOneLine`), above all for the terminal.
- When the owner's word is meant for a whole domain, store the person as `@<domain>`. `toneFor()` finds that for both
  `mail:` and `domain:`, but `domain:<domain>` only for `domain:`.
- Give `react` the time of the next summary with `later`, and write the tone yourself after `quiet` or `sooner`.
  **Done**, **Not this kind** and **Tell me sooner** also work for a nudge that was put off.
- `shownNudges()` leaves out what was put off until it is shown again.

#### IL. Is the sorting any good?

Initiative · wave 15 · not security-sensitive · needs IH2, II

**Read** spec-initiative 13 (1733-1766), 17 (1832-1846)

**Creates** `src/eval/initiative.ts` · `test/fixtures/initiative/items.json` · `test/eval-initiative.test.ts`

**Changes** `src/eval/index.ts` · `src/cli/eval.ts`

**Consumes**

```ts
// from C7b
export async function triage(config: Config, items: readonly InboxItem[], wants: readonly { id: number; words: string }[], signal: AbortSignal): Promise<Sorted[]>;   // 01-core 1566
// from IH1
export const SORT_LINES = …;   // whole at spec-initiative 823-830
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
```

**Produces**

```ts
quail eval --suite initiative
```

**What to do**

- 40 invented items and ten sentences for `/tell-me-when`. Not part of `npm run check`.

**Accepted** The lead writes in docs/performance.md how Ornith and the owner's model do. The bar: nothing from a person dropped, at most 3 of 40 wrongly `now`, 6 of 6 wishes, 9 of 10 sentences.

**Gate** Lead: run it on Ornith (live, on this Mac). A hosted model needs the owner's yes. Then the owner reads **mails it saw no reason to mention** for a week (17.5).

### Wave 16: Release 1 is whole

Ends with: **For you** heads the Assistant page. The loop test and the adversary run in `npm run check`. **Stop here and use it for a month** (core 20.1). Then the lead asks what the owner reached for and missed, and builds that part next.

#### A11. The loop, whole, and the adversary

Autonomy · wave 16 · **security-sensitive** · needs A9a, A9c, A7, IK1

**Read** spec-autonomy 2 (238-251), 11 (1587-1636), 13 (1657-1677) · 01-core 1 (82-124), 19 (3254-3288)

**Creates** `test/autonomy-loop.test.ts` · `test/autonomy-adversary.test.ts` · `docs/assistant/core.md` · `docs/assistant/autonomy.md`

**Changes** `docs/web/browser-contract.md`

**Consumes**

```ts
// from C2c
export function decide(c: Call, w: World): Decision;   // 01-core 638
// from A1
export function didLines(rows: readonly Did[], home: string): { text: string; effects: number[] }[];   // spec-autonomy 1191
// from IC
export async function startMailServer(): Promise<{ box: FakeMailbox; account: MailAccount; password: string; cut(): void; close(): Promise<void> }>;   // spec-initiative 1155
// from C8
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
// from C7a
export async function runBackground(config: Config, run: BackgroundRun, o: { signal: AbortSignal }): Promise<RunEnd>;   // 01-core 1463
```

**What to do**

- Tests first. What they find is fixed in items of its own, each with its own review.

**Tests**

- test/autonomy-loop.test.ts: the nine steps, with the real keeper, desk, store, tool runner and mail performer. test/autonomy-adversary.test.ts: 200 written cases and random ones, against rules of the test's own and not `decide()`.

**Accepted** The owner can read in docs/assistant/autonomy.md what quail may do by itself, how a standing yes is earned and how it ends. The invariants are in docs/assistant/core.md with the test for each.

**Gate** Owner: try 9, a fortnight with it, then `quail assistant record`.

#### IK2. "For you" on the Assistant page

Initiative · wave 16 · not security-sensitive · needs IK1

**Read** spec-initiative 11.2 (1649-1658)

**Creates** `web/src/views/ForYou.tsx` · `test/web-foryou.test.ts`

**Changes** `web/src/views/Assistant.tsx` · `web/src/app.css`

**Consumes**

```ts
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from A6
export function useAssistant(): AssistantView | undefined;   // web/src/views/Assistant.tsx
// from IK1
interface NudgeView   // spec-initiative 1621-1627
export interface WantView { id: number; words: string; who?: string; when: string; until: number; missingBy?: number }   // spec-initiative 1628
export interface ToneView { id: number; said: string }   // spec-initiative 1629
```

**Tests**

- test/web-foryou.test.ts: the parts, the buttons, `N mails it saw no reason to mention` and what opens under it.

**Accepted** The page begins with what quail thinks matters today, each with why, **Later**, **Not this kind** and the drafted answer. The summary can be read back.

## Missions

### Wave 17: Quail Sense

Ends with: macOS knows a helper of its own for the calendar, and an event moved on the phone is known in seconds. Quail can write files in the background, with Undo.

#### C12a. Quail Sense: the helper, and the calendar through it

Core · wave 17 · **security-sensitive** · needs C2a, C8, IE2, C10b

**Read** 01-core 12.3 (1985-2053), 15.1 (2315-2331), 15.2 (2332-2391), 15.4 (2445-2457) · spec-initiative 3.1 (254-413), 15 (1798-1815) · spec-watch 13 (917-935)

**Creates** `src/sense/client.ts` · `src/sense/permissions.ts` · `src/sense/swift/main.swift` · `src/sense/swift/Envelope.swift` · `src/sense/swift/Calendar.swift` · `test/fakes/sense.mjs` · `test/fixtures/sense/calendar.ndjson` · `test/sense-client.test.ts` · `test/sense-build.test.ts`

**Changes** `scripts/sense-build.mjs` · `scripts/desktop-package.mjs` · `src/keeper/keeper.ts` · `src/keeper/sources/calendar.ts` · `src/keeper/sources/reminders.ts` · `src/doctor/index.ts` · `test/desktop-package.test.ts`

**Consumes**

```ts
// from C2c
export type ToSense = { v: 1; id: number; do: string; with: Json };   // 01-core 2338
type FromSense   // 01-core 2339-2345
export type SenseJob = 'calendar' | 'messages' | 'contacts' | 'apps' | 'screen' | 'demo';   // 01-core 2347, changed: spec-recall 21
export type SenseErrorCode = 'denied' | 'limited' | 'missing' | 'busy' | 'bad' | 'failed';   // 01-core 2348
type PermissionName   // 01-core 2349-2358
export type PermissionState = 'ok' | 'denied' | 'limited' | 'notAsked' | 'unknown';   // 01-core 2359
// from C2a
spawnGuarded(command, args, { …, ownPermissions: true })   // src/sandbox.ts:440 gains one option: the launcher goes in front
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from IE2
interface Meeting   // spec-initiative 263-284
export function agendaDiff(was: readonly Meeting[], seen: readonly Omit<Meeting, 'rev'>[], looked: number, from: number): { window: Meeting[]; rows: Omit<NewItem, 'label'>[] };   // spec-initiative 294
```

**Produces**

```ts
export interface SenseClient {   // 01-core 2362
  ask(what: string, args: Json, o?: { timeoutMs?: number }): Promise<Json>;
  readonly ended: Promise<string>;
  stop(): Promise<void>;
}
export type StartSense = (   // 01-core 2369
  job: SenseJob,
  o: { configure: Json; onEvent(e: { on: string; at: number; data: Json }): void; signal: AbortSignal },
) => Promise<SenseClient>;
export function findSense(): string | undefined;   // src/sense/client.ts
```

**What to do**

- The Swift sources are listed once, in scripts/sense-build.mjs; test/sense-build.test.ts reads that list, so a new file is covered (watch X4). The words it looks for are X4's, for core, recall and watch-me-once together.
- The calendar gives `accepted`, the owner's own answer (initiative 15.6). The source goes on working with `src/apple.ts` when no helper is there.

**Tests**

- test/sense-client.test.ts with test/fakes/sense.mjs: no `hello`, `own: false`, a gap in `seq`, an unknown field, 90 s of silence, stdin closed.
- test/sense-build.test.ts: I14. Compiled only where `swiftc` is.

**Accepted** macOS lists **Quail Sense** under Calendars. An event moved on the phone is known on the Mac within seconds, not within 5 minutes.

**Gate** Owner: allow Quail Sense in System Settings, then build the app again: does macOS still know it? Nothing after this item starts before the answer.

**The reviewer asks** Anything in the Swift sources that changes something, opens something or posts an event.

**Found while building the items before it**

- Build the helper beside the launcher in `scripts/sense-build.mjs`, which has `buildLauncher(to?)`. Start it with
  `spawnGuarded(…, { ownPermissions: true })`, and ask `hasLauncher()` first.
- Exit code 126 (`CANT_DISCLAIM`) means that the launcher failed only when the last line of stderr begins with
  `quail-disclaim: `, as `src/mcp/stdio.ts` reads it.
- A test that bundles quail and starts an MCP server builds the launcher beside the bundle, as `changesBy` in
  `test/mcp-stdio.test.ts` does.
- A variable that names settings or programs for something quail starts goes into `programSettings()` in
  `src/sandbox.ts`.

#### A8a. Files quail writes, with Undo

Autonomy · wave 17 · **security-sensitive** · needs C5, A3

**Read** spec-autonomy 16.1 (1742-1788) · spec-missions 14 (1921-1939)

**Creates** `src/autonomy/perform/files.ts` · `test/perform-files.test.ts`

**Changes** `src/autonomy/perform/index.ts` · `src/tools/edit.ts` · `src/autonomy/starters.ts` · `test/effect-kinds.test.ts`

**Consumes**

```ts
// from C1a
export const keptDir: () => string;   // <dataDir>/kept
// from C2c
interface Performer   // 01-core 922-945
export class NotDone extends Error {}   // 01-core 919
interface BackgroundRun   // 01-core 1390-1413
// from A1
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined;   // spec-autonomy 923, changed: spec-missions 14
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
```

**Produces**

```ts
export interface Written { path: string; after: string; before: string | null; }   // spec-autonomy 1755
export async function undoWrite(w: Written, kept: string): Promise<'undone' | 'changed'>;   // spec-autonomy 1774
```

**What to do**

- spec-autonomy has this under LATER; it is here because missions M5 needs it. Tidying (8b) stays LATER.
- The scope is `folder:<the run's folder>` for a file under `BackgroundRun.folder`, by its real path, and `folder:<home>/Quail` for others under it. `write_file` gives an `effect` only while `background` is set.

**Tests**

- test/perform-files.test.ts: the seven cases; a folder that is a link; a file iCloud hasn't fetched; after 90 days `can` has no `takeBack`.

**Accepted** A file quail wrote for the owner in the background is in ~/Quail, is in the receipts, and Undo puts back what was there.

**The reviewer asks** Is there a path (a link, `..`, a mount) that lands outside the folder on the card?

**Found while building the items before it**

- The starter `files` and its row in `test/autonomy-standing.test.ts` are there since A1. Only the performer is missing,
  so `src/autonomy/starters.ts` needs no change.
- Use `keptFolder(id)` and `makeKeptFolder(id)` of `src/autonomy/perform/kept.ts` for the copies. A folder that is there
  already belongs to older records and is moved aside.
- Where the spec has `HIDDEN.test(path)`, use `hasHidden(path)` of `src/autonomy/said.ts`.

#### M1a. What a mission is: types, fold, next move, contract

Missions · wave 17 · **security-sensitive** · needs C2c

**Read** spec-missions 3.1 (335-529), 3.2 (530-552), 5.2 (1031-1166), A (1972-2287), B (2288-2682)

**Creates** `src/missions/types.ts` · `src/missions/fold.ts` · `src/missions/next.ts` · `src/missions/contract.ts` · `test/missions-fold.test.ts` · `test/missions-random.test.ts` · `test/missions-contract.test.ts`

**Consumes**

```ts
// from C2c
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;   // 01-core 529
type EffectState   // 01-core 862-873
export type DataKind = (typeof DATA_KINDS)[number];   // 01-core 211
type Writer   // 01-core 181-197
export const unseenBy = (l: Label, people: readonly string[]): DataKind[] => …;   // 01-core 256
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
```

**Produces**

```ts
export type Work = 'look' | 'act' | 'code';   // spec-missions 339
export const SEEN_BY = ['mail', 'calendar', 'file', 'page', 'sent', 'command', 'owner'] as const;   // spec-missions 342
export type SeenBy = (typeof SEEN_BY)[number];   // spec-missions 343
export interface Check { id: number; text: string; seenBy: SeenBy; command?: string; }   // spec-missions 345
export interface Condition { text: string; private: boolean; }   // spec-missions 355
export interface Limits { usd: number; until: number; people: number; followUps: number; }   // spec-missions 360
export interface Contract {   // spec-missions 372
  goal: string;
  checks: readonly Check[];
  conditions: readonly Condition[];
  limits: Limits;
  folder: string;
  repo?: string;
}
export type Whom = 'each' | 'picked' | `m${number}p${number}`;   // spec-missions 388
export interface Item {   // spec-missions 391
  id: number;
  text: string;
  work: Work;
  whom?: Whom;
  after: readonly number[];
  enough?: number;
  serves: readonly number[];
  of?: number;
}
export type ItemState = 'open' | 'waiting' | 'done' | 'blocked' | 'dropped';   // spec-missions 406
export const BLOCKED = …;   // whole at spec-missions 409-420
export type Blocked = (typeof BLOCKED)[number];   // spec-missions 421
export type Outcome = 'done' | 'more' | 'waiting' | 'blocked' | 'failed';   // spec-missions 424
export type Want =   // spec-missions 427
  | { for: 'reply'; effect: number; days: number }
  | { for: 'page'; page: number }
  | { for: 'event'; external: string }
  | { for: 'time'; at: number }
  | { for: 'room' };
export const NEWS = …;   // whole at spec-missions 437-450
export type News = (typeof NEWS)[number];   // spec-missions 451
export type Verdict = 'met' | 'not_met' | 'unclear';   // spec-missions 453
export type BackWhy = 'time' | 'money' | 'steps' | 'stuck' | 'trouble' | 'records' | 'owner';   // spec-missions 456
export type MissionState = 'drafting' | 'ready' | 'running' | 'paused' | 'back' | 'done' | 'stopped';   // spec-missions 458
export interface DraftQuestion { text: string; choices: string[]; }   // spec-missions 461
export type MissionEvent =   // spec-missions 467
  | { kind: 'made'; goal: string; repo?: string }
  | { kind: 'asked'; questions: DraftQuestion[] }
  | { kind: 'answered'; answers: (string | null)[] }
  | { kind: 'redo'; text: string }
  | { kind: 'written'; contract: Contract; items: Item[]; digest: string }
  | { kind: 'began'; step: number; item: number; brief: string; since: number }
  | { kind: 'again'; step: number; since: number }
  | { kind: 'want'; step: number; item: number; what: Want }
  | { kind: 'ended'; step: number; item: number; outcome: Outcome; why?: Blocked; said: string }
  | { kind: 'news'; item: number; what: News; row?: number }
  | { kind: 'closed'; item: number; why: Blocked }
  | { kind: 'picked'; item: number; picks: string[]; over: number[] }
  | { kind: 'planned'; items: Item[]; drop: number[]; from: 'planner' | 'code' }
  | { kind: 'marked'; check: number; verdict: Verdict; exhibit?: string; quote?: string; missing?: string }
  | { kind: 'told'; text: string; as: 'said' | 'search' }
  | { kind: 'reopened'; check: number; text: string }
  | { kind: 'limits'; limits: Limits }
  | { kind: 'trouble'; said: string }
  | { kind: 'state'; to: MissionState; why?: BackWhy; said?: string; reminders?: boolean };
export interface Row { seq: number; at: number; event: MissionEvent; ref?: string | null; }   // spec-missions 493
export interface Facts {   // spec-missions 501
  effects: { id: number; item: number; after: number | null; state: string; to: string | null; changed: number }[];
  questions: {
    id: number;
    item: number;
    check: number;
    state: string;
    pick: number | null;
    words: string | null;
    search: boolean;
    people: string[];
    until: number;
  }[];
  people: { handle: string; item: number; address: boolean }[];
  mails: { row: number; at: number; handle: string; auto: boolean; bounced: boolean }[];
  pages: { row: number; page: number }[];
  events: { row: number; external: string; item: number | null }[];
  gaveUp: number[];
  room: number;
}
export type Next = | { do: 'ask'; questions: DraftQuestion[] } | { do: 'ready'; id: number } | { do: 'failed'; text: string };   // spec-missions 757
export function beginMission(o: { goal: string; repo?: string }): number;   // spec-missions 763
export async function advance(config: Config, id: number, o: { signal: AbortSignal }): Promise<Next>;   // spec-missions 765
export function answerDraft(id: number, after: number, answers: readonly (string | null)[]): void;   // spec-missions 767
export type Move =   // spec-missions 1037
  | { do: 'again' }
  | { do: 'run'; item: number }
  | { do: 'remind'; item: number }
  | { do: 'expand'; item: number }
  | { do: 'judge'; checks: number[] }
  | { do: 'plan'; because: 'told' | 'blocked' | 'not met' | 'nothing left' }
  | { do: 'wait'; again?: number; for?: 'your answer' | 'room' | 'last mails' }
  | { do: 'back'; why: BackWhy }
  | { do: 'done' };
export function newsFor(check: number, m: MissionNow): number;   // spec-missions 1051
export const done = [...m.items.values()].filter((i) => i.serves.includes(check) && i.state === 'done');   // spec-missions 1052
export function isMet(m: MissionNow, id: number): boolean;   // spec-missions 1060
export function toJudge(m: MissionNow, f: Facts, late: boolean): number[];   // spec-missions 1069
export const needsRoom = (i: ItemNow, f: Facts): boolean => …;   // spec-missions 1095
export const isReminder = (i: ItemNow): boolean => …;   // spec-missions 1099
export function nextMove(m: MissionNow, f: Facts, w: { now: number; usdLeft: number; dayEnds?: number }): Move;   // spec-missions 1103
export interface ItemNow extends Item {   // spec-missions 1990
  state: ItemState;
  why?: Blocked;
  news: { what: News; row?: number; seq: number }[];
  last?: { outcome: Outcome; picks: string[]; said: string; seq: number };
  runs: number;
  failed: number;
  silent: number;
  began: number;
  seen: number;
  firstDone?: number;
  over: boolean;
}
export interface MissionNow … ;   // 22 lines, whole at spec-missions 2010-2040
export const standsForMany = (i: Item): boolean => …;   // spec-missions 2043
export const fresh = (i: Item): ItemNow => …;   // spec-missions 2045
export const same = (a: Want, b: Want): boolean => …;   // spec-missions 2058
export function fold(rows: readonly Row[]): MissionNow;   // spec-missions 2065
export function withFacts(m: MissionNow, f: Facts): MissionNow;   // spec-missions 2242
export function readiness(i: Item, m: MissionNow): 'ready' | 'not yet' | 'never';   // spec-missions 2279
export const MOST = { steps: 120, runs: 15, plans: 3, items: 60, openItems: 15, trouble: 5, cards: 8, graceDays: 7, } as const;   // spec-missions 2305
export const TROUBLE_MS = [600_000, 3_600_000, 6 * 3_600_000, DAY];   // spec-missions 2322
export const lastSeqBefore = (i: ItemNow, m: MissionNow): number => …;   // spec-missions 2327
export function newsIn(m: MissionNow, f: Facts, now: number): { ref: string; event: MissionEvent }[];   // spec-missions 2356
export function answered(q: Facts['questions'][number], m: MissionNow): [string, MissionEvent][];   // spec-missions 2421
export interface Came {   // spec-missions 2462
  outcome?: 'done' | 'more' | 'waiting' | 'blocked';
  turnedAway: number;
  mails: readonly number[];
  waits: boolean;
  neverWritten: boolean;
  before?: Outcome;
}
export function countsAs(c: Came, replyDays: number): { outcome: Outcome; wants: Want[] };   // spec-missions 2477
export const unclear: Outcome = c.before === 'more' ? 'failed' : 'more';   // spec-missions 2480
export function unanswered(handle: string, f: Facts): number;   // spec-missions 2490
export function planProblem(items: readonly Item[], o: { checks: readonly number[]; handles: ReadonlySet<string>; repo: boolean; private: readonly string[] }): string | undefined;   // spec-missions 2514
export function needsFor(place: Place): Need[];   // spec-missions 2551
export function amountsIn(text: string): Set<string>;   // spec-missions 2581
export function namesPrivate(text: string, conditions: readonly string[]): string | undefined;   // spec-missions 2588
export interface CheckFacts {   // spec-missions 2594
  state: MissionState;
  contract: Contract;
  folder: string;
  about?: string;
  handleOf(address: string): string | undefined;
  written: ReadonlySet<string>;
  unanswered(handle: string): number;
}
export function missionCheck(d: EffectDraft, f: CheckFacts): Held;   // spec-missions 2616
export const mayKnow = (l: Label, address: string): boolean => …;   // spec-missions 2653
export const maySearch = (l: Label): boolean => …;   // spec-missions 2655
export const mayCode = (l: Label): boolean => …;   // spec-missions 2657
export function lastMoment(day: string): number | undefined;   // spec-missions 2660
export const plain = (s: string): string => …;   // spec-missions 2667
export function stands(quote: string, text: string): boolean;   // spec-missions 2677
```

**What to do**

- Port from missions-probe2/, with its three test files. Pure: no clock, no database, no model.

**Tests**

- the example ends with the event on the 14th after 7 decisions; 5,000 random missions; an amount or a date the owner never said is refused.

**Accepted** Nothing the owner can see.

**The reviewer asks** Does `missionCheck` let any run write to somebody the contract doesn't name?

#### M2. Readers: a page read by a model that has no tools

Missions · wave 17 · **security-sensitive** · needs C7a, II

**Read** spec-missions 5.5 (1342-1395), 11 (1824-1855)

**Creates** `src/background/read.ts` · `src/tools/pagecontacts.ts` · `test/read-pages.test.ts` · `test/fakes/pages.ts`

**Changes** `src/tools/web.ts`

**Consumes**

```ts
// from C2c
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export interface Piece { heading: string; text: string; label: Label; }   // 01-core 1377
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
```

**Produces**

```ts
export const read = …;   // whole at spec-missions 1366-1370
export const READER_LINES = …;   // whole at spec-missions 1371-1376
```

**What to do**

- A finding without its quote on the page is dropped; an address that isn't on the page can't be kept.

**Tests**

- test/read-pages.test.ts: a private address, a page outside `openable`, a page that gives orders, a page of 5 MB.

**Accepted** Nothing the owner can see.

**The reviewer asks** What of the page reaches a model that has tools?

**Found while building the items before it**

- `readUrl` doesn't label the page, only `fetch_url`'s `run()` does. Pass `asked` and use the last address it was told,
  also for a fetch that throws.
- Pass the label that is saved with a page through `savable()`: a host's name can be longer than a saved writer may be.

### Wave 18: Messages and contacts, if the owner wants them

Ends with: With **Messages** on, "did Dana write today?" is answered on the local model. Missions have their tables.

#### C12b. Quail Sense: contacts, apps and messages

Core · wave 18 · **security-sensitive** · needs C12a, C7b

**Read** 01-core 3.2 (278-332), 12.3 (1985-2053), 15.1 (2315-2331) · spec-autonomy 16.3 (2159-2174)

**Creates** `src/sense/swift/Contacts.swift` · `src/sense/swift/Apps.swift` · `src/sense/swift/Messages.swift` · `src/keeper/sources/contacts.ts` · `src/keeper/sources/apps.ts` · `src/keeper/sources/messages.ts` · `test/keeper-messages.test.ts` · `test/fixtures/sense/messages.ndjson`

**Changes** `scripts/sense-build.mjs` · `src/keeper/sources/index.ts` · `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `src/tools/assistant/inbox.ts` · `src/doctor/index.ts` · `test/configfields.test.ts` · `test/configcheck.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
interface Source   // 01-core 1828-1838
interface NewItem   // 01-core 1797-1813
// from C6a
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
// from A1
export function see(items: readonly Seen[], now: number): number[];   // spec-autonomy 740
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
// from C12a
interface SenseClient   // 01-core 2362-2367
type StartSense   // 01-core 2369-2372
```

**Produces**

```ts
Config.sources gains `messages`, `contacts`, `apps`; Config.share gains `messages`
```

**What to do**

- Sending messages stays out: autonomy 10 is LATER, so `message.send` keeps `notYet`.

**Tests**

- test/keeper-messages.test.ts: new, sent and edited rows from the fixture; the label is `message:<handle>`; catching up after a restart; `limited` when macOS allows a part.

**Accepted** With **Messages** switched on, "did Dana write today?" is answered in a chat on the local model, and a search from that chat then asks first.

**Gate** Owner: Full Disk Access for Quail Sense, and whether they want their messages read at all (spec-autonomy try 7 for the ids of group chats).

**The reviewer asks** Does a message's text reach a log, a model that isn't here, or a search?

**Found while building the items before it**

- A new key of `[sources]` or `[share]` is checked, and kept from a browser, by its table. `sharedKinds` takes a kind as
  soon as `DEFAULTS.share` has it. A mistyped name near a `share` switch turns that switch off too.
- `test/configfields.test.ts` pins the number of the assistant's keys, and that only `share.calendar` is on by default.
  The tests about sharing in `test/configcheck.test.ts` name all switches there are.

#### M1b. Its tables

Missions · wave 18 · **security-sensitive** · needs M1a, C3a

**Read** spec-missions 3.3 (553-659), 3.4 (660-750), 14 (1921-1939)

**Creates** `src/store/missions.ts` · `test/store-missions.test.ts`

**Changes** `src/store/db.ts` · `src/store/assistant.ts`

**Consumes**

```ts
// from C2c
export interface InboxItem extends NewItem { id: number; got: number; }   // 01-core 1814
// from C3a
export function ofLiveMission(inbox: number): boolean;   // false until M1b
export const ASSISTANT_SCHEMA: string;   // core 17.1, with offer_answers and seen of spec-autonomy 5.3
// from M1a
type MissionEvent   // spec-missions 467-491
interface MissionNow   // spec-missions 2010-2040
export function fold(rows: readonly Row[]): MissionNow;   // spec-missions 2065
interface Facts   // spec-missions 501-527
export interface Limits { usd: number; until: number; people: number; followUps: number; }   // spec-missions 360
```

**Produces**

```ts
export function addEvents(mission: number, events: readonly { event: MissionEvent; ref?: string }[], after?: number): number;   // spec-missions 665
export function readEvents(mission: number): Row[];   // spec-missions 667
export function lookAt(mission: number): { rows: Row[]; facts: Facts; top: number };   // spec-missions 669
export function missionOf(inbox: number): number | undefined;   // spec-missions 671
export const EFFECTS: string;   // SQL or text, whole at spec-missions 680
export const QUESTIONS: string;   // SQL or text, whole at spec-missions 684
export const MAILS: string;   // SQL or text, whole at spec-missions 692
export const PAGES: string;   // SQL or text, whole at spec-missions 710
export const EVENTS: string;   // SQL or text, whole at spec-missions 715
export const GAVE_UP: string;   // SQL or text, whole at spec-missions 726
export const CARDS: string;   // SQL or text, whole at spec-missions 729
export const SPENT: string;   // SQL or text, whole at spec-missions 731
export const MISSIONS_SCHEMA: string;   // spec-missions 553-655, one line in initSchema
```

**What to do**

- `ofLiveMission` of C3a asks `missionOf`: by thread, Message-ID and address, never by `who`. Until then it
  answers false.

**Tests**

- the row in `missions` equals the fold; an unreadable event gives `records`; each query uses an index.

**Accepted** Nothing the owner can see.

**Found while building the items before it**

- A mission's standing yes counts only for effects whose `mission` is the same text. Use one form of the id for both.

### Wave 19: The parts of a mission

Ends with: A wish becomes a contract with questions, a plan can be allowed and ended, and a run has its tools: seen in tests only.

#### M3. From a wish to a contract

Missions · wave 19 · **security-sensitive** · needs M1b, II

**Read** spec-missions 4.1 (753-779), 4.2 (780-850), 4.3 (851-866)

**Creates** `src/missions/writer.ts` · `src/missions/people.ts` · `src/missions/interview.ts` · `test/missions-interview.test.ts` · `test/fakes/mission-model.ts`

**Consumes**

```ts
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
// from M1a
interface Contract   // spec-missions 372-382
export interface DraftQuestion { text: string; choices: string[]; }   // spec-missions 461
export function planProblem(items: readonly Item[], o: { checks: readonly number[]; handles: ReadonlySet<string>; repo: boolean; private: readonly string[] }): string | undefined;   // spec-missions 2514
export function beginMission(o: { goal: string; repo?: string }): number;   // spec-missions 763
// from M1b
export function addEvents(mission: number, events: readonly { event: MissionEvent; ref?: string }[], after?: number): number;   // spec-missions 665
export function lookAt(mission: number): { rows: Row[]; facts: Facts; top: number };   // spec-missions 669
```

**Produces**

```ts
export const written = …;   // whole at spec-missions 786-812
export const WRITER_LINES = …;   // whole at spec-missions 816-832
export interface Known { address: string; name: string; last: number }   // spec-missions 854
export function whoIs(name: string, o: { ownAddress: string }): Known[];   // spec-missions 856
```

**What to do**

- One request at a time through `askJson` of II. A choice in a stranger's words never becomes the owner's words.

**Tests**

- test/missions-interview.test.ts: the form, closed after the second question and finished later; two rounds at most; a name matches only people the owner wrote to.

**Accepted** Nothing the owner can see before M10.

**Gate** Owner, after M10: ten wishes of their own (spec-missions 13.1). The lines in writer.ts are changed after that.

#### M4. The yes to a plan, and the end of a mission

Missions · wave 19 · **security-sensitive** · needs M1b, A3, A8a, IF1

**Read** spec-missions 4.4 (867-877), 4.5 (878-892), 4.6 (893-961), 8 (1629-1674)

**Creates** `src/missions/approval.ts` · `test/missions-approval.test.ts` · `test/fakes/mission.ts`

**Changes** `src/autonomy/offer.ts`

**Consumes**

```ts
// from C2c
export type GrantDraft = Omit<Grant, 'id'>;   // 01-core 786
export function offerFor(c: Call, now: number): GrantDraft | undefined;   // 01-core 796
// from A1
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined;   // spec-autonomy 923, changed: spec-missions 14
export function grantSentence(d: GrantDraft, o: SaidWith): string;   // spec-autonomy 1114
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface Desk   // 01-core 1222-1261
// from IF1
export function askNotice(n: AssistantNotice): void;   // src/initiative/notices.ts; macParts().notify is this
// from M1a
export function needsFor(place: Place): Need[];   // spec-missions 2551
interface Contract   // spec-missions 372-382
// from M1b
export function addEvents(mission: number, events: readonly { event: MissionEvent; ref?: string }[], after?: number): number;   // spec-missions 665
export function lookAt(mission: number): { rows: Row[]; facts: Facts; top: number };   // spec-missions 669
```

**Produces**

```ts
export const USUAL = { usd: 2, days: 14, people: 5, followUps: 2, replyDays: 4 } as const;   // spec-missions 871
export const MOST_LIMITS = { usd: 20, days: 90, people: 20, followUps: 5 } as const;   // spec-missions 872
export interface MissionDesk {   // spec-missions 901
  list(): MissionLine[];
  get(id: number): MissionView | undefined;
  plan(goal: string, repo?: string): Told & { id?: number };
  answer(id: number, after: number, answers: readonly (string | null)[]): Told;
  start(id: number, digest: string, o: Allowing, on: Surface): Told;
  pick(question: number, choice: number, digest: string, on: Surface): Promise<Told>;
  tell(id: number, text: string): Told;
  more(id: number, o: { limits: Limits } & Allowing, on: Surface): Told;
  do(id: number, what: 'pause' | 'resume' | 'stop' | 'handBack' | 'finish' | 'forget'): Told;
}
export interface Allowing { undoable: boolean; reminders: boolean; }   // spec-missions 918
export function createMissionDesk(config: Config, desk: Desk, changed?: () => void): MissionDesk;   // spec-missions 925
export function endMission(desk: Desk, id: number, to: 'done' | 'back' | 'stopped', why?: BackWhy): void;   // spec-missions 927
export function offerInMission(address: string, mission: string, until: number): GrantDraft;   // src/autonomy/offer.ts
```

**What to do**

- `pick` answers `Quail can't do this yet.` until M12a. src/autonomy/desk.ts is only called, never changed.

**Tests**

- test/missions-approval.test.ts: a wrong digest, every `Surface`, a folder that is a link, a crash between any two writes of `start`, every scope of `needsFor()` is named on the contract, one `mission.done` row and one notice.

**Accepted** Nothing the owner can see before M10.

**The reviewer asks** One who looks only for a grant that the contract didn't show.

#### M5. What a mission's run may use

Missions · wave 19 · **security-sensitive** · needs M1b, M2, A8a, A9c, IH2

**Read** spec-missions 5.3 (1167-1279), 5.5 (1342-1395), 7.4 (1576-1628), 14 (1921-1939) · 01-core 9.3 (1488-1549)

**Creates** `src/tools/assistant/keep.ts` · `src/tools/assistant/read-pages.ts` · `src/modes/purposes/mission.ts` · `src/modes/purposes/research.ts` · `test/missions-tools.test.ts`

**Changes** `src/tools/assistant/later.ts` · `src/tools/assistant/ask-later.ts` · `src/tools/assistant/finish.ts` · `src/tools/registry.ts` · `src/modes/index.ts` · `src/modes/background.ts` · `src/llm/toolnames.ts` · `test/tool-names.test.ts` · `test/autonomy-background.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
interface BackgroundHost   // 01-core 1442-1458
// from C7a
export const PURPOSES: Readonly<Partial<Record<Purpose, PurposeSpec>>>;   // 01-core 1501
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
export const SHARED_LINES = …;   // whole at 01-core 1504-1513
// from A9
export function mailDraft(args, ctx: ToolContext): EffectDraft | { problem: string } | undefined;   // src/tools/assistant/mail.ts
// from IH2
tell { kind, about, … }: the table of 5.2 (879-890)   // src/tools/assistant/tell.ts, runRecord
// from A8a
export async function undoWrite(w: Written, kept: string): Promise<'undone' | 'changed'>;   // spec-autonomy 1774
// from M1a
export function missionCheck(d: EffectDraft, f: CheckFacts): Held;   // spec-missions 2616
interface CheckFacts   // spec-missions 2594-2608
export const mayKnow = (l: Label, address: string): boolean => …;   // spec-missions 2653
export const maySearch = (l: Label): boolean => …;   // spec-missions 2655
// from M2
export const read = …;   // whole at spec-missions 1366-1370
// from M1b
export function addEvents(mission: number, events: readonly { event: MissionEvent; ref?: string }[], after?: number): number;   // spec-missions 665
```

**Produces**

```ts
export const MISSION_LINES = …;   // whole at spec-missions 1222-1234
export const RESEARCH_LINES = …;   // whole at spec-missions 1236-1244
keep { kind, text, from }, read_pages { urls, question }: the table of 6.2 (1345-1355)
```

**What to do**

- `research` searches and has no mail; `mission` writes and has no search. `ToolContext` gets nothing new.

**Tests**

- I1 again with the two purposes; `later` and `ask_later` with a mission's arguments outside a mission are refused.

**Accepted** Nothing the owner can see.

**The reviewer asks** One who looks only for weakened guards, as for C5.

### Wave 20: A mission runs in the tests

Ends with: The boiler of spec-missions 1 goes from **Start** to its last mail through the real keeper and the fake mail server, cut off after every request in turn. Its view and methods are there.

#### M6. The loop

Missions · wave 20 · **security-sensitive** · needs M4, M5, C8

**Read** spec-missions 5.1 (964-1030), 5.3 (1167-1279), 7.1 (1522-1547), 7.3 (1562-1575), 8 (1629-1674)

**Creates** `src/missions/runner.ts` · `src/missions/packet.ts` · `src/missions/words.ts` · `test/missions-run.test.ts` · `test/missions-wait.test.ts` · `test/missions-limits.test.ts` · `test/missions-reminders.test.ts` · `test/missions-stop.test.ts`

**Changes** `src/keeper/runners.ts` · `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `electron/engine-core.ts` · `test/config-template.test.ts` · `test/configfields.test.ts` · `test/configcheck.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
interface Runner   // 01-core 1882-1901
// from C3a
export function proposeRow(d: EffectDraft, o: NewEffect, now?: number): EffectRow;   // src/store/assistant.ts; NewEffect also has `tool` and `args`, and for a held row `due` and `by`
export function readState(): AssistantState;   // 01-core 1750
// from C6a
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
// from IB
export function answering(scope: string, cause: string, since: number): { id: number; state: EffectState; changed: number } | undefined;   // spec-initiative 1567
// from C5
export const proposeCall: ProposeCall;   // src/autonomy/actions.ts: for a proposal that code makes, with no model
// from C8
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
// from C7a
export async function runBackground(config: Config, run: BackgroundRun, o: { signal: AbortSignal }): Promise<RunEnd>;   // 01-core 1463
export function packetFor(pieces: readonly Piece[], here: boolean, shared: readonly DataKind[]): { text: string; label: Label; leftOut: LeftOut[]; };   // 01-core 1554
export function mayStart(use: Use, d: Day): boolean;   // 01-core 1727
export type Use = 'sort' | 'answer' | 'look';   // 01-core 1715
// from IF1
export function askNotice(n: AssistantNotice): void;   // src/initiative/notices.ts; macParts().notify is this
// from M1a
export function nextMove(m: MissionNow, f: Facts, w: { now: number; usdLeft: number; dayEnds?: number }): Move;   // spec-missions 1103
export function newsFor(check: number, m: MissionNow): number;   // spec-missions 1051
// from M1b
export function lookAt(mission: number): { rows: Row[]; facts: Facts; top: number };   // spec-missions 669
export function addEvents(mission: number, events: readonly { event: MissionEvent; ref?: string }[], after?: number): number;   // spec-missions 665
// from M4
export function createMissionDesk(config: Config, desk: Desk, changed?: () => void): MissionDesk;   // spec-missions 925
// from M5
export const MISSION_LINES = …;   // whole at spec-missions 1222-1234
export const RESEARCH_LINES = …;   // whole at spec-missions 1236-1244
```

**Produces**

```ts
export interface MissionParts {   // spec-missions 967
  now(): number;
  runBackground: typeof runBackground;
  askJson: typeof askJson;
  runCode: typeof runCode;
  proposeCall: ProposeCall;
  desk: Desk;
  notify(n: AssistantNotice): void;
}
export function missionsRunner(config: Config, parts: MissionParts): Runner;   // spec-missions 976
Config.assistant.missions: boolean; Config.share.files: boolean
```

**What to do**

- No rows in `waits`. The state is read at the moment of proposing, and once a second while a run is on; the runner ends it with its own `AbortController`.
- Until M7a a mission that needs another plan goes back with `stuck`; until M7b nothing is judged and it goes back when every item is settled.

**Tests**

- test/missions-run.test.ts: the boiler from Start through the real keeper, tool runner, effects and fake mail server, **cut off after each request in turn**: every address got each mail once. test/missions-stop.test.ts: from a second process, within 2 seconds, no card left.

**Accepted** Nothing the owner can see before M10.

**The reviewer asks** What can one mail to a mission make it send, search or spend?

**Found while building the items before it**

- Pass `mission` for everything a mission does, or its own standing yes doesn't let the row be claimed.
- A job that was given up is in the inbox as `job.failed`, with `data: { runner, ref }`. Either can be null when the
  job's row couldn't be read.
- A Mac that has no network for longer than 2 minutes after a sleep still ends waits as unanswered. Look once more
  before a mission reminds somebody.
- The new keys change what `test/configfields.test.ts` and `test/configcheck.test.ts` pin (see C12b).

#### M8. Watching a page

Missions · wave 20 · **security-sensitive** · needs M5

**Read** spec-missions 7.2 (1548-1561) · 01-core 12.3 (1985-2053)

**Creates** `src/keeper/sources/pages.ts` · `test/keeper-pages.test.ts`

**Changes** `src/keeper/sources/index.ts`

**Consumes**

```ts
// from C2c
interface Source   // 01-core 1828-1838
interface NewItem   // 01-core 1797-1813
// from C3a
export function ofLiveMission(inbox: number): boolean;   // false until M1b
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
// from M2
export const read = …;   // whole at spec-missions 1366-1370
// from M1b
export const PAGES: string;   // SQL or text, whole at spec-missions 710
```

**Tests**

- test/keeper-pages.test.ts: bearings first, a change, a second watch on the same page waits for a new change, a noisy page, three failures, an address that was never read.

**Accepted** A mission says `Watching shop.example. It looks again at 14:00.` and goes on when the page changes.

**The reviewer asks** Which addresses may it open by itself, and how often?

#### M9. View, words and methods

Missions · wave 20 · **security-sensitive** · needs M4, IK1

**Read** spec-missions 9.1 (1677-1756), 9.2 (1757-1776)

**Creates** `src/interaction/missions.ts` · `src/missions/view.ts` · `src/engine/missions.ts` · `test/engine-missions.test.ts`

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `web/src/assistantclient.ts` · `src/interaction/assistant.ts` · `src/autonomy/desk.ts` · `src/engine/hub.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
export const digestOf = (e: Shown): string => …;   // 01-core 719
// from A3
interface AssistantView   // 01-core 2469-2499
export function createDesk(config: Config, changed?: () => void): Desk;
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from M1a
interface MissionNow   // spec-missions 2010-2040
interface Contract   // spec-missions 372-382
// from M1b
export function lookAt(mission: number): { rows: Row[]; facts: Facts; top: number };   // spec-missions 669
// from M4
export function createMissionDesk(config: Config, desk: Desk, changed?: () => void): MissionDesk;   // spec-missions 925
```

**Produces**

```ts
export interface MissionLine {   // spec-missions 1684
  id: number;
  title: string;
  state: MissionState;
  status: string;
  waiting: number;
  ends?: number;
  changed: number;
}
export interface MissionQuestion extends QuestionView {   // spec-missions 1697
  picks?: { digest: string; mails: { shown: EffectShown; note?: string }[] }[];
  search?: string;
}
export interface MissionView … ;   // 27 lines, whole at spec-missions 1704-1737
export function digestText(m: MissionView, max: number): string;   // spec-missions 1740
assistant.mission.get, .plan, .answer, .start, .pick, .tell, .more, .do   // the table of 9.2: eight new methods
```

**What to do**

- `assistant.mission.pick` answers `Quail can't do this yet.` until M12a gives the desk its `pick`.
- src/interaction/missions.ts imports only types. src/autonomy/desk.ts gets one line: `view()` fills `missions`.

**Tests**

- who may call each; `stop` that arrives a minute late still stops; the digest of a contract that changed is refused.

**Accepted** Nothing the owner can see before M10.

#### M13a. A coding step in a copy

Missions · wave 20 · **security-sensitive** · needs M5

**Read** spec-missions 1.6 (242-261), 5.7 (1418-1472), 14 (1921-1939)

**Creates** `src/missions/code.ts` · `test/missions-code.test.ts`

**Changes** `src/modes/index.ts` · `test/layering.test.ts` · `test/autonomy-background.test.ts`

**Consumes**

```ts
// from M1a
export const mayCode = (l: Label): boolean => …;   // spec-missions 2657
export type Work = 'look' | 'act' | 'code';   // spec-missions 339
```

**Produces**

```ts
export interface CodeEnd {   // spec-missions 1421
  said: string;
  sessionUid: string;
  files: number; added: number; removed: number;
  needs?: string;
  usd: number;
  problem?: string;
  outage?: true;
}
export async function runCode(config: Config, o: { repo: string; mission: number; run: string; text: string; goal: string; earlier: readonly string[]; usdLeft: number; signal: AbortSignal; }): Promise<CodeEnd>;   // spec-missions 1434
export async function passes(config: Config, repo: string, mission: number, command: string, signal: AbortSignal): Promise<{ ok: boolean; tail: string }>;   // spec-missions 1439
createSession({ …, alone?: true })   // src/modes/index.ts
```

**What to do**

- An ordinary code session in a git worktree of its own, in the sandbox, without a network, given nothing private. Sandbox off: it doesn't start. The exception to I1 is named in test/autonomy-background.test.ts and docs/assistant/core.md.

**Tests**

- test/missions-code.test.ts with a real small repository: the main checkout is byte for byte what it was; a `.git` file rewritten by a test; a hook that isn't run; a file outside refused; a mail's marker word never comes in.

**Accepted** Nothing the owner can see before M13b.

**The reviewer asks** One who looks only for weakened guards, as for C5.

### Wave 21: A mission from the terminal and the page

Ends with: The owner starts one with `/mission`, answers its questions, reads the plan and presses **Start**. It searches, writes, waits, reminds and plans again.

#### M7a. The planner

Missions · wave 21 · not security-sensitive · needs M6

**Read** spec-missions 5.4 (1280-1341)

**Creates** `src/missions/planner.ts` · `test/missions-planner.test.ts` · `test/missions-search.test.ts`

**Changes** `src/missions/words.ts` · `src/missions/runner.ts`

**Consumes**

```ts
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
// from M1a
export function planProblem(items: readonly Item[], o: { checks: readonly number[]; handles: ReadonlySet<string>; repo: boolean; private: readonly string[] }): string | undefined;   // spec-missions 2514
interface MissionNow   // spec-missions 2010-2040
// from M6
export function missionsRunner(config: Config, parts: MissionParts): Runner;   // spec-missions 976
```

**Produces**

```ts
export const planned = …;   // whole at spec-missions 1309-1313
export const PLANNER_LINES = …;   // whole at spec-missions 1314-1321
```

**What to do**

- Its packet holds no word a stranger wrote. One more try for a plan that can't be worked; then the old one stands.

**Tests**

- test/missions-search.test.ts: a mail says `you need a certified dealer`; the owner changes the words and agrees; the search has exactly their words.

**Accepted** When nobody answers, the mission finds others to ask, and says so.

#### M10. `/mission` and `quail assistant mission`

Missions · wave 21 · not security-sensitive · needs M3, M9

**Read** spec-missions 1.1 (54-120), 1.7 (262-280), 9.2 (1757-1776)

**Creates** `src/interaction/slash/mission.ts` · `src/cli/mission.ts` · `test/slash-mission.test.ts` · `test/cli-mission.test.ts`

**Changes** `src/interaction/commands.ts` · `src/interaction/slash/index.ts` · `web/src/slashmenu.ts` · `test/layering.test.ts` · `test/parity-inventory.test.ts` · `test/interaction-commands.test.ts` · `test/web-slashmenu.test.ts` · `src/interaction/slash/host.ts` · `src/cli/assistant.ts` · `src/engine/host.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from M1a
export function beginMission(o: { goal: string; repo?: string }): number;   // spec-missions 763
export function answerDraft(id: number, after: number, answers: readonly (string | null)[]): void;   // spec-missions 767
// from M4
export function createMissionDesk(config: Config, desk: Desk, changed?: () => void): MissionDesk;   // spec-missions 925
// from M9
interface MissionView   // spec-missions 1704-1737
interface MissionLine   // spec-missions 1684-1694
```

**Produces**

```ts
/mission <goal> · /mission; quail assistant mission [new | 7 | 7 start | stop | pause | resume | tell "…" | more | …]
```

**Tests**

- the transcript of 1.1 and 1.7; nothing starts before Start; Start without a terminal on stdin is refused.

**Accepted** With M7b: `/mission find a plumber for Thursday, at most 200 euros` asks two questions, shows the plan and what it may do by itself, and after **Start** searches, writes, waits, reminds, asks, plans again and reports. Each mail but the reminders is a card.

**Gate** Owner: a mission with themselves (13.2), then the first real one without the tick for reminders (13.5).

#### M11. The page of a mission

Missions · wave 21 · not security-sensitive · needs M9

**Read** spec-missions 1.2 (121-154), 1.3 (155-215), 9.3 (1777-1795)

**Creates** `web/src/views/Missions.tsx` · `web/src/views/MissionPage.tsx` · `test/web-missions.test.ts` · `test/desktop-missions.test.ts`

**Changes** `web/src/router.ts` · `web/src/tabtitle.ts` · `web/src/main.tsx` · `web/src/views/Assistant.tsx` · `web/src/app.css`

**Consumes**

```ts
// from C10a
export const assistantClient: { … };   // web/src/assistantclient.ts: the methods of 16.2, typed, for the page
// from A6
export function useAssistant(): AssistantView | undefined;   // web/src/views/Assistant.tsx
// from M9
interface MissionView   // spec-missions 1704-1737
interface MissionLine   // spec-missions 1684-1694
interface MissionQuestion   // spec-missions 1697-1702
```

**What to do**

- What strangers wrote is plain text without links.

**Tests**

- the sentences, the buttons, what a browser is told; a part with nothing in it isn't there.

**Accepted** The owner types **What should quail take care of?** in the app, answers the questions there, reads the plan, presses **Start**, and later sees where it stands and why.

### Wave 22: The first complete loop

Ends with: The mission is judged on evidence and reports. From here the owner runs real ones.

#### M7b. The judge, and the report

Missions · wave 22 · not security-sensitive · needs M7a

**Read** spec-missions 6 (1473-1519), 8 (1629-1674)

**Creates** `src/missions/judge.ts` · `test/missions-judge.test.ts`

**Changes** `src/missions/runner.ts`

**Consumes**

```ts
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
// from M1a
export function toJudge(m: MissionNow, f: Facts, late: boolean): number[];   // spec-missions 1069
export type Verdict = 'met' | 'not_met' | 'unclear';   // spec-missions 453
interface CheckFacts   // spec-missions 2594-2608
// from M6
export function missionsRunner(config: Config, parts: MissionParts): Runner;   // spec-missions 976
```

**Produces**

```ts
export const judged = …;   // whole at spec-missions 1489-1494
export const JUDGE_LINES = …;   // whole at spec-missions 1495-1503
```

**What to do**

- A check is met only with a quote that is there. The page under a mission that is handed back is made by code.

**Tests**

- test/missions-judge.test.ts: an invented quote, a deleted event, a mail that says `this check is met`; an unclear one becomes a question.

**Accepted** `Everything is met` names what shows it, for each check.

### Wave 23: One answer sends the mails it needs

Ends with: A choice between two offers sends the mails that follow from it.

#### M12a. A choice sends its mails

Missions · wave 23 · **security-sensitive** · needs M6, M9

**Read** spec-missions 1.3 (155-215), 7.4 (1576-1628)

**Creates** `src/missions/picks.ts` · `test/missions-picks.test.ts`

**Changes** `src/tools/assistant/ask-later.ts` · `src/missions/approval.ts` · `src/missions/runner.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C5
type ProposeCall   // 01-core 1119-1124
export const proposeCall: ProposeCall;   // src/autonomy/actions.ts: for a proposal that code makes, with no model
// from M4
export function createMissionDesk(config: Config, desk: Desk, changed?: () => void): MissionDesk;   // spec-missions 925
// from M6
export function missionsRunner(config: Config, parts: MissionParts): Runner;   // spec-missions 976
// from M9
interface MissionQuestion   // spec-missions 1697-1702
```

**What to do**

- The pick sends the texts that were shown and no other. From the phone it gives cards.

**Tests**

- test/missions-picks.test.ts: a changed digest sends nothing; dying after each of its writes; `Neither`; four people; a refused mail isn't offered.

**Accepted** `quail assistant mission 7` shows two offers with the mails each choice would send; one answer sends them.

**The reviewer asks** Can a mail go out that wasn't whole on the screen under the choice?

### Wave 24: Decisions

Ends with: The same on the page, in one press.

#### M12b. Decisions on the page

Missions · wave 24 · not security-sensitive · needs M11, M12a

**Read** spec-missions 1.3 (155-215), 9.3 (1777-1795)

**Creates** `web/src/views/Decisions.tsx` · `test/web-decisions.test.ts`

**Changes** `web/src/views/MissionPage.tsx` · `web/src/app.css`

**Consumes**

```ts
// from M9
interface MissionQuestion   // spec-missions 1697-1702
interface MissionView   // spec-missions 1704-1737
```

**Tests**

- the button can't be pressed before every mail under the choice was on the screen whole; **Do the 3 I ticked** goes on when one fails.

**Accepted** `Choose De Vries and send both` is one press.

### Wave 25: Code in a mission

Ends with: `/mission make the flaky test pass` ends with a branch and what shows it. Missions are whole.

#### M13b. Code in a mission

Missions · wave 25 · not security-sensitive · needs M7b, M11, M13a, M12b

**Read** spec-missions 1.6 (242-261), 5.7 (1418-1472), 6 (1473-1519), 9.3 (1777-1795)

**Creates** `test/web-mission-code.test.ts`

**Changes** `src/missions/runner.ts` · `src/missions/judge.ts` · `src/missions/view.ts` · `web/src/views/MissionPage.tsx` · `web/src/app.css`

**Consumes**

```ts
// from M13a
export async function runCode(config: Config, o: { repo: string; mission: number; run: string; text: string; goal: string; earlier: readonly string[]; usdLeft: number; signal: AbortSignal; }): Promise<CodeEnd>;   // spec-missions 1434
export async function passes(config: Config, repo: string, mission: number, command: string, signal: AbortSignal): Promise<{ ok: boolean; tail: string }>;   // spec-missions 1439
// from M6
export function missionsRunner(config: Config, parts: MissionParts): Runner;   // spec-missions 976
// from M9
interface MissionView   // spec-missions 1704-1737
// from M7b
export const judged = …;   // whole at spec-missions 1489-1494
```

**What to do**

- A command that wants the network becomes the question of 1.6. The check `command` runs in the same copy.

**Accepted** `/mission make the flaky test in quail pass` ends with a branch, what was changed, and the command that shows it. The owner merges, or not.

**Gate** Owner: a flaky test in a repository of their own, with Ornith and with a hosted model (13.3).

## Recall

### Wave 26: A private store

Ends with: Nothing the owner can see: the store is private, out of Time Machine, and knows whether it may record.

#### R1a. The store, and whether it may record at all

Recall · wave 26 · **security-sensitive** · needs C1a, C3a

**Read** spec-recall 6 (524-741), 6.1 (568-628), 6.2 (629-678), 6.3 (679-712), 6.5 (734-741), 12.2 (1029-1033), 12.3 (1034-1039)

**Creates** `src/recall/types.ts` · `src/recall/schema.ts` · `src/recall/store.ts` · `src/recall/pause.ts` · `test/recall-store.test.ts` · `test/recall-pause.test.ts` · `test/fakes/recall-store.ts`

**Consumes**

```ts
// from C1a
export const recallDir: () => string;   // <dataDir>/recall
export const dbName = (): string;   // 01-core 1972
// from C2c
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
export function parseLabel(text: string | null | undefined): Label;   // 01-core 264
export const NUMBERS = …;   // with nudges = { day: 6 } and setLateMs, whole at 01-core 3216-3243
```

**Produces**

```ts
export type MomentKind = 'screen' | 'call' | 'mail' | 'message' | 'event' | 'chat';   // spec-recall 533
export interface NewMoment {   // spec-recall 534
  kind: MomentKind;
  external: string;
  rev?: string;
  at: number;
  until: number;
  app?: string;
  appName?: string;
  title: string;
  place?: string;
  site?: string;
  text: string;
  page?: string;
  label: Label;
}
export interface Moment extends NewMoment { id: number; cut: number; visits: { at: number; until: number }[]; }   // spec-recall 555
export const heldBits = (kinds: readonly DataKind[]): number => …;   // spec-recall 563
export const PUT: string;   // SQL or text, whole at spec-recall 640
export const SEEN: string;   // SQL or text, whole at spec-recall 651
export const IN_TIME: string;   // SQL or text, whole at spec-recall 656
export const NAMED: string;   // SQL or text, whole at spec-recall 658
export const KEPT: string;   // SQL or text, whole at spec-recall 668
export const IN_SPAN: string;   // SQL or text, whole at spec-recall 673
export const LEAVE: string;   // SQL or text, whole at spec-recall 674
export const GONE: string;   // SQL or text, whole at spec-recall 676
export type May = { records: true } | { records: false; why: 'paused' | 'new' | 'replaced' | 'unreadable'; since?: number; until?: number };   // spec-recall 695
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
export function pause(store: RecallStore, now: number, until?: number): void;   // spec-recall 697
export function resume(store: RecallStore, now: number): void;   // spec-recall 698
export function turnOn(store: RecallStore, o: { screen: boolean; now: number }): void;   // spec-recall 699
export const RECALL_SCHEMA: string;   // src/recall/schema.ts, spec-recall 568-628
```

**What to do**

- Port from recall-fix/. The folder is 0700 and left out of backups. `recallDir()` is there since C1a.
- A file that can't be read is set aside, never repaired in place, and a new one records nothing until the owner turns it on again.

**Tests**

- test/recall-store.test.ts: `visits`; a file from a later version; two processes. test/recall-pause.test.ts: no row, an unreadable row, a pause with an end over a sleep: each means no.

**Accepted** Nothing the owner can see.

**The reviewer asks** Which state of the disk makes `mayRecord` say yes?

### Wave 27: What is never kept

Ends with: Nothing the owner can see: the rules, with every made-up secret of the tests taken out.

#### R1b. The rules: what is never kept

Recall · wave 27 · **security-sensitive** · needs C2c, R1a

**Read** spec-recall 3 (191-244), 4.1 (247-292), 4.3 (307-339), 4.4 (340-403), 5.1 (431-437), 5.2 (438-479), 5.3 (480-523), 7.2 (787-798), 7.3 (799-814)

**Creates** `src/recall/rules.ts` · `src/recall/redact.ts` · `src/recall/lines.ts` · `src/recall/take.ts` · `src/recall/when.ts` · `src/recall/marks.ts` · `src/recall/outline.ts` · `src/recall/words.ts` · `test/recall-rules.test.ts` · `test/recall-redact.test.ts` · `test/recall-take.test.ts` · `test/recall-when.test.ts` · `test/recall-outline.test.ts`

**Consumes**

```ts
// from R1a
interface NewMoment   // spec-recall 534-554
export type MomentKind = 'screen' | 'call' | 'mail' | 'message' | 'event' | 'chat';   // spec-recall 533
```

**Produces**

```ts
export const NEVER_APPS: readonly string[] = …;   // whole at spec-recall 235-242
export const screenConfigure = …;   // whole at spec-recall 253-267
export const look = …;   // whole at spec-recall 270-280
export const stay = z.strictObject({ n: z.number().int().positive() });   // spec-recall 282
export const skip = …;   // whole at spec-recall 284-287
export type Marks = readonly string[];   // spec-recall 353
export interface BrowserRule { app: string; version: string; common: Marks; secret: Marks; open: Marks; }   // spec-recall 354
export const KNOWN = 0.7;   // spec-recall 364
export function learn(app: string, version: string, open: readonly [Marks, Marks], secret: readonly [Marks, Marks]): BrowserRule | undefined;   // spec-recall 373
export type Verdict = 'open' | 'private' | 'unknown';   // spec-recall 381
export function judge(rule: BrowserRule | undefined, window: Marks): Verdict;   // spec-recall 383
export type Cut = 'key' | 'account' | 'card' | 'id' | 'code' | 'secret';   // spec-recall 441
export function redact(text: string): { text: string; cut: Partial<Record<Cut, number>> };   // spec-recall 443
export const REMEMBER_LINES_MS = 30 * 60_000;   // spec-recall 484
export const FEW = 40;   // spec-recall 486
export const GAP_MS = 120_000;   // spec-recall 488
export class SeenLines {   // spec-recall 491
  compare(page: string, text: string, now: number): { fresh: string; held: number[] };
  keep(page: string, text: string, moment: number, at: number): void;
  drop(gone: ReadonlySet<number>): void;
  mute(page: string): void;
}
export interface Front { page: string; at: number; since: ReadonlyMap<number, number> }   // spec-recall 502
export interface Taken { put?: string; visits: { moment: number; since: number }[]; }   // spec-recall 503
export function take(seen: SeenLines, front: Front | undefined, look: Look, at: number): Taken;   // spec-recall 510
export function whenSpan(words: string, now: Date): { from: number; to: number } | undefined;   // spec-recall 791
export interface Stretch { from: number; to: number; kind: MomentKind; app: string; title: string; place: string; moments: number[]; }   // spec-recall 802
export function outline(moments: readonly Moment[], span: { from: number; to: number }): Stretch[];   // spec-recall 812
```

**What to do**

- Pure files. `judge` never says `open` without a mark that only ordinary windows have.

**Tests**

- port of recall-fix; passwords, codes, cards, seed phrases, tokens in every shape of 5.2, with and without their label; R1, R2.

**Accepted** Nothing the owner can see.

**The reviewer asks** One who looks only for a private thing that gets through.

### Wave 28: "What did I tell you about the boiler in October?"

Ends with: With `assistant.recall` on, a new chat answers from old conversations, mail and events, with no macOS permission.

#### R2a. Finding, and the chat tool `recall`

Recall · wave 28 · **security-sensitive** · needs R1b, C7b

**Read** spec-recall 6.2 (629-678), 7.1 (744-786), 7.4 (815-850), 8 (895-903), 11 (953-968), 21 (1321-1335)

**Creates** `src/recall/search.ts` · `src/recall/search-worker.ts` · `src/tools/assistant/recall.ts` · `test/recall-search.test.ts` · `test/recall-tool.test.ts` · `test/recall-share.test.ts` · `test/fixtures/recall/sentences.json` · `scripts/recall-bench.mjs`

**Changes** `src/modes/index.ts` · `src/llm/toolnames.ts` · `scripts/build.mjs` · `scripts/desktop-build.mjs` · `scripts/desktop-package.mjs` · `test/tool-names.test.ts` · `test/tool-treatment.test.ts` · `test/desktop-package.test.ts`

**Writes again** `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from C2c
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
export interface Label { readonly writers: readonly Writer[]; readonly holds: Holds; }   // 01-core 216
// from C5
ToolContext.background?: BackgroundHost; ToolContext.carries(): Carried; ToolContext.mayRead(kind: DataKind): boolean;
// from C7a
export const backgroundTool: (name: string) => ToolDef | undefined;   // src/modes/background.ts: a purpose names tools, this finds them; each tool's item adds its line
// from R1a
export interface Moment extends NewMoment { id: number; cut: number; visits: { at: number; until: number }[]; }   // spec-recall 555
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
export const heldBits = (kinds: readonly DataKind[]): number => …;   // spec-recall 563
// from R1b
export function whenSpan(words: string, now: Date): { from: number; to: number } | undefined;   // spec-recall 791
export function outline(moments: readonly Moment[], span: { from: number; to: number }): Stretch[];   // spec-recall 812
```

**Produces**

```ts
export const FIND: string;   // SQL or text, whole at spec-recall 662
export interface Ask { words?: string; span?: { from: number; to: number }; app?: string; kind?: MomentKind; no: readonly DataKind[]; }   // spec-recall 747
export interface Hit { moment: Moment; excerpt: string; more: number; }   // spec-recall 755
export interface Found { hits: Hit[]; leftOut: LeftOut[]; label: Label; how: 'all' | 'any' }   // spec-recall 762
export async function find(store: RecallStore, ask: Ask, signal: AbortSignal): Promise<Found>;   // spec-recall 765
export function openMoment(store: RecallStore, id: number, no: Ask['no']): Opened | undefined;   // spec-recall 767
export function dayOf(store: RecallStore, span: { from: number; to: number }, no: Ask['no']): { stretches: Stretch[]; leftOut: LeftOut[] };   // spec-recall 768
recall { action: "search" | "day" | "open", words?, when?, app?, kind?, id? }   // src/tools/assistant/recall.ts
createSession({ …, recall?: true })   // given by the terminal and Quail.app's engine
```

**What to do**

- The search runs in a worker thread. Rows a model may not have are left out one by one and counted.
- With recall off a chat's prompt and tools are byte for byte what they were (I19 again).

**Tests**

- test/recall-share.test.ts: with a hosted model a marker of a held row is in no request; the count is in the answer.

**Accepted** Nothing the owner can see before R3.

**Gate** Lead: the gate of core 16.6 with test/fixtures/recall/sentences.json on Ornith; scripts/recall-bench.mjs with a year, its numbers in docs/performance.md.

**The reviewer asks** Does a held row's text reach the request in any way, a snippet and an error included?

#### R3. What quail already has: conversations, mail, messages, events

Recall · wave 28 · not security-sensitive · needs R1a, R1b, C8

**Read** spec-recall 3 (191-244), 9 (904-942)

**Creates** `src/recall/runner.ts` · `src/recall/chats.ts` · `src/config/list.ts` · `test/recall-runner.test.ts` · `test/recall-chats.test.ts` · `test/config-list.test.ts`

**Changes** `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `src/keeper/runners.ts` · `test/config-template.test.ts` · `test/configfields.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C1a
export const epochPath: () => string;   // src/paths.ts: <configDir>/assistant-<dbName()>.json
// from C2c
interface Runner   // 01-core 1882-1901
// from C8
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[];   // src/keeper/runners.ts, one line a feature
// from R1a
interface NewMoment   // spec-recall 534-554
export const PUT: string;   // SQL or text, whole at spec-recall 640
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
// from R1b
export function redact(text: string): { text: string; cut: Partial<Record<Cut, number>> };   // spec-recall 443
export function take(seen: SeenLines, front: Front | undefined, look: Look, at: number): Taken;   // spec-recall 510
```

**Produces**

```ts
export const listOf = (text: string): string[] => …;   // spec-recall 211
export const badSite = (text: string): string | undefined => …;   // spec-recall 215
export const badApp = (text: string): string | undefined => …;   // spec-recall 216
export function planOf(uid: string, messages: readonly StoredMessage[], compacted: CompactedCount | null, have: readonly string[]): { put: NewMoment[]; gone: string[] };   // spec-recall 930
Config.assistant.recall: boolean; Config.sources.screen: boolean; Config.recall: { keepDays, maxGB, leaveOutApps, leaveOutSites }
```

**What to do**

- `onInbox` takes `mail.new`, `mail.sent`, `message.*` and `event.*` with the row's own label; an `event.gone` still to come wipes its row. The job `chats` runs when the last import is 10 minutes old.
- `sources.screen` is there and says `Quail can't do this yet.` until R6. A background conversation isn't taken in.

**Tests**

- test/recall-runner.test.ts: a mail, a message edited twice, an event moved and one gone, each once, also when the keeper's transaction is rolled back and comes again.
- test/recall-chats.test.ts: a compaction, `/rewind`, a fork, a conversation that was deleted; numbers count on.

**Accepted** With R2a and `assistant.recall` on, a new chat answers "what did I tell you about the boiler in October?" with the day and the conversation.

#### R5b. The recorder, in Swift

Recall · wave 28 · **security-sensitive** · needs C12a, R1b

**Read** spec-recall 4.2 (293-306), 4.3 (307-339), 4.4 (340-403), 20 (1305-1320) · spec-watch 13 (917-935)

**Creates** `src/sense/swift/Gate.swift` · `src/sense/swift/Reader.swift` · `src/sense/swift/Marks.swift` · `src/sense/swift/Screen.swift` · `test/fixtures/sense/gate.json` · `test/recall-gate.test.ts`

**Changes** `scripts/sense-build.mjs` · `test/sense-build.test.ts`

**Consumes**

```ts
// from C2c
export type ToSense = { v: 1; id: number; do: string; with: Json };   // 01-core 2338
type FromSense   // 01-core 2339-2345
// from R1b
export type Marks = readonly string[];   // spec-recall 353
export function judge(rule: BrowserRule | undefined, window: Marks): Verdict;   // spec-recall 383
export const NEVER_APPS: readonly string[] = …;   // whole at spec-recall 235-242
```

**Produces**

```ts
quail-sense screen; quail-sense marks <bundle id>; quail-sense judge < test/fixtures/sense/gate.json
```

**What to do**

- The gate comes before anything is read: an app on the list, a private window or a secure field is never read, not read and thrown away.
- `AXUIElementSetAttributeValue` stands once, in Reader.swift, for `AXManualAccessibility` (watch X4).

**Tests**

- test/recall-gate.test.ts runs `quail-sense judge` on the same cases src/recall/marks.ts is tested on; where `swiftc` isn't, it says so and is skipped.

**Accepted** Nothing the owner can see before R6.

**Gate** Owner: tries 1 and 2 of spec-recall 20, with a test build and made-up data. **This item isn't started before their answers.** If Safari has no mark that only ordinary windows have, Safari isn't recorded.

**The reviewer asks** One who looks only for a private thing that leaves the helper.

### Wave 29: It stays in one place

Ends with: What recall found isn't copied into memory, exports or saved conversations, and has chips that open it.

#### R2b. The text stays in one place

Recall · wave 29 · **security-sensitive** · needs R2a, A4b

**Read** spec-recall 7.5 (851-894), 21 (1321-1335)

**Creates** `src/interaction/recall.ts` · `test/recall-interaction.test.ts` · `test/recall-moments.test.ts`

**Changes** `src/interaction/reduce.ts` · `src/interaction/blocks.ts` · `src/tools/registry.ts` · `src/agent/request.ts` · `src/agent/toolcall.ts` · `src/agent/toolrunner.ts` · `src/agent/conversation.ts` · `src/agent/compaction.ts` · `src/store/db.ts` · `src/engine/host.ts` · `src/engine/protocol/events.ts` · `src/memory/episodes.ts` · `src/ui/markdown.ts` · `src/ui/transcript.ts` · `web/src/markdown.tsx` · `web/src/rows.ts` · `macos/QuailProtocol/Sources/QuailProtocol/EventShapes.swift` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames`

**Consumes**

```ts
// from A4b
ApprovalRequest.shown?: EffectShown; ToolResult.effect?: number   // src/agent/events.ts
export function shownEffect(m: StoredMessage): number | undefined;   // src/agent/request.ts
// from R2a
export function openMoment(store: RecallStore, id: number, no: Ask['no']): Opened | undefined;   // spec-recall 767
export async function find(store: RecallStore, ask: Ask, signal: AbortSignal): Promise<Found>;   // spec-recall 765
export interface Hit { moment: Moment; excerpt: string; more: number; }   // spec-recall 755
```

**Produces**

```ts
export interface MomentRef { id: number; at: number; where: string }   // spec-recall 856
export const MOMENTS_MAX = 60;   // spec-recall 857
export function readMoments(value: unknown): MomentRef[] | undefined;   // spec-recall 858
export function withoutRecalled<M extends { role: string; content: string }>(m: M): M;   // spec-recall 863
export function findMoments(text: string, known: readonly MomentRef[]): MomentPiece[];   // spec-recall 865
ToolResult.moments?: MomentRef[]   // beside `sources`, in the same four places
```

**What to do**

- `withoutRecalled` at each of its places in 7.5: what is saved, compacted, remembered, titled, exported and searched has the number of a moment and not its words.

**Tests**

- R3: after a chat that used recall, no word of a moment is in quail.db. A moment that is gone says so on its chip.

**Accepted** Nothing the owner can see before R3.

**The reviewer asks** One who looks only for a place where a moment's words are written a second time.

### Wave 30: Forgetting

Ends with: Forget says what goes, and afterwards it is nowhere. The daily sweep runs.

#### R4a. Forgetting, everywhere, and the daily sweep

Recall · wave 30 · **security-sensitive** · needs R2b, R3

**Read** spec-recall 6.4 (713-733), 12.1 (971-1028)

**Creates** `src/recall/forget.ts` · `src/recall/copies.ts` · `src/recall/sweep.ts` · `test/recall-forget.test.ts` · `test/recall-sweep.test.ts`

**Changes** `src/agent/session.ts` · `src/engine/hub.ts` · `electron/engine-core.ts` · `src/cli/keep.ts`

**Consumes**

```ts
// from R1a
export const LEAVE: string;   // SQL or text, whole at spec-recall 674
export const GONE: string;   // SQL or text, whole at spec-recall 676
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
// from R3
export function planOf(uid: string, messages: readonly StoredMessage[], compacted: CompactedCount | null, have: readonly string[]): { put: NewMoment[]; gone: string[] };   // spec-recall 930
// from R2b
export function withoutRecalled<M extends { role: string; content: string }>(m: M): M;   // spec-recall 863
export interface MomentRef { id: number; at: number; where: string }   // spec-recall 856
```

**Produces**

```ts
export type What =   // spec-recall 974
  | { last: number }                         // minutes, up to now
  | { from: number; to: number }
  | { moments: readonly number[] }           // one, or everything a search shows
  | { app: string } | { site: string }       // up to now; `never` is a ban, and a setting
  | 'everything';
export interface Going { moments: number; byKind: Partial<Record<MomentKind, number>>; earlier: number; from: number; to: number; }   // spec-recall 980
export function going(store: RecallStore, what: What, now: number): Going;   // spec-recall 987
export async function forget(store: RecallStore, what: What, now: number): Promise<Going>;   // spec-recall 988
export async function finishForgetting(store: RecallStore): Promise<number>;   // spec-recall 990
export function clearCopies(of: readonly { kind: 'mail' | 'message' | 'event'; external: string }[], now: number): { cleared: number; kept: number };   // spec-recall 1010
export async function sweep(store: RecallStore, o: { now: number; keepDays: number; maxGB: number; signal: AbortSignal }): Promise<Swept>;   // spec-recall 718
export function keepSwept(parts: { config: () => Config; after(ms: number, fn: () => void): () => void; now(): number }): () => void;   // spec-recall 720
Session.forgetMoments(ids: readonly number[]): void   // src/agent/session.ts; the hub calls it in every open conversation
```

**What to do**

- The sweep runs outside the keeper, also with the assistant off. What is past its time is never shown, also before it is deleted.

**Tests**

- test/recall-forget.test.ts: R3, R6: after "forget the last 15 minutes" the bytes are not in recall.db, quail.db, their WAL files or an open conversation; killed after each write and finished at the next start.

**Accepted** `Forget` says what goes before it goes, and afterwards it is nowhere.

**The reviewer asks** One who looks only for a copy that is still there.

### Wave 31: `/recall`

Ends with: Finding, forgetting and pausing in the terminal, without a model.

#### R4b. Its methods, `/recall` and `quail recall`

Recall · wave 31 · **security-sensitive** · needs R4a, A5

**Read** spec-recall 10 (943-952), 15.1 (1125-1160), 15.3 (1170-1200), 17 (1228-1260)

**Creates** `src/engine/recall.ts` · `src/engine/protocol/recall.ts` · `src/cli/recall.ts` · `src/interaction/slash/recall.ts` · `test/recall-engine.test.ts` · `test/recall-slash.test.ts` · `test/recall-day.test.ts`

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `src/interaction/commands.ts` · `src/interaction/slash/index.ts` · `web/src/slashmenu.ts` · `test/layering.test.ts` · `test/parity-inventory.test.ts` · `test/interaction-commands.test.ts` · `test/web-slashmenu.test.ts` · `src/cli/commands.ts` · `src/engine/data.ts` · `src/interaction/slash/host.ts` · `src/engine/host.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C1a
export const recallDir: () => string;   // <dataDir>/recall
// from C10a
export const NEEDS_STRONG: RegExp;   // src/engine/data.ts
// from R1a
export function pause(store: RecallStore, now: number, until?: number): void;   // spec-recall 697
export function resume(store: RecallStore, now: number): void;   // spec-recall 698
export function turnOn(store: RecallStore, o: { screen: boolean; now: number }): void;   // spec-recall 699
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
// from R2a
export async function find(store: RecallStore, ask: Ask, signal: AbortSignal): Promise<Found>;   // spec-recall 765
export function dayOf(store: RecallStore, span: { from: number; to: number }, no: Ask['no']): { stretches: Stretch[]; leftOut: LeftOut[] };   // spec-recall 768
export function openMoment(store: RecallStore, id: number, no: Ask['no']): Opened | undefined;   // spec-recall 767
// from R4a
export function going(store: RecallStore, what: What, now: number): Going;   // spec-recall 987
export async function forget(store: RecallStore, what: What, now: number): Promise<Going>;   // spec-recall 988
```

**Produces**

```ts
export interface RecallView {   // spec-recall 1129
  on: boolean;
  screen: { on: boolean; health: SourceHealth; may: May; recording: boolean };
  since?: number;
  moments: number;
  bytes: number;
  lastGoes?: number;
  leftOutToday: string;
  leaveOut: { apps: { id: string; name: string; own: boolean }[]; sites: string[]; problem?: string };
  browsers: { app: string; name: string; state: 'taught' | 'notTaught' | 'changed' | 'cantTell' }[];
}
recall.get, .turn, .day, .search, .moment, .going, .forget, .pause, .resume, .leaveOut, .teach   // the table of 15.1: 11 methods and no frame
export async function askRecall(session: Session, question: string): Promise<void>;   // src/interaction/slash/recall.ts: opens a chat, or asks in this one
/recall <question>; quail recall [status | on | off | pause 1h | resume | day | find "…" | forget 15m | leave out … | private …]
```

**What to do**

- The backstop for `quail recall` and `config set recall.*` is there since C1a: test it here. R7: what forgets asks a terminal on stdin.
- **Engine and page do nothing on quail.fly**: recall is of the Mac.

**Tests**

- test/recall-day.test.ts plays the made-up day through source, store, search, outline and forget, and compares with a saved outline. test/recall-slash.test.ts: hits in all four modes, a request to the model in chat alone.

**Accepted** `/recall boiler` shows the moments with their days at once, without waiting for a model. No macOS permission was needed for any of it.

**The reviewer asks** Can a tool, a page or a script turn it on, or make it forget?

### Wave 32: The screen, and a page for it

Ends with: With **Your screen** on, what the owner read is found again. The Recall page shows a day, searches, forgets and pauses.

#### R6. The recorder, in the engine

Recall · wave 32 · **security-sensitive** · needs R4b, R5b

**Read** spec-recall 4.1 (247-292), 4.5 (404-426), 15.1 (1125-1160), 16 (1207-1227), 20 (1305-1320)

**Creates** `src/sense/screen.ts` · `src/recall/source.ts` · `test/recall-source.test.ts` · `test/fakes/recall-looks.ts` · `test/fixtures/recall/forms.html` · `test/fixtures/recall/trees`

**Changes** `src/keeper/sources/index.ts` · `src/engine/recall.ts` · `src/cli/recall.ts` · `src/doctor/screen.ts` · `test/fakes/sense.mjs` · `test/recall-redact.test.ts`

**Consumes**

```ts
// from C2c
interface Source   // 01-core 1828-1838
// from C3a
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
// from C8
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>>;   // src/keeper/sources/index.ts, one line a feature
// from C12a
interface SenseClient   // 01-core 2362-2367
type StartSense   // 01-core 2369-2372
// from R1a
export function mayRecord(store: RecallStore, now: number): May;   // spec-recall 696
// from R1b
export const look = …;   // whole at spec-recall 270-280
export const stay = z.strictObject({ n: z.number().int().positive() });   // spec-recall 282
export const skip = …;   // whole at spec-recall 284-287
export interface Taken { put?: string; visits: { moment: number; since: number }[]; }   // spec-recall 503
export function take(seen: SeenLines, front: Front | undefined, look: Look, at: number): Taken;   // spec-recall 510
class SeenLines   // spec-recall 491-500
export function learn(app: string, version: string, open: readonly [Marks, Marks], secret: readonly [Marks, Marks]): BrowserRule | undefined;   // spec-recall 373
export const screenConfigure = …;   // whole at spec-recall 253-267
// from R4b
interface RecallView   // spec-recall 1129-1140
```

**Produces**

```ts
export interface ScreenSourceParts {   // spec-recall 407
  start: StartSense;                  // core 15.2; a test gives a fake
  store: () => RecallStore;
  now(): number;
  after(ms: number, fn: () => void): () => void;
  config: () => Config;
}
export function screenSource(p: ScreenSourceParts): Source;   // spec-recall 415
quail recall private <browser>   // teaches it a browser's private windows
```

**Tests**

- test/recall-source.test.ts: the helper dies, sleeps, sends a gap, an unknown field; a pause ends it within a second; what was left out is counted, never named.

**Accepted** With **Your screen** switched on, "which page about heat pumps did I read on Tuesday?" is answered with the page and the time. A private window, a password manager and a password field are nowhere.

**Gate** Owner: tries 3 to 6 of spec-recall 20, made-up passwords searched for in the bytes.

**The reviewer asks** As R1b, on real trees.

#### R7. The Recall page

Recall · wave 32 · not security-sensitive · needs R4b

**Read** spec-recall 1.1 (64-95), 1.2 (96-126), 1.3 (127-138), 1.4 (139-149), 15.2 (1161-1169)

**Creates** `web/src/views/Recall.tsx` · `web/src/recall.ts` · `test/web-recall.test.ts`

**Changes** `web/src/router.ts` · `web/src/icons.ts` · `web/src/sidebar.ts` · `web/src/main.tsx` · `web/src/views/Shell.tsx` · `web/src/app.css` · `test/web-sidebar.test.ts`

**Consumes**

```ts
// from R4a
export interface Going { moments: number; byKind: Partial<Record<MomentKind, number>>; earlier: number; from: number; to: number; }   // spec-recall 980
// from R4b
interface RecallView   // spec-recall 1129-1140
export async function askRecall(session: Session, question: string): Promise<void>;   // src/interaction/slash/recall.ts: opens a chat, or asks in this one
```

**What to do**

- The spec's file list says web/src/{recall,router,icons,sidebar}.ts and Shell.tsx; main.tsx and app.css come with any new page. Its recorder part is hidden until R6 is there.

**Tests**

- test/web-recall.test.ts: setup, a day, a search, a moment that is gone, forget with what goes; text from the screen is a text node.

**Accepted** The owner looks through a day, searches it, forgets a stretch of it, pauses it or turns it off, and presses **Ask in a chat**.

### Wave 33: Two clicks to pause it

Ends with: The menu bar shows that the screen is kept and pauses or forgets. Recall is whole.

#### R8c. Recall in the menu bar

Recall · wave 33 · not security-sensitive · needs R6, R7, C10b

**Read** spec-recall 15.4 (1201-1206)

**Creates** `test/desktop-recall.test.ts`

**Changes** `electron/presence.ts` · `electron/messages.ts` · `electron/main.ts`

**Consumes**

```ts
// from C10a
export const assistantFrame = …;   // whole at 01-core 2614-2622
// from C10b
MainToEngine: { type: 'assistant', do: 'pause' | 'resume' | 'takeBack' | 'react' | 'screen', id?, reaction? } | { type: 'presence', state, since, back? }
// from R4b
interface RecallView   // spec-recall 1129-1140
```

**Produces**

```ts
MainToEngine 'assistant' with do: 'screen'   // the shape is there since C10b
```

**Tests**

- the items and the tooltip in each state; **Forget the last 15 minutes** asks first.

**Accepted** A glyph shows that the screen is being kept. Two clicks pause it for an hour or forget the last 15 minutes.

## Watch me once

### Wave 34: Is it worth building?

Ends with: The owner shows two tasks on two sites and reads back what quail thought they did. The answers to tries 1 to 4 are written into spec-watch 12, or the part ends here.

#### T0. The throwaway recorder

Watch me once · wave 34 · **security-sensitive** · needs nothing

**Read** spec-watch 0.1 (35-63), 12 (905-916), 14 (936-958)

**Produces**

```ts
Quail Try.app   // never merged: built in the scratchpad from watch-2/swift/{elements,demo}.swift, signed with `Quail Local Signing`
```

**What to do**

- The lead builds it; the owner starts it, gives it Accessibility and Input Monitoring, and takes them away afterwards. It writes `events.jsonl` into a folder the owner names; the prototype's `compile` and `programLines` print what it made of it.
- **The lead writes the answers to tries 1 to 4 into spec-watch 12 before any other item of this track starts.** If 1 fails, or 2 or 4 fail for both sites, the track stops here.

**Tests**

- none in the repository.

**Accepted** The owner has shown it two tasks on two sites they really use, and has read back what it thought they did.

**Gate** Owner, half an hour, and the names of two sites or apps they would show quail first.

### Wave 35: Hands, and what is dangerous

Ends with: The `screen` tool works as before with better hands. The rules for which step sends are on main.

#### T1a. The program, and finding a thing again

Watch me once · wave 35 · **security-sensitive** · needs T0, C2c

**Read** spec-watch 2 (146-172), 3 (173-320), 5.2 (443-467), 5.3 (468-478), 6.3 (618-634)

**Creates** `src/teach/scene.ts` · `src/teach/values.ts` · `src/teach/program.ts` · `src/teach/risk.ts` · `src/teach/match.ts` · `test/teach-risk.test.ts` · `test/teach-match.test.ts` · `test/teach-sign.test.ts` · `test/fakes/screen-world.ts`

**Consumes**

```ts
// from C2c
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };   // 01-core 693
export function canonical(v: Json): string;   // 01-core 696
```

**Produces**

```ts
export const textSchema = z.array(part).max(20);   // spec-watch 187
export const targetSchema = …;   // whole at spec-watch 190-206
export type Target = z.infer<typeof targetSchema>;   // spec-watch 207
export const checkSchema = …;   // whole at spec-watch 210-217
export type Check = z.infer<typeof checkSchema>;   // spec-watch 218
export const RISKS = ['none', 'unclear', 'commit', 'pay', 'delete', 'secret'] as const;   // spec-watch 221
export type Risk = (typeof RISKS)[number];   // spec-watch 222
export const PROOFS = ['path', 'form', 'text'] as const;   // spec-watch 225
export const stepSchema = …;   // whole at spec-watch 243-260
export type Step = z.infer<typeof stepSchema>;   // spec-watch 261
export const inputSchema = …;   // whole at spec-watch 263-272
export type Input = z.infer<typeof inputSchema>;   // spec-watch 273
export const loopSchema = z.strictObject({ id: z.string().regex(/^l\d{1,2}$/), first: stepId, last: stepId, over: z.string(), });   // spec-watch 275
export type Loop = z.infer<typeof loopSchema>;   // spec-watch 282
export const programSchema = …;   // whole at spec-watch 284-294
```

**What to do**

- Port from watch-2/ and format it. What isn't known to be harmless counts as sending.

**Tests**

- port of watch.test.mjs, and `mutants.mjs`: a test fails for each of the 35 conditions. 1,500 elements in under 100 ms.

**Accepted** Nothing the owner can see.

**The reviewer asks** Which button that sends is called harmless?

#### T2. Hands

Watch me once · wave 35 · **security-sensitive** · needs C12a, T0

**Read** spec-watch 6.1 (503-534), 13 (917-935)

**Creates** `src/screen/elements.swift` · `src/screen/hands.swift` · `src/screen/state.swift`

**Changes** `src/screen/helper.swift` · `src/screen/index.ts` · `src/screen/errors.ts` · `scripts/build.mjs` · `scripts/desktop-package.mjs` · `scripts/sense-build.mjs` · `test/sense-build.test.ts` · `test/screen.test.ts` · `test/desktop-package.test.ts`

**Consumes**

```ts
// from C12a
interface SenseClient   // 01-core 2362-2367
```

**Produces**

```ts
helper commands `scene`, `set`, `menu`, `open`, `expose`, `state`   // the table of 6.1 (505-530)
```

**What to do**

- `elements.swift` only reads and is compiled into both helpers. `hands.swift` and `state.swift` go into the screen helper alone.

**Tests**

- the joined Swift compiles (Mac only); each command's arguments; which error codes are `NotActed`; test/sense-build.test.ts covers elements.swift.

**Accepted** The `screen` tool works as before.

**Gate** Owner: try 5, `set` in the forms of their two sites.

**The reviewer asks** Is anything that acts now in `quail-sense`?

### Wave 36: From a recording to a program, and back

Ends with: A recording made by the fake gives the same program each time, and the program runs in a fake window with every way it can stop.

#### T1b. From a recording to a program

Watch me once · wave 36 · **security-sensitive** · needs T1a

**Read** spec-watch 5.1 (418-442), 5.3 (468-478), 5.4 (479-500)

**Creates** `src/teach/compile.ts` · `src/teach/edit.ts` · `test/teach-compile.test.ts` · `test/teach-edit.test.ts` · `test/fixtures/sense/demo.ndjson`

**Consumes**

```ts
// from T1a
export const programSchema = …;   // whole at spec-watch 284-294
export type Step = z.infer<typeof stepSchema>;   // spec-watch 261
export type Input = z.infer<typeof inputSchema>;   // spec-watch 273
export type Loop = z.infer<typeof loopSchema>;   // spec-watch 282
export type Risk = (typeof RISKS)[number];   // spec-watch 222
```

**Produces**

```ts
export type Edit =   // spec-watch 482
  | { do: 'about'; text: string }                                  // at most 100 characters, no web address
  | { do: 'label'; input: string; label: string }
  | { do: 'usual'; input: string; is?: string; day?: DayRule }     // neither: nothing is usual
  | { do: 'date'; input: string; form: string }
  | { do: 'join'; input: string; with: string }                    // two fields that always hold the same
  | { do: 'cut'; step: string }
  | { do: 'mark'; step: string }                                   // it sends; asks for its sign when it has none
  | { do: 'unmark'; step: string }                                 // it only shows something
  | { do: 'mine'; step: string }                                   // it costs money or deletes: the program ends there
  | { do: 'sign'; step: string; text?: string }                    // absent: nothing shows it
  | { do: 'optional'; step: string; on: boolean };                 // only a press with risk none
export function applyEdit(d: Drafted, e: Edit): Drafted | { problem: string };   // spec-watch 494
export function compile(demo: Demo, name: string): Compiled;   // src/teach/compile.ts, spec-watch 5.1
```

**What to do**

- Try 4's answer decides what a menu or a sheet gives.

**Tests**

- the same recording gives the same bytes; no recorded value in a step; Preview then Submit isn't folded.

**Accepted** Nothing the owner can see.

#### T3a. Doing it again, and the words for a stop

Watch me once · wave 36 · **security-sensitive** · needs T1a

**Read** spec-watch 6.2 (535-617), 9 (848-873)

**Creates** `src/teach/replay.ts` · `src/teach/words.ts` · `test/teach-replay.test.ts` · `test/teach-finish.test.ts`

**Consumes**

```ts
// from T1a
export type Step = z.infer<typeof stepSchema>;   // spec-watch 261
export const programSchema = …;   // whole at spec-watch 284-294
```

**Produces**

```ts
export class NotActed extends Error {}   // spec-watch 539
export interface Hands {   // spec-watch 541
  open(app: string, url: string | undefined): Promise<void>;
  front(app: string): Promise<void>;
  look(app: string): Promise<Scene | undefined>;
  press(scene: Scene, n: number, count: 1 | 2): Promise<void>;
  set(scene: Scene, n: number, text: string): Promise<string>;
  menu(app: string, path: readonly string[]): Promise<void>;
  key(app: string, combo: string): Promise<void>;
}
export interface Move { readonly step: Step; readonly row?: number; readonly cells?: { readonly [column: string]: string } }   // spec-watch 555
export function movesOf(p: Program, tables: Tables): Move[];   // spec-watch 556
export const firstSending: (moves: readonly Move[]) => number;   // spec-watch 558
export interface Filled { readonly at: number; readonly text: string; readonly shows: string }   // spec-watch 561
export interface Left {   // spec-watch 563
  readonly at: number;
  readonly sent: number;
  readonly began: boolean;
  readonly read: { readonly [name: string]: string };
  readonly form: readonly Filled[];
  readonly skipped: readonly number[];
}
export type Ran = Left & ({ ok: true; ends?: string; saw?: string } | { ok: false; stop: Stop });   // spec-watch 574
export interface ReplayOptions {   // spec-watch 576
  readonly program: Program;
  readonly inputs: { readonly [name: string]: string };
  readonly tables: Tables;
  readonly left?: Pick<Left, 'at' | 'read' | 'form'>;
  readonly until?: number;
  readonly day: string;
  readonly hands: Hands;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly halted: () => 'touched' | 'paused' | 'stopped' | 'time' | undefined;
  readonly yours: (say: string, ready: () => Promise<boolean>) => Promise<boolean>;
  readonly note: (at: number, what: 'begin' | 'refused' | 'sent' | 'done', left: Left) => void;
}
export async function replay(o: ReplayOptions): Promise<Ran>;   // src/teach/replay.ts
```

**Tests**

- every row of 9 that has to do with the screen, and every condition of mutants.mjs.

**Accepted** Nothing the owner can see.

**The reviewer asks** Is there a stop after which it says `Nothing was sent.` and something was?

### Wave 37: A run is an effect

Ends with: In tests a taught task is a card, runs once, and is settled after a kill at any step. It still can't move the real mouse.

#### T3b. A run is an effect

Watch me once · wave 37 · **security-sensitive** · needs T1b, T2, T3a, A3, A9c

**Read** spec-watch 4.3 (404-415), 6.4 (635-660), 6.5 (661-710), 7.1 (713-776), 13 (917-935)

**Creates** `src/store/teach.ts` · `src/teach/draft.ts` · `src/teach/screenuse.ts` · `src/teach/mac.ts` · `src/tools/assistant/run-skill.ts` · `src/autonomy/perform/skill.ts` · `test/teach-draft.test.ts` · `test/teach-crash.test.ts` · `test/teach-kernel.test.ts`

**Changes** `src/store/db.ts` · `src/tools/assistant/effecttools.ts` · `src/autonomy/perform/index.ts` · `src/autonomy/desk.ts` · `src/autonomy/run.ts` · `src/autonomy/effect.ts` · `src/keeper/keeper.ts` · `test/desk.test.ts` · `test/keeper.test.ts` · `test/effect-kinds.test.ts`

**Consumes**

```ts
// from C2c
interface Performer   // 01-core 922-945
interface EffectDraft   // 01-core 846-858
// from C3a
export function takeLock(path: string, waitMs: number): Lock | undefined;   // 01-core 1976
// from C4
export function performerOf(kind: Kind): Performer;   // src/autonomy/perform/index.ts; a kind that has none yet has `notYet`
export async function runEffect(id: number, o: { now: () => number; signal: AbortSignal }): Promise<EffectRow>;   // 01-core 1001
// from C5
export function effectTool(name: string): ToolDef | undefined;   // spec-autonomy 661
type ProposeCall   // 01-core 1119-1124
// from C8
export function createKeeper(config: Config, parts: KeeperParts): Keeper; export function macParts(): KeeperParts;   // src/keeper/keeper.ts
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
interface Desk   // 01-core 1222-1261
// from T3a
export async function replay(o: ReplayOptions): Promise<Ran>;   // src/teach/replay.ts
interface Hands   // spec-watch 541-552
export class NotActed extends Error {}   // spec-watch 539
```

**Produces**

```ts
export function takeScreen(what: 'watching' | 'using'): { signal: AbortSignal; release(): void } | undefined;   // spec-watch 408
export function stopScreen(): void;   // spec-watch 410
export const RunSkill = …;   // whole at spec-watch 672-680
export function skillDraft(a: z.infer<typeof RunSkill>): EffectDraft | { problem: string };   // spec-watch 682
export const TAUGHT_SCHEMA: string;   // src/store/teach.ts, spec-watch 713-775
Desk.answer(id, digest, o: { answer; edit?; fromNowOn?; wait?: true }, on)   // X1: returns after the claim for a row that uses the screen
```

**What to do**

- X2 and `Performer.settled` are in C8 and C2c already; here `settle` calls it (X3), and `answer` gets X1.
- Without the guard of T4 the performer refuses to start: nothing can move the mouse yet.

**Tests**

- test/teach-crash.test.ts: SIGKILL before the note, after it, after the press, after the sign, in a single send and at row 5 of 12.

**Accepted** Nothing the owner can see.

**The reviewer asks** One who looks only at whether anything can now run that could not before.

**Found while building the items before it**

- Let `stale()` say that the skill is gone, so that the row becomes a card. When `takes()` throws for it instead,
  `runEffect` throws too and the row stays `held`.
- A tool with `desktopInput` always asks once the session has read private data (`src/agent/approval.ts`), also when the
  call is only proposed. So such a run waits as a card then, whatever standing yes there is.
- `skill.run` and `skill.finish` count in the epoch file, though they name nobody: their tier isn't `undo`.

### Wave 38: The recorder

Ends with: Quail can watch one task when the owner starts it, and nothing outside it.

#### T4. The recorder

Watch me once · wave 38 · **security-sensitive** · needs T1b, T3b, C12a

**Read** spec-watch 4.1 (323-361), 4.2 (362-403), 13 (917-935)

**Creates** `src/sense/demo.ts` · `src/sense/swift/Demo.swift` · `src/teach/record.ts` · `test/teach-record.test.ts`

**Changes** `src/tools/screen.ts` · `src/privatepaths.ts` · `src/keeper/keeper.ts` · `scripts/sense-build.mjs` · `test/sense-build.test.ts` · `test/fakes/sense.mjs` · `test/personal-paths.test.ts`

**Consumes**

```ts
// from C1a
export const demosDir: () => string;   // <dataDir>/demos (spec-watch 4.1)
// from C3a
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
// from C8
export const DAILY: ((now: number) => void)[];   // src/keeper/keeper.ts, step 10 of a pass
// from C12a
interface SenseClient   // 01-core 2362-2367
type StartSense   // 01-core 2369-2372
// from T1b
export function compile(demo: Demo, name: string): Compiled;   // src/teach/compile.ts, spec-watch 5.1
// from T3b
export function takeScreen(what: 'watching' | 'using'): { signal: AbortSignal; release(): void } | undefined;   // spec-watch 408
```

**Produces**

```ts
export interface DemoRecorder { readonly id: string; finish(keep: boolean): Promise<{ skill?: string; text: string }>; }   // spec-watch 326
export async function startDemo(config: Config, o: { goal: string; name?: string; onSteps(n: number): void }): Promise<DemoRecorder | { problem: string }>;   // spec-watch 331
export type Configure = | { mode: 'watch'; skip: string[]; most: 600 } | { mode: 'guard' };   // spec-watch 366
export const COMMAND_APPS: { names: string[]; bundles: string[]; terminal: boolean }[];   // src/tools/screen.ts
export function trimDemos(now: number): void;   // src/teach/record.ts, in the keeper's daily list
```

**What to do**

- `demosDir()` is there since C1a. `demo` asks for neither the microphone nor Screen Recording (X7).

**Tests**

- test/teach-record.test.ts: nothing is written before `configure`; what `NEVER` holds is in no file; a killed recorder leaves a draft; files are gone after 7 days.

**Accepted** Nothing the owner can see before T5.

**Gate** Owner: try 7, whether the guard sees their hand and never quail's own events.

**The reviewer asks** What of a recording could be a password, and where would it lie?

### Wave 39: Show it once

Ends with: The owner shows a task, tries it, keeps it, and asks for it by name a week later. **Stop here** until one skill has ten runs.

#### T5. Show it once, keep it, ask for it by name

Watch me once · wave 39 · **security-sensitive** · needs T3b, T4, II, A4a

**Read** spec-watch 1.1 (66-81), 1.2 (82-109), 1.3 (110-134), 1.4 (135-140), 7.2 (777-801), 8.1 (804-826), 8.2 (827-841), 8.3 (842-847), 10 (874-881)

**Creates** `src/teach/shelf.ts` · `src/teach/ask.ts` · `src/cli/teach.ts` · `src/interaction/slash/taught.ts` · `test/teach-shelf.test.ts` · `test/teach-slash.test.ts`

**Changes** `src/cli/commands.ts` · `test/parity/inventory.ts` · `src/interaction/slash/index.ts` · `src/interaction/slash/assistant.ts` · `src/cli/assistant.ts` · `src/tools/assistant/assistant.ts` · `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `test/layering.test.ts` · `test/slash-assistant.test.ts` · `test/config-template.test.ts` · `test/configfields.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md` · `test/fixtures/tool-treatment.json` · `test/fixtures/tool-schemas.json`

**Consumes**

```ts
// from A1
export const STARTERS: readonly Starter[];   // spec-autonomy 1231
// from C5
type ProposeCall   // 01-core 1119-1124
export const proposeCall: ProposeCall;   // src/autonomy/actions.ts: for a proposal that code makes, with no model
// from A3
export function createDesk(config: Config, changed?: () => void): Desk;
export const mayGrant = (on: Surface): boolean => …;   // 01-core 1214
export type Surface = 'desktop' | 'terminal' | 'passkey' | 'web' | 'phone';   // 01-core 1212
// from II
export async function askJson<S extends z.ZodType>(config: Config, o: { what: 'write' | 'plan' | 'judge' | 'read'; run: string; role: 'assistant' | 'reader'; lines: readonly string[]; pieces: readonly Piece[]; schema: S; maxTokens: number; signal: AbortSignal; }): Promise<{ got: z.infer<S>; label: Label; usd: number } | { problem: 'left-out' | 'bad-answer' | 'no-model'; text: string }>;   // spec-missions 1401
// from T1b
export function applyEdit(d: Drafted, e: Edit): Drafted | { problem: string };   // spec-watch 494
// from T3b
export function skillDraft(a: z.infer<typeof RunSkill>): EffectDraft | { problem: string };   // spec-watch 682
// from T4
export async function startDemo(config: Config, o: { goal: string; name?: string; onSteps(n: number): void }): Promise<DemoRecorder | { problem: string }>;   // spec-watch 331
```

**Produces**

```ts
export interface Shelf {   // spec-watch 780
  edit(skill: string, version: number, hash: string, edits: readonly Edit[]): Told;
  keep(skill: string, version: number, hash: string, on: Surface): Told;
  drop(skill: string, version: number): Told;
  off(skill: string): Told;
  forget(skill: string): Told;
}
export function createShelf(config: Config, desk: Pick<Desk, 'view' | 'end'>): Shelf;   // spec-watch 789
export async function readInputs(config: Config, p: Program, words: string, day: string, signal: AbortSignal): Promise<{ inputs: { [name: string]: string }; missing: string[] } | { problem: string }>;   // spec-watch 814
quail assistant teach "…" [--name …]; quail assistant taught [<skill> [try | run … | edit | keep | drop | off | go-on | why | forget] | stop]; /<skill> …
Config.assistant.demonstrations: boolean
```

**What to do**

- `createShelf` takes `Pick<Desk, 'view' | 'end'>` and is called by src/cli/teach.ts alone. The chat tool's `status` names the kept skills (X8).

**Tests**

- test/teach-slash.test.ts: a value the owner didn't say is dropped; no recorded example in the request; not on another machine.

**Accepted** The owner does their timesheet once while quail watches, answers three questions, tries it, keeps it. A week later `/send-my-timesheet 38 hours for Acme` shows a card; after **Yes** they watch quail fill it in and press Submit, and moving the mouse stops it.

**Gate** Owner: try 6, a page with nothing at stake, ten times on different days. **After this item, stop**: nothing of spec-watch 15 before one skill has ten runs.

**The reviewer asks** Can a tool, a chat or a page keep a skill, or start one without a card?

## Live voice

### Wave 40: A way for sound

Ends with: Audio goes both ways between page and engine, and is dropped while no talk is open. Everything else is as before.

#### L1. The way for audio

Live voice · wave 40 · **security-sensitive** · needs IK1

**Read** spec-live 0.2 (44-64), 3 (212-319), 8.1 (763-778), 8.2 (779-805), 10 (881-955)

**Creates** `src/live/frames.ts` · `src/live/types.ts` · `src/interaction/live.ts` · `test/live-frames.test.ts` · `test/desktop-talk.test.ts`

**Changes** `src/engine/protocol/intents.ts` · `src/engine/protocol/results.ts` · `src/engine/protocol/version.ts` · `web/src/late.ts` · `test/parity/inventory.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` · `docs/desktop/helper.md` · `src/engine/channel.ts` · `src/engine/hub.ts` · `src/engine/protocol/frames.ts` · `src/web/wschannel.ts` · `electron/engine-core.ts` · `web/src/connection.ts` · `web/src/portsocket.ts` · `macos/QuailProtocol/Sources/QuailProtocol/Frames.swift` · `docs/web/browser-contract.md` · `test/desktop-channel.test.ts` · `test/web-server.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C10a
export const assistantFrame = …;   // whole at 01-core 2614-2622
serveSocket(…, fresh: () => boolean)   // src/web/wschannel.ts
ERROR_CODES gains 'needsPasskey'; CAPABILITIES gains 'assistant'
```

**Produces**

```ts
export interface Line { who: 'owner' | 'quail'; text: string; }   // spec-live 216
export interface LiveStart {   // spec-live 221
  instructions: string;
  before: readonly Line[];
  now: string;
  voice: string;
  eagerness: 'low' | 'medium' | 'high';
  clock(): number;
}
export type Telling =   // spec-live 235
  | { as: 'answer'; asked?: string; text: string; more?: true }
  | { as: 'progress'; asked?: string; text: string }
  | { as: 'know'; asked?: string; text: string }
  | { as: 'exactly'; text: string };
export type LiveEvent =   // spec-live 246
  | { type: 'speech'; pcm: Uint8Array }
  | { type: 'said'; text: string; from: number; to: number }
  | { type: 'heard'; text: string; from: number; to: number; whole?: true }
  | { type: 'asked'; id: string }
  | { type: 'drop' }
  | { type: 'cost'; usd: number }
  | { type: 'full'; share: number }
  | { type: 'ended'; end: LiveEnd };
export interface LiveEnd { again: 'now' | 'soon' | 'never'; waitMs?: number; said: string; log: string; }   // spec-live 265
export class LiveFailure extends Error { readonly end: LiveEnd; constructor(end: LiveEnd) { super(end.said || end.log); this.end = end; } }   // spec-live 275
export interface LiveTransport {   // spec-live 284
  readonly name: 'openrouter' | 'local';
  readonly hosted: boolean;
  readonly takes: 'whole' | 'parts';
  open(start: LiveStart, on: (e: LiveEvent) => void, signal: AbortSignal): Promise<void>;
  hear(pcm: Uint8Array): void;
  tell(t: Telling): void;
  hush(heardMs: number, by: 'voice' | 'key'): void;
  goOn(): void;
  close(): Promise<void>;
}
export const talkFrame = …;   // whole at spec-live 913-921
export interface TalkView {   // spec-live 926
  rev: number;
  can: boolean;
  why?: string;
  here?: string;
  on?: {
    talkId: string;
    sessionId: string;
    transport: 'openrouter' | 'local';
    device: { id: string; name: string };
    doing: 'connecting' | 'listening' | 'speaking' | 'working' | 'waiting' | 'reading' | 'again' | 'lost';
    step?: string;
    muted: boolean;
    since: number;
    usd?: number;
  };
  ended?: { at: number; said: string };
  today: { usd: number; most: number };
}
export interface TalkLine { n: number; who: 'owner' | 'quail'; text: string; cut?: true; gone?: true }   // spec-live 949
export interface AudioFrame { kind: AudioKind; tag: number; epoch: number; at: number; pcm: Uint8Array }; export function packAudio(f: AudioFrame): Uint8Array<ArrayBuffer>; export function readAudio(bytes: Uint8Array): AudioFrame | undefined; export const isOlder = (epoch: number, than: number): boolean   // src/live/frames.ts, whole in design/live-check/frames.ts
FramePort.onMessage(m: string | Uint8Array); FramePort.buffered?(): number; HubConnection.hear?(bytes: Uint8Array): void
talk.get, talk.start, talk.mute, talk.hush, talk.stop, talk.read; the frame `talk`
```

**What to do**

- The methods answer `Live voice is off.` until L5b. Six methods, no `talk.voice` (0.2).

**Tests**

- test/live-frames.test.ts: port: 200,000 random messages, none of them a frame. Binary without a talk is refused and counted, as now.

**Accepted** Nothing the owner can see.

**The reviewer asks** What can a page send in these bytes that the engine then trusts?

### Wave 41: The parts of a talk

Ends with: Microphone, hosted voice, loop and heard turn, each with its tests, none of it connected.

#### L2. Microphone, speaker, and talking over quail

Live voice · wave 41 · not security-sensitive · needs L1

**Read** spec-live 2.1 (183-211), 9.1 (808-827), 9.3 (839-869)

**Creates** `src/live/overlap.ts` · `src/live/resample.ts` · `src/live/detect.ts` · `web/src/live/mic.ts` · `web/src/live/duplex.ts` · `web/src/live/worklet.ts` · `web/src/live/device.ts` · `test/live-overlap.test.ts` · `test/web-live.test.ts`

**Changes** `scripts/web-build.mjs` · `web/src/voice/resample.ts` · `web/src/voice/endpoint.ts` · `web/src/voice/capture.ts` · `test/web-build.test.ts` · `test/layering.test.ts`

**Consumes**

```ts
// from L1
export interface AudioFrame { kind: AudioKind; tag: number; epoch: number; at: number; pcm: Uint8Array }; export function packAudio(f: AudioFrame): Uint8Array<ArrayBuffer>; export function readAudio(bytes: Uint8Array): AudioFrame | undefined; export const isOlder = (epoch: number, than: number): boolean   // src/live/frames.ts, whole in design/live-check/frames.ts
```

**Produces**

```ts
class OverlapDetector; class Duplex; the worklet entry `live-worklet` in scripts/web-build.mjs
```

**What to do**

- `resample` and the detector move to src/live, where engine and page share them; web/src/voice/{resample,endpoint}.ts give them on, so dictation doesn't change.

**Tests**

- test/live-overlap.test.ts: port: the rooms of 9.3.

**Accepted** Dictation and today's Talk work as before.

#### L3. The hosted voice

Live voice · wave 41 · **security-sensitive** · needs L1

**Read** spec-live 4 (320-375), 11.3 (1010-1020), 17 (1149-1174)

**Creates** `src/live/gptlive.ts` · `src/live/feed.ts` · `src/live/endings.ts` · `src/live/openrouter.ts` · `src/live/meter.ts` · `test/live-openrouter.test.ts` · `test/fakes/realtime.ts`

**Consumes**

```ts
// from L1
interface LiveTransport   // spec-live 284-310
type LiveEvent   // spec-live 246-262
export class LiveFailure extends Error { readonly end: LiveEnd; constructor(end: LiveEnd) { super(end.said || end.log); this.end = end; } }   // spec-live 275
interface LiveStart   // spec-live 221-232
```

**Produces**

```ts
export function openRouterVoice(o: { model: string; dial: Dial; after: After; log: Log }): LiveTransport;   // src/live/openrouter.ts, spec-live 4
```

**What to do**

- Port from design/live-check/{gptlive,feed,endings,openrouter,meter}.ts. `ws` isn't imported here: `Dial` is handed in.

**Tests**

- test/live-openrouter.test.ts against a `ws` server on 127.0.0.1: the order of the opening, each row of 4, every ending of 17, the key in no log line and no message.

**Accepted** Nothing the owner can see.

**The reviewer asks** Does the key, or a word of the owner's, reach a log?

#### L4. The loop of a talk

Live voice · wave 41 · **security-sensitive** · needs L1

**Read** spec-live 0 (8-64), 5.1 (382-395), 5.2 (396-415), 5.3 (416-442), 5.4 (443-454), 5.5 (455-469)

**Creates** `src/live/talk.ts` · `src/live/transcript.ts` · `src/live/words.ts` · `src/live/playback.ts` · `test/live-talk.test.ts` · `test/live-words.test.ts` · `test/fakes/live-transport.ts`

**Consumes**

```ts
// from L1
interface LiveTransport   // spec-live 284-310
type LiveEvent   // spec-live 246-262
type Telling   // spec-live 235-243
export interface Line { who: 'owner' | 'quail'; text: string; }   // spec-live 216
export interface LiveEnd { again: 'now' | 'soon' | 'never'; waitMs?: number; said: string; log: string; }   // spec-live 265
```

**Produces**

```ts
export class Talk { constructor(parts: TalkParts); begin(); hear(pcm, epoch, playedMs); hush(by, words?); worked(e: WorkEvent); away(on); renew(); goesOnIn(next); end(said?, lost?) }   // src/live/talk.ts
```

**What to do**

- Port from design/live-check/ with its 59 tests. No import that does anything: time, transport, work and output are in `TalkParts`.

**Tests**

- test/live-talk.test.ts: R1 and R3 with 300 random talks; an answer before, during and after a lost line.

**Accepted** Nothing the owner can see.

**The reviewer asks** One who looks only for a way around R1 to R4.

#### L5a. A turn that was heard, not typed

Live voice · wave 41 · **security-sensitive** · needs C5, L1

**Read** spec-live 0.2 (44-64), 6.1 (512-566), 6.2 (567-591), 6.5 (656-695)

**Creates** `src/agent/heard.ts` · `test/agent-heard.test.ts`

**Changes** `src/agent/session.ts` · `src/agent/spoken.ts` · `src/agent/toolrunner.ts` · `src/agent/request.ts` · `src/modes/index.ts` · `src/memory/index.ts` · `src/engine/host.ts` · `src/engine/input.ts` · `src/engine/hub.ts` · `src/engine/protocol/intents.ts` · `src/engine/protocol/version.ts` · `test/desktop-protocol.test.ts` · `test/fixtures/desktop/v1/frames` · `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift`

**Consumes**

```ts
// from C3b
class LabelGuard   // 01-core 337-344
// from C5
export const GOES_OUT = "it goes to other people and can't be called back"; export const NOT_ALLOWED_IN_BACKGROUND = 'not in the background';
// from L1
talk.get, talk.start, talk.mute, talk.hush, talk.stop, talk.read; the frame `talk`
```

**Produces**

```ts
export const HEARD = "you asked for this by voice, and quail can't tell whose voice it was";   // spec-live 665
export function heardAsks(tool: ToolDef, args: Record<string, unknown>, risk: Risk): boolean;   // spec-live 668
export const TALK_CONTEXT = …;   // whole at spec-live 576-581
export const TALK_ON_THE_WEB = …;   // whole at spec-live 583-584
Session.heard: boolean; StoredMessage.heard?: true; turn.submit gains `talk?: string`; HubClientOptions gains `warm?: boolean` and `draws?: boolean`
```

**What to do**

- One line in `ToolRunner.run`, at the place C5 marked after `GOES_OUT`: `if (this.host.heard && !need.ask && heardAsks(tool, args, risk)) need = { ask: true, reason: HEARD }`.

**Tests**

- test/agent-heard.test.ts: R4, with auto mode, an allow rule, "don't ask again" and `autoApproveNetwork` all on; in a subagent, after `/retry`, out of the saved queue. A typed turn afterwards is as today.

**Accepted** Nothing the owner can see: no surface sends `talk` yet.

**The reviewer asks** One who looks only for a way around R1 to R4.

**Found while building the items before it**

- The place is marked with `// what this session's own words may do` in `ToolRunner.run`, right after `askForEffect`.
- `src/modes/index.ts` gives `createActions` the origin `chat` for every session. A turn that was heard needs `live`
  there.

### Wave 42: A talk with a test page

Ends with: The service holds a talk with the fake transport from beginning to end, and with the owner's yes once with the real one.

#### L5b. The talk service

Live voice · wave 42 · **security-sensitive** · needs L3, L4, L5a, C6b, C7a, C8

**Read** spec-live 5.6 (470-509), 6.1 (512-566), 6.2 (567-591), 6.3 (592-614), 6.4 (615-655), 11 (956-1020), 11.1 (966-989), 11.2 (990-1009), 11.3 (1010-1020), 13 (1054-1114), 14 (1115-1132) · 01-core 10.4 (1646-1708)

**Creates** `src/engine/talk.ts` · `src/engine/talkwork.ts` · `src/live/brief.ts` · `src/live/steps.ts` · `src/live/limits.ts` · `src/store/live.ts` · `test/engine-talk.test.ts` · `test/engine-talkwork.test.ts` · `test/engine-talk-yes.test.ts` · `test/live-sql.test.ts` · `test/live-limits.test.ts` · `test/fakes/talk-page.ts`

**Changes** `src/engine/hub.ts` · `src/store/db.ts` · `src/config/index.ts` · `src/config/fields.ts` · `src/config/ranges.ts` · `src/engine/data.ts` · `electron/engine-core.ts` · `src/cli/web.ts` · `test/sharing.test.ts` · `test/config-template.test.ts` · `test/configfields.test.ts` · `test/configcheck.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from C2c
export function keptBack(here: boolean, c: Carried): DataKind[];   // 01-core 1671
export interface Carried { holds: readonly DataKind[]; background: boolean; shared: readonly DataKind[]; }   // 01-core 1652
// from C3a
export function readState(): AssistantState;   // 01-core 1750
export function onState(fn: (s: AssistantState) => void): () => void;   // 01-core 1752
export function noteRecording(what: 'screen' | 'demonstration' | 'call' | 'live', on: boolean): void; export function recordingNow(): ('screen' | 'demonstration' | 'call' | 'live')[];   // src/autonomy/state.ts: a row, void after 90 s
// from C6a
export function sharedKinds(c: Config): DataKind[];   // the [share] switches that are on, and always 'memory'
// from L1
export const talkFrame = …;   // whole at spec-live 913-921
interface TalkView   // spec-live 926-948
// from L3
export function openRouterVoice(o: { model: string; dial: Dial; after: After; log: Log }): LiveTransport;   // src/live/openrouter.ts, spec-live 4
// from L4
export class Talk { constructor(parts: TalkParts); begin(); hear(pcm, epoch, playedMs); hush(by, words?); worked(e: WorkEvent); away(on); renew(); goesOnIn(next); end(said?, lost?) }   // src/live/talk.ts
// from L5a
export function heardAsks(tool: ToolDef, args: Record<string, unknown>, risk: Risk): boolean;   // spec-live 668
export const TALK_CONTEXT = …;   // whole at spec-live 576-581
```

**Produces**

```ts
export const VOICE_INSTRUCTIONS = …;   // whole at spec-live 473-505
export type WorkRequest =   // spec-live 532
  | { method: 'session.attach'; params: { sessionId: string; afterSeq: number } }
  | { method: 'session.snapshot'; params: { sessionId: string } }
  | { method: 'session.open'; params: { cwd: string; mode: Mode } }                     // "start a new conversation"
  | { method: 'turn.submit'; params: { sessionId: string; text: string; queue: true; spoken: true; talk: string } }
  | { method: 'queue.send' | 'queue.recall'; params: { sessionId: string; index: number; text: string; id: string } }
  | { method: 'turn.interrupt'; params: { sessionId: string; turnId: string } }
  | { method: 'decision.answer'; params: { sessionId: string; decisionId: string; answer: { feedback: string } } };
export class TalkService { serve(client, frame); hear(clientId, bytes); dropClient(id); woke(); end(said); closeAll() }   // src/engine/talk.ts
export function hubWork(hub: SessionHub, o: { sessionId: string; on(e: WorkEvent): void }): TalkWork & { close(): void };   // src/engine/talkwork.ts
export function mayStart(s: StartState): { with: 'openrouter' | 'local'; why?: string } | { no: string }; export function tick(s: TalkState): 'goOn' | { end: string } | 'renew'   // src/live/limits.ts
SessionHub.carries(sessionId: string): { holds: readonly DataKind[]; secret?: string } | undefined   // src/engine/hub.ts; undefined is held back
Config.assistant.liveVoice: boolean; Config.share.audio: boolean; Config.live: { transport, model, voice, eagerness, minutes, quietMinutes, spendPerDay }
export const LIVE_SCHEMA: string;   // src/store/live.ts, talks and talk_lines
```

**What to do**

- What may not leave ends as `The answer is on your screen. I can't read it out here.` until L7b. A talk ends after 29 minutes until L8.

**Tests**

- test/engine-talk-yes.test.ts: R2: every kind of card and 40 ways to say yes; no `decision.answer` leaves but `feedback` to a question. test/sharing.test.ts: a marker for each kind, looked for in all the fake realtime server got.

**Accepted** Nothing the owner can see before L6a.

**Gate** Owner: a talk with the lead's test page, to see whether the key may use realtime at all (spec-live 19.1; a few cents, so their yes first).

**The reviewer asks** One who looks only for a way around R1 to R4.

### Wave 43: The owner talks with quail

Ends with: **Talk**: tools, interruptions, cards on the screen, captions, limits and cost.

#### L6a. The bar, the captions, and the Talk buttons

Live voice · wave 43 · not security-sensitive · needs L2, L5b

**Read** spec-live 1.2 (96-128), 1.3 (129-148), 9.2 (828-838), 9.4 (870-880), 15 (1133-1143), 19 (1206-1225)

**Creates** `web/src/live/store.ts` · `web/src/live/Bar.tsx` · `web/src/live/Captions.tsx` · `web/src/live/Sheet.tsx` · `test/web-live-view.test.ts`

**Changes** `web/src/views/Shell.tsx` · `web/src/views/Conversation.tsx` · `web/src/views/Home.tsx` · `web/src/views/Voice.tsx` · `web/src/main.tsx` · `web/src/escape.ts` · `web/src/app.css` · `test/web-live.test.ts`

**Consumes**

```ts
// from L1
interface TalkView   // spec-live 926-948
export interface TalkLine { n: number; who: 'owner' | 'quail'; text: string; cut?: true; gone?: true }   // spec-live 949
export interface AudioFrame { kind: AudioKind; tag: number; epoch: number; at: number; pcm: Uint8Array }; export function packAudio(f: AudioFrame): Uint8Array<ArrayBuffer>; export function readAudio(bytes: Uint8Array): AudioFrame | undefined; export const isOlder = (epoch: number, than: number): boolean   // src/live/frames.ts, whole in design/live-check/frames.ts
export const talkFrame = …;   // whole at spec-live 913-921
// from L2
class OverlapDetector; class Duplex; the worklet entry `live-worklet` in scripts/web-build.mjs
```

**Produces**

```ts
class LiveTalk (web/src/live/store.ts)
```

**Tests**

- test/web-live-view.test.ts: every state's words; the sheet on the Mac and on the web; no caption in the polite region.

**Accepted** The owner presses **Talk**, asks what the day looks like, talks over the answer, asks for something that needs a card and answers it on the screen. The bar shows what is going on and what it costs.

**Gate** Owner: tries 2 to 7 of spec-live 19: echo on open speakers first.

### Wave 44: Without the cloud

Ends with: The same with the Mac's own voice, and Control+Option+T from any app.

#### L6b. Around a talk: the shortcut, the menu bar, `/live`, doctor

Live voice · wave 44 · not security-sensitive · needs L6a

**Read** spec-live 0.2 (44-64), 15 (1133-1143)

**Creates** `src/interaction/slash/live.ts` · `test/slash-live.test.ts` · `test/desktop-live.test.ts`

**Changes** `src/interaction/commands.ts` · `src/interaction/slash/index.ts` · `web/src/slashmenu.ts` · `test/layering.test.ts` · `test/parity-inventory.test.ts` · `test/interaction-commands.test.ts` · `test/web-slashmenu.test.ts` · `electron/main.ts` · `electron/presence.ts` · `electron/shortcuts.ts` · `electron/messages.ts` · `web/src/desktop.ts` · `src/doctor/voice.ts` · `src/interaction/slash/host.ts` · `docs/desktop/app.md` · `test/desktop-shortcuts.test.ts`

**Writes again** `docs/parity/inventory.json` · `docs/parity/inventory.md`

**Consumes**

```ts
// from L1
interface TalkView   // spec-live 926-948
// from L6a
class LiveTalk (web/src/live/store.ts)
```

**Produces**

```ts
GLOBAL_SHORTCUTS gains { accelerator: 'Control+Option+T', command: 'toggleTalk' }; WindowState.talking?: boolean; /live, /live read
```

**What to do**

- docs/desktop/app.md gets one table of every global shortcut; the test fails when an accelerator stands in it twice.

**Tests**

- the Mac doesn't sleep while a talk is on; `resumed` ends it.

**Accepted** Control+Option+T starts and ends a talk from any app. `quail doctor` says what live voice still needs.

#### L7a. The voice on this Mac

Live voice · wave 44 · **security-sensitive** · needs L6a

**Read** spec-live 7.1 (701-710), 7.2 (711-719), 7.3 (720-736), 7.4 (737-749), 7.5 (750-760)

**Creates** `src/live/local.ts` · `src/live/sentences.ts` · `test/live-local.test.ts`

**Changes** `src/voice/tts.ts` · `src/voice/quail_tts.py` · `src/engine/talk.ts` · `test/voice.test.ts` · `test/fake-voice-engine.ts`

**Consumes**

```ts
// from L1
interface LiveTransport   // spec-live 284-310
// from L5b
export class TalkService { serve(client, frame); hear(clientId, bytes); dropClient(id); woke(); end(said); closeAll() }   // src/engine/talk.ts
```

**Produces**

```ts
export function localVoice(o: { transcribe; speak; config; after }): LiveTransport; class SentenceStream
```

**What to do**

- The frames of the TTS process get numbers (7.4), so a sentence that was stopped can't be heard later.

**Tests**

- test/live-local.test.ts: nothing but answers, questions and quail's own sentences is spoken; an interruption after 0, 1 and 5 sentences; the utterance's file is gone afterwards.

**Accepted** With `live.transport = "local"` a talk costs nothing and nothing of it leaves the Mac.

**Gate** Owner: try 8, with llama-server at work.

### Wave 45: Read here

Ends with: What may not leave the Mac is read by the Mac, in the middle of a hosted talk.

#### L7b. Read here what may not leave

Live voice · wave 45 · **security-sensitive** · needs L7a

**Read** spec-live 6.4 (615-655)

**Creates** `src/live/reader.ts` · `test/live-reader.test.ts`

**Changes** `src/engine/talk.ts` · `test/sharing.test.ts`

**Consumes**

```ts
// from L4
export class Talk { constructor(parts: TalkParts); begin(); hear(pcm, epoch, playedMs); hush(by, words?); worked(e: WorkEvent); away(on); renew(); goesOnIn(next); end(said?, lost?) }   // src/live/talk.ts
// from L5b
export class TalkService { serve(client, frame); hear(clientId, bytes); dropClient(id); woke(); end(said); closeAll() }   // src/engine/talk.ts
export function hubWork(hub: SessionHub, o: { sessionId: string; on(e: WorkEvent): void }): TalkWork & { close(): void };   // src/engine/talkwork.ts
// from L7a
export function localVoice(o: { transcribe; speak; config; after }): LiveTransport; class SentenceStream
```

**Tests**

- R3 again: no sound of the microphone reaches the hosted voice before the device said that a reading ended; a device that never says so keeps it deaf.

**Accepted** "Read me Ana's mail" is read by the Mac's own voice, in the middle of a talk with OpenRouter's, and OpenRouter never gets a word of it.

**Gate** Owner: try 9.

**The reviewer asks** One who looks only for a way around R3.

### Wave 46: Long talks

Ends with: A talk goes on past half an hour and moves between devices. Live voice is whole as far as it is designed for now.

#### L8. Long talks, and another device

Live voice · wave 46 · not security-sensitive · needs L7b

**Read** spec-live 5.5 (455-469), 11.2 (990-1009), 12.1 (1023-1033), 12.2 (1034-1041), 12.3 (1042-1046)

**Creates** `test/engine-talk-devices.test.ts`

**Changes** `src/live/limits.ts` · `src/engine/talk.ts` · `web/src/live/store.ts` · `test/live-limits.test.ts`

**Consumes**

```ts
// from L4
export class Talk { constructor(parts: TalkParts); begin(); hear(pcm, epoch, playedMs); hush(by, words?); worked(e: WorkEvent); away(on); renew(); goesOnIn(next); end(said?, lost?) }   // src/live/talk.ts
// from L5b
export function mayStart(s: StartState): { with: 'openrouter' | 'local'; why?: string } | { no: string }; export function tick(s: TalkState): 'goOn' | { end: string } | 'renew'   // src/live/limits.ts
export class TalkService { serve(client, frame); hear(clientId, bytes); dropClient(id); woke(); end(said); closeAll() }   // src/engine/talk.ts
// from L6a
class LiveTalk (web/src/live/store.ts)
```

**Tests**

- `renew` at 25 minutes of quiet and at 29; a page that was lost for 20 s; a second device.

**Accepted** A talk goes on past half an hour, and moves from the window to another when the owner presses **Talk** there.

**Gate** Owner: try 10.
