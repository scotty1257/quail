# Skills in the message box's slash menu: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the `/` menu in quail web and the Quail app lists the skills, custom commands and MCP prompts that `/name`
runs, beside the built-ins.

**Architecture:** the engine's `command.list` takes an optional `sessionId` and adds an optional `own` list built from
the same rules as the terminal's `helpList` (built-ins win, trust, plugins). The page merges `own` into its command
list, groups it under Skills and Your commands, and asks again each time the menu opens.

**Tech stack:** TypeScript, zod (protocol schemas), React (web), vitest.

**Spec:** docs/superpowers/specs/2026-12-21-composer-skills-design.md

## Global constraints

- CLAUDE.md's definition of done; `npm run check` green. Comments say why; user-facing text in sentence case.
- `src/engine/hub.ts` is security-sensitive: a `sessionId` the client doesn't follow is a refusal (`notFound`), never a
  fallback to some other folder.
- Protocol minor goes 1.15 → 1.16 (`src/engine/protocol/version.ts`); only optional fields are added. Add a
  "## Protocol 1.16" section to docs/desktop/helper.md after the 1.15 one.
- Built-in commands are unchanged in `command.list`'s `commands`.
- `src/engine/hub.ts` and `src/engine/protocol/version.ts` hold another session's uncommitted edits on main. Change
  only the lines this plan names, so the lead can land the patch around them.

## Review focus

- Project skills of an untrusted project: never listed, on home or in a conversation.
- A skill whose name a built-in or custom command takes: not listed as a skill (the command wins).
- An engine that refuses `sessionId` (old protocol) or a conversation the client doesn't follow: the menu still offers
  the built-ins (and the user's own), never nothing.
- Typing fast after `/`: one `command.list` per menu opening, not one per keystroke.
- A skill added while the page is open: shows the next time the menu opens.

---

### Task 1: the engine lists your commands

**Files:**
- Create: `src/custom/owncommands.ts`
- Modify: `src/engine/protocol/intents.ts`, `src/engine/protocol/results.ts`, `src/engine/protocol/version.ts`,
  `src/engine/host.ts`, `src/engine/hub.ts`, `src/custom/commands.ts` (only if `loadCommands` needs `cwd?: string`),
  docs/desktop/helper.md
- Test: `test/owncommands.test.ts`, `test/desktop-host.test.ts`, `test/desktop-hub.test.ts`

**Interfaces:**
- Produces: `export type OwnCommand = { name: string; help: string; source: 'skill' | 'command' | 'mcp' }` in
  `src/engine/protocol/results.ts`; `'command.list': { commands: CommandEntry[]; own?: OwnCommand[] }`;
  params `'command.list': z.strictObject({ sessionId: sessionId.optional() })`.
- Produces: `ownCommands(cwd: string | undefined): OwnCommand[]` in `src/custom/owncommands.ts`, plus the pure
  `ownCommandList(custom: CustomCommand[], skills: Skill[], prompts: PromptCommand[]): OwnCommand[]` it wraps.
  Order: custom commands no built-in takes, then `slashSkills(skills, custom)`, then MCP prompts (the terminal's
  `helpList` order). `help` is the description alone, no `(skill)` suffix. With `cwd` undefined only the user's and
  turned-on plugins' commands and skills (`scanSkills(undefined).skills`), no project ones.

- [ ] **Step 1: failing tests**
  - `ownCommandList`: a skill hidden by a built-in (`help`) or a custom command of the same name is left out; a custom
    command named like a built-in is left out; order is commands, skills, prompts; sources are right.
  - `ownCommands(undefined)` with a temp HOME holding `~/.config/quail/skills/demo/SKILL.md` and a temp project holding
    `.quail/skills/proj/SKILL.md`: lists `/demo`, not `/proj`; `ownCommands(project)` without trust lists `/demo` only.
  - host (`test/desktop-host.test.ts`): `command.list {}` still has `commands` equal to the descriptors, and `own`
    holds a user skill from the temp HOME; with the live session's id it includes a trusted project's skill; with
    another id it fails `notFound`.
  - hub (`test/desktop-hub.test.ts`): `command.list` with a followed conversation's `sessionId` lists that project's
    trusted skill; with an id the client doesn't follow it fails `notFound`.
  - `command.invoke` of `/proj` in an untrusted project fails with `waitingSkillNotice`'s text ("isn't trusted as it
    is now"), not "Unknown command".
  - `/help` through `command.invoke` prints a user skill as `` `/demo` — <description> (skill) ``.
- [ ] **Step 2: run them and see them fail** (`npx vitest run test/owncommands.test.ts test/desktop-host.test.ts test/desktop-hub.test.ts`)
- [ ] **Step 3: implement**
  - `src/custom/owncommands.ts` as above.
  - `SessionHost` `command.list`: `own: ownCommands(cwd)`, where `cwd` is undefined without `sessionId`, the live
    session's cwd when the id matches it, and `notFound` otherwise. Let the hub pass a resolved cwd in (an optional
    second argument or a field) rather than the throwaway host guessing.
  - Hub `command.list`: with `sessionId`, resolve it as `dataContext().cwdOf` does (`client.following`); unknown →
    `notFound` ("No open conversation has that session id.").
  - `invokePrompt`'s unknown branch: `waitingSkillNotice(cmd, scanSkills(cwd).waiting, cwd) ?? 'Unknown command …'`.
  - `commandHost().commands`: built-ins, then `own` as `[name, `${help} (${source})`]`.
  - Version 1.16 and the helper.md section.
- [ ] **Step 4: run the tests, then `npm run check`**
- [ ] **Step 5: commit** `feat(engine): command.list names your skills, commands and MCP prompts`

### Task 2: the menu shows them

**Files:**
- Modify: `web/src/composer.ts` (`CommandEntry`), `web/src/composing.ts`, `web/src/slashmenu.ts`
- Test: `test/web-slashmenu.test.ts`, `test/web-composing.test.ts`

**Interfaces:**
- Consumes: Task 1's reply `{ commands, own? }`, `own` entries `{ name, help, source }`; params `{ sessionId? }`.
- Produces: `CommandEntry` gains `source?: 'skill' | 'command' | 'mcp'` (built-ins have none; `aliases` is `[]` for
  own entries).

- [ ] **Step 1: failing tests**
  - `commandMenu(list, '/', place)` with two skills and a custom command: headings end `… 'More', 'Skills', 'Your
    commands', 'Help'` (whichever have rows), skills in the engine's order, hint = the skill's `help`; the same on home.
  - `commandMenu(list, '/bet', 'conversation')` returns `/better-ui` with its description.
  - composing: typing `/`, `/b`, `/be` makes one `command.list` request, with the conversation's `sessionId`; then
    clearing the box and typing `/` again makes a second (the list is read per opening). On home it is sent without
    `sessionId`.
  - composing: when `command.list` with `sessionId` fails, the menu falls back to `command.list {}` and still shows
    the built-ins.
- [ ] **Step 2: run them and see them fail**
- [ ] **Step 3: implement**
  - `composing.ts`: replace the page-wide cache with one per composer, keyed by `sessionId`, dropped when the box no
    longer starts with `/`; merge `own` after `commands`. Keep `forgetCommands()` working for the tests.
  - `slashmenu.ts`: groups `'Skills'` and `'Your commands'` after `'More'`, before `'Help'`; `groupOf` reads
    `source` first (`skill` → Skills, `command`/`mcp` → Your commands).
- [ ] **Step 4: run the tests, then `npm run check`**
- [ ] **Step 5: commit** `feat(web): the / menu lists your skills, commands and MCP prompts`
