# The Projects page: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. One implementer per task, in its
> own worktree, then a reviewer; the lead lands it.

**Goal:** the Projects page as cards that say what quail knows about each project.

**Architecture:** the engine answers one new read (`projects.glance`) for a list of folders; the app's recent list and
the engine's database each keep their own pins; the page is pure functions in `web/src/projects.ts` and thin views.

**Spec:** docs/superpowers/specs/2026-12-27-projects-page-design.md

## Global constraints

- CLAUDE.md's definition of done, except that the lead writes CHANGELOG.md, README.md, PLAN.md and docs/desktop/app.md.
- System prompt and tool schemas byte-identical. No new dependency. No emojis.
- `src/engine/data.ts`, `src/engine/hub.ts` and `src/engine/workspace.ts` fail closed.
- A new protocol request or field follows src/engine/protocol/version.ts (1.31), and docs/web/browser-contract.md names
  it. macos/QuailProtocol keeps up with it.

## Review focus

1. A folder that is gone, unreadable, outside the roots or a symlink: its card stands, and the others are not held up.
2. A repository that tries to run something: fsmonitor, a clean or process filter, a partial clone's lazy fetch.
3. Text that is not ours: a branch, folder or title with control characters, bidi marks or 300 characters.
4. The list changes under the hand: a menu open while the glance comes in, a card forgotten, pinned or filtered away with
   the focus in it, a late answer to an older search.
5. An engine older than the page (no `projects.glance`, no `projects.pin`): cards without facts, and no error.

## Task A: the engine

**Files:** create `src/git/glance.ts`; modify `src/store/db.ts`, `src/engine/data.ts`, `src/engine/hub.ts`,
`src/engine/workspace.ts`, `src/engine/protocol/{intents,frames,results,version}.ts`,
`macos/QuailProtocol/Sources/QuailProtocol/Methods.swift`, `docs/web/browser-contract.md`. Test: `test/git-glance.test.ts`,
`test/desktop-data.test.ts`, `test/desktop-protocol.test.ts`, `test/workspace.test.ts`.

**Produces:**

```ts
// src/git/glance.ts: undefined when the folder is in no repository, or git fails, times out (2 s) or can't be made safe.
export interface GitGlance { branch?: string; /** Files changed, staged or untracked. */ changed: number }
export function gitGlance(folder: string): Promise<GitGlance | undefined>; // branch absent: detached head

// protocol results
export type ProjectGlance = { path: string; git?: { branch?: string; changed: number }; total: number; conversations: SessionRow[] };
'projects.glance': { projects: ProjectGlance[] };   // params { paths: string[] }, 1 to 100 paths, one answer each, in order
'projects.pin': { pinned: boolean };                // params { name, pinned }, a clone's name
export type ProjectRow = { name; path; branch; dirty; pinnedAt?: number };
```

- [ ] Tests for `gitGlance` against real repositories in temp folders: a branch and a count of changed, staged and
      untracked files; a new repository with no commit; a detached head; a subfolder of a repository; no repository; a
      submodule's changes not counted. For each of `core.fsmonitor`, `filter.x.clean`, `filter.x.process` with
      `required = true` (named in `.gitattributes` and in `.git/info/attributes`) and a filter name holding `=`: a script
      that would write a file is never run. The index's bytes are the same after.
- [ ] Build it: `status --porcelain=v2 --branch -z --no-renames --ignore-submodules=all` under `--no-optional-locks`,
      `GIT_NO_LAZY_FETCH=1`, `GIT_TERMINAL_PROMPT=0`, and the repository's own filters (`git config --show-scope`, any
      scope but system and global) emptied through `GIT_CONFIG_COUNT` pairs. A config that can't be read gives undefined.
- [ ] Tests for `projects.glance`: the three newest conversations of exactly that folder and their total; one saved under
      the folder's real path is found by its symlink; a gone folder and one outside the roots still answer with their
      conversations and no `git`; a slow folder does not hold up the rest beyond its two seconds. At most four git at once.
- [ ] Tests for `projects.pin`: `projects.list` carries `pinnedAt`; unpin; an unknown name is `notFound`; removing the
      clone drops the pin. `listProjects` stops running the repository's fsmonitor and filters too.
- [ ] `npm run check`; commit `feat(engine): …`.

## Task B: pins in the app's recent list

**Files:** modify `electron/recent.ts`, `electron/main.ts`, `electron/preload.ts`, `electron/ipc.ts`, `web/src/desktop.ts`.
Test: the test of `electron/recent.ts`.

**Produces:** `RecentFolder.pinnedAt?: number`, and on `DesktopBridge` `pinFolder?(path: string, pinned: boolean): Promise<void>`
(optional, as `keys?` is, so test bridges stand). In `recent.ts`: `withPinned(list, path, pinned, now): RecentFolder[]`.

- [ ] Tests: a pin survives a save and a read (`recentFrom`), reopening the folder and a change of its mode; a bad
      `pinnedAt` is dropped and the folder kept; `MAX_RECENT` counts only folders that are not pinned, and a pinned one
      older than twenty others stays; a path the list does not hold changes nothing; the order stays newest opened first.
- [ ] Build it. The IPC handler reads both arguments by shape. The menu's Open Recent keeps its order and length.
- [ ] `npm run check`; commit `feat(desktop): …`.

## Task C: the page (after A and B)

**Files:** create `web/src/projects.ts` (pure), `web/src/views/ProjectCard.tsx`; modify `web/src/views/Projects.tsx`,
`src/art/egg.ts`, `web/src/pixel/Egg.tsx`, `web/src/router.ts`, `web/src/views/Sessions.tsx`, `web/src/main.tsx`,
`web/src/app.css`. Test: `test/web-projects.test.ts` (new), and the tests of the old rows, rewritten.

**Consumes:** what A and B produce. **Produces:**

```ts
// src/art/egg.ts
export function eggSeed(key: string): number;                                          // FNV-1a over the path or name
export function projectEgg(seed: number, light: boolean): (string | undefined)[][];    // EGG_H by EGG_W, '#rrggbb'
// web/src/projects.ts
export interface Project { key: string; name: string; path: string; mode: Mode; used: number; pinnedAt?: number;
  git?: ProjectGlance['git']; total: number; conversations: SessionRow[]; loaded: boolean }
export function orderedProjects(list: readonly Project[]): Project[];
export function foundProjects(list: readonly Project[], o: { query: string; mode?: Mode; titles?: SessionRow[] }): Project[];
```

- [ ] Tests for the pure parts: the same key gives the same egg, eight sample paths give eight different ones, each shell
      reads on the card in both themes; order; search by name, path, branch and title; the mode chips' counts.
- [ ] Mounted tests: every rule under "A card" and "The page" in the spec, and Review focus 1 and 3 to 5. After Forget or
      Remove the focus goes to the next card, and to the page's main button after the last.
- [ ] Build it from the parts there are: `Page` (count, actions), `RowMore`, `useRowMenu`, `SteadyRows`, `NestAction`,
      `Confirm`, the mark of `ActivityMark.tsx`, `.session-mode`, Conversations' search box and chips. The mockup's
      sources give the sizes.
- [ ] `/sessions?folder=<path>` round-trips through `parseRoute` and `routePath` and opens with that project picked.
- [ ] `npm run check`; commit `feat(ui): …`.

## At the end

The lead tries it in an isolated Quail.app and quail web, dark and light, at 1280 and 375 px, writes the CHANGELOG,
README and app-page lines, and lands it all on `main`.
