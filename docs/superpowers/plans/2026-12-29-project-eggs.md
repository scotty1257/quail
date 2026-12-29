# Project Eggs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner can choose or generate each project's egg on the Projects page.

**Architecture:** A pure module holds the look (`EggLook`), its sets and its reader; `src/art/egg.ts` draws it. The app
saves looks in recent.json, the engine in SQLite behind `projects.egg` (protocol 1.33). One dialog, owned by the page,
serves both.

**Tech Stack:** TypeScript, React, Astryx, node:sqlite, zod, vitest.

**Spec:** docs/superpowers/specs/2026-12-29-project-eggs-design.md

## Global Constraints

- `projectEgg(seed)` stays pixel for pixel what it is. No new dependency.
- Copy, exactly: `Customize egg…`, `Egg for <name>`, `Shell`, `Markings`, `Pattern`, `Surprise me`, `Use automatic egg`,
  `Cancel`, `Save`, `Saving…`.
- CLAUDE.md's rules on comments, tests and commits. CHANGELOG.md, README.md, PLAN.md and docs/guide are the lead's.

## Review Focus

- A saved look that is damaged or from a newer quail: the automatic egg, and the folder stays in the list (Task 2).
- Reopening a customized folder: the egg stays (Task 2).
- Surprise me giving the egg already shown: it must differ (Task 1).
- Save refused, or the project gone meanwhile: the reason in the dialog, choices kept (Task 3).
- The list re-read while the dialog is open: the choices stay (Task 3).

---

### Task 1: The look and its drawing

**Files:** Create `src/art/egglook.ts`, `test/egg-look.test.ts`. Modify `src/art/egg.ts`, `src/art/palette.ts`.

**Produces:**

```ts
// src/art/egglook.ts (no drawing, so the engine, the app and the page can all import it)
export interface EggLook { shell: ShellId; marks: MarksId; pattern: PatternId; seed: number }
export const SHELLS, MARKS: readonly { id; label; ... }[];   // 10 and 6
export const PATTERNS: readonly { id: PatternId; label: string }[]; // speckles blotches bands zigzag plain
export function asEggLook(value: unknown): EggLook | undefined; // known names, seed an integer in [0, 2**32); copies only these
export function randomLook(not: EggLook, random?: () => number): EggLook; // never `not`
export function automaticLook(seed: number): EggLook; // the nearest choices to projectEgg(seed)
// src/art/egg.ts
export function lookEgg(look: EggLook): (string | undefined)[][];
```

- [ ] Tests first: `asEggLook` takes each valid look and drops extra fields; refuses null, unknown names, `__proto__`,
  seeds of -1, 1.5, NaN, 2**32. `randomLook` differs from `not` in shell for any `random`, 0 and 0.999 included. Every shell with
  every marking colour in every pattern has the outline of `eggPixels(0)`, passes project-egg.test.ts's rim contrasts on
  both themes' cards, and (but for Plain) has marks on the side it shows, over 12 seeds. The five patterns differ.
- [ ] Implement. Blotches: few and large, on the front half only, spread over the height. Bands and zigzags wind round the
  shell, their phase and number from the seed.
- [ ] Look at a contact sheet of all of them, enlarged; tune. Commit.

### Task 2: Saving a look

**Files:** Modify `electron/{recent,ipc,preload,main}.ts`, `web/src/{desktop,late,projects}.ts`, `src/store/db.ts`,
`src/engine/data.ts`, `src/engine/protocol/{intents,results,frames,version}.ts`, `docs/desktop/helper.md`,
`docs/web/browser-contract.md`, `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift`, and whatever else commit
1e955fa6 touched for `projects.pin`. Tests beside those of the pin, with frame fixtures.

**Consumes:** `EggLook`, `asEggLook`. **Produces:**

```ts
RecentFolder.egg?: EggLook; ProjectRow.egg?: EggLook; Project.egg?: EggLook
DesktopBridge.setFolderEgg?(path: string, egg: EggLook | null): Promise<void>   // IPC 'quail:folder-egg'
'projects.egg': { name: string; egg: EggLook | null } -> { egg: EggLook | null }  // 1.33; null is the automatic egg
withEgg(list, path, egg | undefined): RecentFolder[]   // electron/recent.ts; the same list for a path it lacks
setProjectEgg(name, egg | undefined): void; projectEggs(): Map<string, EggLook>  // src/store/db.ts, table project_eggs
```

- [ ] Tests first: saved, listed, replaced, cleared with null; kept by `withOpened` and `withPinned`; a damaged one is
  dropped alone; a name or path not listed is refused or left alone; Remove drops it; the IPC answers only the app's pages
  and writes nothing for bad input; the frames refuse extra fields and unknown names; the version is 1.33.
- [ ] Implement as the pin is. Commit.

### Task 3: The dialog

**Files:** Create `web/src/views/EggDialog.tsx`, `test/web-egg-dialog.test.ts`. Modify `web/src/pixel/Egg.tsx`,
`web/src/views/{ProjectCard,Projects}.tsx`, `web/src/app.css`, `test/projects-support.ts`.

**Consumes:** Tasks 1 and 2. **Produces:** `ProjectActs.setEgg?: (project, egg: EggLook | undefined) => Promise<void>`
(rejects when refused; not given, there is no menu item and the egg is no button).

- [ ] Tests first: the menu item and the egg's button open it; it opens on the saved look; a choice changes the preview and
  nothing is asked until Save; Save sends the look, closes and the card shows it; Use automatic egg then Save sends
  null; an untouched Save sends nothing; Cancel and Escape send nothing; a refusal is said in the dialog, which keeps the
  choices, as it does when the list is read again; Plain disables the marking colours.
- [ ] Implement: native radios in fieldsets, each choice named; the dialog lives in ProjectsView, not in a card; the focus
  goes back to what opened it. Commit.

### Task 4: Land it (lead)

- [ ] A reviewer reads the branch. Try it in a separate copy of the app, both themes and a phone's width.
- [ ] CHANGELOG, README or guide, PLAN. `npm run check`. Land on main.
