# Architecture

How quail is put together, the rules that keep it that way, and where to make the common changes. The design
principles (few tools, flat schemas, a human approving risky actions) are in PLAN.md §1; the cache and prefill
measurements are in docs/performance.md.

## Layer map

| Layer | Where | What it does |
|---|---|---|
| Entry points | `src/cli.tsx`, `src/cli/`, `src/cli/interactive.tsx`, `src/cli/headless.ts`, `src/serve.ts`, `src/engine/main.ts`, `electron/main.ts` | Parse flags, load config, pick a front end. |
| Front ends | `src/ui/` (Ink TUI), `web/` (the browser client, served by `quail web` and shown by the desktop app), `electron/` (the desktop app: windows, menus, the Dock and its engine process; docs/desktop/app.md), `macos/` (SwiftUI, through the desktop helper; replaced by the desktop app), `ios/` (the iPhone app, which shows quail web's page) | Show the conversation and ask the human. |
| Front-end-neutral | `src/interaction/`, `src/engine/` | Transcript blocks, approval answers, slash command catalogue, the desktop protocol. No Ink, React or `src/ui`. |
| Web server | `src/web/` | `quail web`'s server (passkeys, the page's files, map tiles, the WebSocket) and the terminal's own viewer page for `/view3d` and `/mockup`. |
| Agent | `src/agent/` | One conversation: `session.ts` runs turns; `request.ts` freezes the prefix; `turn.ts` decides retries; `approval.ts` decides what asks; `egress.ts` / `egresspolicy.ts` guard secrets; `compaction.ts`, `continuation.ts`, `subagent.ts`. |
| Modes and prompts | `src/modes/` | Which tools each mode gets (`toolsFor`) and the system prompt, as arrays of lines. |
| Tools | `src/tools/` | Each tool is a `defineTool` (`registry.ts`). `classify.ts` analyses a shell line; `shell.ts` runs it. |
| Behind the tools | `src/mcp/`, `src/lsp/`, `src/apidocs/`, `src/screen/`, `src/model3d/`, `src/mockup/` | MCP servers, language servers, API reference files, screen control, 3D parts and mockups. |
| Local models | `src/models/` | Find, pull, profile and start local models (`llamastart.ts` runs llama-server, `local.ts` scans the models folder, `inuse.ts` notes which models each running quail uses, and when it last did). |
| Backends | `src/llm/` | `client.ts` picks a backend per model; `ollama.ts`, `openai.ts`, `llamaserver.ts` speak the wire formats; `toolparse.ts` recovers tool calls written as text. |
| Safety | `src/settings.ts`, `src/sandbox.ts`, `src/tools/netguard.ts`, `src/tools/sensitive.ts`, `src/git/checkpoints.ts` | Rules and trust, the macOS sandbox, network checks, secret paths, the shadow git repo. |
| Repo context | `src/repo/`, `src/git/` | The code map, repo map and git file list the prompt draws on; worktrees and the conflict-preview reads beside the checkpoints. |
| Your files | `src/custom/`, `src/extensions/` | Skills, custom slash commands and agent definitions you write as markdown; the plugins, skills and MCP servers the Extensions page turns on and off. |
| Schedules | `src/schedule/` | `quail schedule`: when each runs, its launchd agent, and one run of it (`run.ts`), whose conversation only looks things up (`src/agent/unattended.ts`) and opens only addresses it was given (`src/tools/openable.ts`). |
| Memory | `src/memory/` | What quail remembers about you: capture, recall, the profile and the sync with quail web. |
| Config | `src/config/` | The settings with their defaults, the checks on config.toml and the edits quail makes to it. |
| Telemetry | `src/telemetry/` | Per-request records, the `/perf` report and the sweep of old records and checkpoints. |
| Measuring | `src/bench/`, `src/eval/`, `src/doctor/` | `quail bench`, `quail eval` and `quail doctor`. |
| Storage | `src/store/` (`node:sqlite`), `src/paths.ts` | Sessions, notes, todos and memories. Paths are read when called, never cached. |

## Dependency rules

`test/layering.test.ts` enforces these; add a rule there when you add one here.

- Only `src/cli/interactive.tsx`, `src/cli/settings.tsx`, `src/cli/setup.ts`, `src/cli/memory.ts` and
  `src/cli/sessions.ts` import `src/ui`. Everything else uses `src/style.ts` for colours.
- `src/interaction/` and `src/engine/` import no Ink, React or `src/ui`, and hold no `.tsx` (docs/web-seam.md).
- `src/tools/classify.ts` imports no process handling, tool registry or UI.
- `src/settings.ts` uses only `src/tools/shellwords.ts` and `src/tools/traits.ts` from the tools; hooks run through `src/sandbox.ts`.
- The agent gets paths and the date from `src/pathutil.ts` and `src/clock.ts`, not from tool modules.

## The prefix freeze

Every step resends the whole conversation, and on local hardware prefill dominates. The system prompt and the tool
schemas are frozen on the first request (`FrozenPrefix` in `src/agent/request.ts`) and must stay byte-identical;
anything that changes goes in the per-message `<context>` block or a `<reminder>` appended to the newest, unsent
message (`Session.writeReminder`). `quail bench verify` checks the prefix against a live server, and
`test/agent.test.ts` checks each request extends the one before. A change that alters request bytes needs a
measurement in docs/performance.md first.

## Recipes

**A tool.** Write it with `defineTool` in `src/tools/` (flat zod schema, a `risk`, a one-line description a small
model can follow). Add it to the mode's list in `toolsFor` (`src/modes/index.ts`), keeping each mode's tool count
small. Give it a test that runs it through a session against `test/fake-ollama.ts`. Tool schemas are part of the
frozen prefix, so the change shows in `quail bench verify` once.

**A config key.** Add the field and its default to `Config` and `DEFAULTS` in `src/config/index.ts`, its entry in
`CONFIG_FIELDS` (`src/config/fields.ts`, which drives `/settings`, `quail config` and when a change applies), a
commented line in the config template, and the README. Run `npm run parity` to regenerate `docs/parity/`. Read it from
the loaded config; never copy the default as a fallback.

**A slash command.** Add its descriptor (name, help, aliases, whether it waits for idle, category, what arguments it
takes, its place in the Mac app) to `COMMAND_DESCRIPTORS` in `src/interaction/commands.ts`, and its handler to the
matching file in `src/interaction/slash/` and to `HANDLERS` in `src/interaction/slash/index.ts`. A missing handler
fails at load. Run `npm run parity`.

**A desktop frame.** Add the zod schema in `src/engine/protocol/` (events, requests or replies), a fixture under
`test/fixtures/desktop/v1/frames/valid/`, and the matching shape in `macos/QuailProtocol/Sources/QuailProtocol/`
(`EventShapes.swift` for an event, `Methods.swift` for a request). Both sides test the same fixtures; bump the
protocol minor version for an addition.

**A backend.** Implement `Backend` (`src/llm/backend.ts`) with its `caps`, map its errors to `BackendError` kinds
(the agent retries by kind, see `src/agent/turn.ts`), and add a fake server test. Read docs/performance.md first:
a backend that can't reuse its cache costs minutes per turn on long conversations.

**A harness message** (text quail sends in the user's role). Append it with `kind: 'harness'` (a `!` run is
`'shell'`): `Conversation.apply` refuses a user message without a kind, and `/retry`, titles and resumed transcripts
read the kind. The tag regex in `src/agent/kind.ts` only classifies saves from before kinds were stored.

## Terminal and Mac app parity

`docs/parity/inventory.md` lists every terminal feature (slash commands, approval answers, flags, settings) and whether
the Mac app has it natively, with the place; `inventory.json` beside it adds the test and quail web's side. It is
generated from `test/parity/inventory.ts` by `npm run parity`, and `test/parity-inventory.test.ts` fails when the
generated file is out of date, so a new command or config key shows up there. Don't edit it by hand.

## Intentionally left out

- Other operating systems and other hardware: quail is built for one 48 GB Apple-silicon Mac. The one exception is
  `quail web` in a Linux container on Fly.io (docs/web-seam.md), for the same single owner.
- Accounts for anyone but the owner: `quail web` signs in one person with a passkey.
- Publishing to npm, notarizing or distributing the desktop app, migrations and backwards compatibility.
- Exact token counting in the agent loop: budgets use calibrated estimates (docs/performance.md 4.1).
