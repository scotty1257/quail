# quail

A terminal harness for **local models**, run through llama.cpp's `llama-server` (Ollama and OpenRouter still work).
The model it is built for is **Ornith-1.5-35B-A3B** (Q4_K_M), chosen by measurement (docs/performance.md, "48 GB
Mac"). Local models are still the design constraint: few tools per mode, flat schemas, forgiving tool-call parsing,
and a human approving risky actions. A change that helps a frontier model but confuses the local one is the wrong
change. The principles are in PLAN.md §1.

**quail has one user: its author, on one 48 GB Apple-silicon Mac.** Optimise for that setup. Don't spend effort on
other hardware, other operating systems, easier setup for newcomers, backwards compatibility or migration paths.
Breaking changes are fine. "The user" in these docs means the author.

One deliberate second target: **`quail web`**, the same engine in a Linux container on Fly.io, on a remote model
(OpenRouter), serving the author's browser over a WebSocket. Its memory database is the home the Mac syncs to.
Nothing else about other platforms changes: the cloud engine is for one person too.

## Definition of done

A change is done when every one of these holds:

1. `npm run check` is green: Biome (format and lint), `tsc`, and the full vitest suite. `npm run fix` applies
   formatting and safe lint fixes. The only lint warnings allowed are the existing `useExhaustiveDependencies` ones.
2. New behaviour has a test. A fixed bug has a test that failed before the fix and passes after it.
3. User-visible changes have a line under `## [Unreleased]` in CHANGELOG.md, written for users; new features and
   config keys are documented in README.md.
4. It is committed on `main`: Conventional Commits with a scope (`fix(mcp): …`, `feat(ui): …`), a subject that says
   what changed for the user, and a body that says why. No pull requests.

## Engineering workflow

quail is built **lead-led and subagent-produced**:

- The **lead** (the main session) owns PLAN.md, CHANGELOG.md and README.md, splits work into small items, dispatches
  them, reviews the results, cherry-picks them onto `main` and runs `npm run check` there before moving on.
- An **implementer** subagent takes one item in an isolated worktree. Worktrees can start from a stale commit, so it
  first runs `git merge --ff-only main` and links the main checkout's `node_modules` into the worktree
  (`ln -s <main checkout>/node_modules node_modules`). Then it writes the failing test first, makes it
  pass, runs `npm run check`, and commits on its worktree branch. It reports the branch, the commit, the tests it
  added and a proposed CHANGELOG line, and leaves the shared docs (CHANGELOG.md, README.md, PLAN.md) to the lead.
- A **reviewer** subagent reads an implementer's diff against the item and this file before it reaches `main`.
- Items that touch disjoint files run in parallel waves; items that touch the same code run one after another.

## Writing code here

- **Readability first.** Biome sets the layout (120 columns, single quotes, trailing commas). Beyond that: small
  functions with names that say what they return, early returns over nesting, and pure logic pulled out of Ink
  components and the agent loop so a test can call it directly (see `src/ui/viewport.ts`).
- **Comments say why.** A doc comment on each export states what it is for and anything non-obvious (a protocol
  quirk, a measured number, the case it guards against). Leave out comments that restate the code.
- **Long prompt text** is an array of lines joined with `'\n'`, as in `src/modes/index.ts`, so each instruction reads
  on its own line.
- **User-facing text** is plain English in sentence case: it says what happened and what to do next, and names the
  setting or key to change (`check FIRECRAWL_API_KEY`).
- **Dependencies.** Prefer Node built-ins (`node:sqlite`, `node:http`, `fetch`). A new dependency needs its reason in
  the commit body.
- **Security-sensitive code** (`src/tools/shell.ts`, `src/tools/classify.ts`, `src/settings.ts`, `src/tools/fs.ts`, `src/tools/edit.ts`,
  `src/serve.ts`, `src/web/**`, `src/engine/hub.ts`, `src/engine/data.ts`, `src/engine/viewerlink.ts`, `src/engine/workspace.ts`,
  `src/privatepaths.ts`, `src/autonomy/**`, `src/keeper/holds.ts`, `src/doorbell/**`, `src/sense/**`, `src/llm/share.ts`) fails closed: when a
  command, path or request can't be analysed, it asks the human; an unreadable cookie, origin, path or frame is a
  refusal, never a default.

## Gotchas

- **The cache prefix is sacred.** Every agent step resends the whole conversation, and on local hardware prefill
  dominates wall-clock time. The system prompt and tool schemas must stay byte-identical across turns: anything that
  changes (the time, git status, the plan) goes in the per-message `<context>` block. `src/agent/request.ts` freezes
  the prefix and `quail bench verify` checks it; docs/performance.md has the measurements.
- **Harness messages.** A message quail sends in the user's role (plan feedback, automatic checks, Stop hooks) is
  appended with `kind: 'harness'` (a `!` run is `'shell'`). `Conversation.apply` refuses a user message without a kind,
  and `/retry`, titles and resumed transcripts read it. The tag regex in `src/agent/kind.ts` only classifies saves from
  before kinds were stored.
- **Tests stay off the developer's machine.** They use the fake servers in `test/fake-ollama.ts` and
  `test/fake-openai.ts`, temp directories, and `vi.stubEnv` for every environment variable a code path reads (a key
  exported in the shell must not change a result).
- **The test run guards your real quail folders.** test/setup.ts gives every test file a temp HOME. On a Mac `npm test`
  and `npm run check` also run vitest in a sandbox that refuses every write to the real folders
  (scripts/run-tests.mjs), so quail and the app can stay open. Vitest started by hand, a run inside another sandbox and
  a run on Linux compare the folders before and after instead (test/global-setup.ts) and fail when they changed, so
  close quail for those. Directories come from the functions in `src/paths.ts`, read when called; never cache one in a
  module-level constant.
- **The development Mac has 48 GB.** macOS gives the GPU about 36 GB by default, so models up to roughly 30 GB fit
  with room for context. Live checks run Ornith-1.5-35B-A3B on llama-server (`~/models/ornith-35b-gguf/`). The
  measurements in docs/performance.md before its "48 GB Mac" section were taken on the earlier 24 GB machine.

## Where things are

- PLAN.md: the roadmap and the current work list. Read it before starting an item.
- docs/web/deploy.md: deploying `quail web` to Fly.io (app `quail-web`, https://quail.fly). Try it locally with
  `quail web --origin http://localhost:4318`.
- docs/performance.md: cache reuse, prefill and the bench methodology. Read it before touching request building,
  compaction or a backend.
