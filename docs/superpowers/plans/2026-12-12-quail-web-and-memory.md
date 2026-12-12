# quail on the web, and a memory that knows you: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. CLAUDE.md already fixes the
> method: the lead dispatches one task per implementer in a worktree, a reviewer reads the diff, the lead cherry-picks
> onto `main` and runs `npm run check`. Steps use checkbox (`- [ ]`) syntax for tracking. On approval, the lead's first
> act is to copy this file to `docs/superpowers/plans/2026-12-12-quail-web-and-memory.md`.

## Context

quail has two front ends (the Ink terminal UI and an early Mac app) and a flat memory: one `memories(id, text,
created)` table whose rows ride in chat mode's `<context>` block, saved only when the owner approves a suggestion on
exit. The owner wants (1) a web interface with complete feature parity at their own domain, and (2) a real memory
database so quail knows them across every chat, session and device.

Decisions the owner made while this plan was written:

| Question | Decision |
|---|---|
| Where the web engine runs | In the cloud, on a remote model (OpenRouter). Not tunnelled to the Mac. |
| Hosting | Fly.io: one always-on machine with a volume. |
| Address | A custom domain the owner owns, given as `quail.fly`. Treated as a config value (`web.origin`). |
| Sign-in | Passkey (WebAuthn), built into quail. |
| Memory capture | Automatic and reviewable: saved without asking, with its source, editable and undoable. |
| Memory home | One shared memory. The cloud database is the home; terminal quail on the Mac syncs to it. |
| Code mode in the cloud | A workspace of cloned git repos on the server's volume. |

**Goal:** quail in a browser at the owner's domain, doing everything the terminal does that a browser can, backed by
one memory database that learns about the owner automatically and is shared by the web and the Mac.

**Architecture:** The existing desktop protocol (`src/desktop/protocol`) goes over a WebSocket. A new `SessionHub`
runs many conversations, keeps each one's event log so a tab can reconnect, and serves data methods for the pages
(sessions, memory, settings, projects). Slash commands move out of the Ink layer into `src/interaction/slash` so the
hub can run them. The browser client is React, bundled by esbuild, and reuses `src/interaction/reduce.ts` unchanged.
Memory becomes a journaled store (`memory_events`) with kinds, provenance, soft deletes, episodes and a synthesised
profile; the journal is also the sync format between the Mac and the cloud.

**Tech stack:** TypeScript, Node ≥ 22.13, `node:sqlite` + FTS5, `node:http`, zod, React 19 + react-dom, esbuild,
marked. Two new dependencies: `ws` (Node has no WebSocket server; a hand-written RFC 6455 parser on a shell-capable
endpoint is the wrong place to economise) and `@simplewebauthn/server` (WebAuthn needs CBOR/COSE parsing and
attestation checks; hand-rolling them is how auth breaks). Docker and Fly.io for hosting.

**Spec:** there is no separate spec document. The spec is the owner's request plus the decisions table above; the
existing seam is described in `docs/web-seam.md`, `docs/architecture.md` and `docs/desktop/helper.md`.

**Scope note:** this is four subsystems. Each phase below ships working software on its own and they run in order
A → B → C → D. Phase A is independent of the rest and improves the terminal on the day it lands.

## Global constraints

- Definition of done, per task: `npm run check` green; new behaviour has a test, written first and seen to fail; a
  Conventional Commit with a scope on the worktree branch. The lead owns CHANGELOG.md, README.md and PLAN.md.
- Tests never touch the real machine: fake servers in `test/fake-ollama.ts` / `test/fake-openai.ts`, temp
  directories, `vi.stubEnv` for every environment variable a code path reads. No test opens a real network socket
  beyond 127.0.0.1.
- **The cache prefix is sacred.** System prompt and tool schemas stay byte-identical across turns. Everything memory
  adds goes in the per-message `<context>` block. A change to request bytes needs a measurement in
  docs/performance.md (task A5 carries it).
- Local models stay the design constraint: no new tool for memory (the existing `memory` tool grows one action),
  flat schemas, forgiving parsing.
- Security-sensitive code fails closed: `src/web/**`, `src/desktop/hub.ts`, `src/workspace.ts` join the list in
  CLAUDE.md. An unreadable cookie, origin, path or frame is a refusal, never a default.
- `src/interaction/` and `src/desktop/` import no Ink, React or `src/ui` (`test/layering.test.ts`). The browser
  client in `web/` imports from `src/interaction/` and `src/desktop/protocol/` only.
- Directories come from `src/paths.ts` functions, read when called.
- User-facing text: plain English, sentence case, says what happened and what to do next, names the setting.
- Long prompt text is an array of lines joined with `'\n'`.
- A protocol frame added in `src/desktop/protocol/` gets a fixture under `test/fixtures/desktop/v1/frames/` and the
  matching Swift shape in `macos/QuailProtocol` (both sides test the same fixtures). Protocol goes to 1.1.
- CLAUDE.md says quail targets one Mac. The cloud engine is a second, deliberate target: Linux in a container, remote
  model. The lead updates CLAUDE.md, `docs/web-seam.md` and the "Intentionally left out" list in
  docs/architecture.md in the first commit of Phase B.

## Review focus

Each line names a condition no happy-path test covers; the test that pins it is in the task named.

1. **The tab goes away mid-turn** (closed, phone asleep, network drop, or a deploy restarts the machine). The turn
   keeps running, a waiting approval keeps waiting, and on reconnect the transcript is complete with no duplicated
   or missing blocks. After a machine restart the conversation is there up to its last save, with a notice. → B2
2. **Two tabs or devices on one conversation.** Both see every event; an approval is answered exactly once and the
   other tab shows it as answered, not as an error. → B2
3. **Model or tool output that is hostile markup** (`<script>`, `<img onerror>`, `[x](javascript:…)`, raw HTML in
   Markdown). It renders as inert text; nothing executes on a page that can run commands. → C2
4. **Automatic capture gets it wrong or sees a secret.** A token, key or password in the conversation is never
   stored; a wrong fact can be undone and the fact it replaced comes back. → A3
5. **The Mac is offline, or both sides changed the same memory.** Nothing is lost or duplicated; pushes are
   idempotent; the server's order wins and the loser is kept in history. → D2

---

## Phase A: a memory that knows the owner (terminal first)

New folder `src/memory/` (the current `src/memory.ts` becomes `src/memory/index.ts`, same exports). Storage goes in
`src/store/memory.ts` so `src/store/db.ts` (513 lines) doesn't grow; `db.ts` keeps `addMemory`, `deleteMemory`,
`allMemories`, `searchMemories`, `replaceMemory` as thin wrappers so existing callers and tests keep working.

### Task A1: journaled memory store

**Files:** create `src/store/memory.ts`, `test/memory-store.test.ts`; modify `src/store/db.ts` (schema, wrappers).

**Interfaces (produces):**

```ts
export type MemoryKind = 'identity' | 'preference' | 'relationship' | 'routine' | 'goal' | 'project' | 'fact';
export type MemorySource = 'user' | 'auto' | 'tool' | 'import';
export interface MemoryRecord {
  id: number; uid: string; text: string; kind: MemoryKind; source: MemorySource;
  sessionId: string | null; sensitive: boolean;
  status: 'active' | 'superseded' | 'deleted'; supersededBy: string | null;
  created: number; updated: number; lastUsed: number | null; uses: number;
}
export interface MemoryEvent {
  seq: number;            // local order
  uid: string;            // globally unique, makes applyEvent idempotent
  memoryUid: string;
  op: 'add' | 'edit' | 'supersede' | 'delete' | 'restore';
  at: number; origin: string;        // device name, see deviceName()
  record: MemoryRecord;              // the memory as it is after the op
  synced: boolean;
}
export function addRecord(input: { text: string; kind?: MemoryKind; source: MemorySource; sessionId?: string; sensitive?: boolean }): MemoryRecord;
export function editRecord(uid: string, text: string): MemoryRecord | undefined;
export function supersedeRecord(oldUid: string, input: Parameters<typeof addRecord>[0]): MemoryRecord;
export function forgetRecord(uid: string): boolean;        // soft delete
export function restoreRecord(uid: string): boolean;
export function activeRecords(limit?: number): MemoryRecord[];
export function recordHistory(memoryUid: string): MemoryEvent[];
export function undoLastEvent(origin: string): MemoryEvent | undefined;   // reverses this device's newest event
export function eventsAfter(seq: number, limit?: number): MemoryEvent[];
export function unsyncedEvents(): MemoryEvent[];
export function markSynced(uids: string[]): void;
export function applyEvent(e: MemoryEvent): 'applied' | 'duplicate';      // used by sync and import
export function markUsed(uids: string[]): void;
export function deviceName(): string;                                    // config device name, else hostname
```

Schema: `addColumn` the new columns onto `memories` (existing rows get a generated `uid`, `kind='fact'`,
`source='user'`, `status='active'`, and one `add` event each, so today's memories survive and sync later); new table
`memory_events`; FTS queries and `allMemories` filter `status='active'`. Every write runs in one transaction with its
event.

- [ ] Tests first, in `test/memory-store.test.ts`:
  - `adds a record and journals it`: one `add` event whose `record.text` equals the input.
  - `forget is a soft delete`: `forgetRecord` → not in `activeRecords()` or `searchMemories`, still in `recordHistory`; `restoreRecord` brings it back.
  - `supersede links old to new`: old has `status 'superseded'`, `supersededBy === new.uid`.
  - `undo reverses the newest event of this device`: add→undo leaves nothing active; supersede→undo reactivates the old record and deletes the new one.
  - `applyEvent is idempotent`: the same event twice → second returns `'duplicate'`, one row.
  - `existing rows are adopted`: a database created with the old schema and two memories opens with two active records, each with a uid and an `add` event.
- [ ] Run them, see them fail; implement; `npm run check`.
- [ ] Commit: `feat(memory): memories are journaled, with kinds, sources and soft deletes`.

### Task A2: kinds, sensitivity and people

**Files:** create `src/memory/classify.ts`, `test/memory-classify.test.ts`; modify `src/memory/index.ts`
(`saveMemory`), `src/store/memory.ts` (entities).

**Interfaces:** consumes A1. Produces:

```ts
export interface FactShape { kind: MemoryKind; sensitive: boolean; entities: { name: string; kind: 'person' | 'place' | 'organisation' | 'project' | 'pet' | 'thing' }[] }
export async function classifyFact(c: Config, text: string): Promise<FactShape>;   // completeFast + JSON schema; on any failure { kind: 'fact', sensitive: false, entities: [] }
export function linkEntities(memoryUid: string, entities: FactShape['entities']): void;
export function entitiesWithCounts(): { id: number; name: string; kind: string; memories: number }[];
export function recordsAbout(entityId: number): MemoryRecord[];
export async function saveMemory(c: Config, text: string, opts?: { source?: MemorySource; sessionId?: string }): Promise<MemoryRecord>;
```

`sensitive` is true for health, money, sexuality, religion, politics, legal trouble and precise home address. It
changes nothing about saving; it is shown as a badge and lets the owner filter. `saveMemory` now returns the record
(callers that used the numeric id read `.id`). Entities match case-insensitively on name.

- [ ] Tests (fake Ollama scripted replies): `classifies a preference`, `falls back to fact when the model returns junk`, `links a named person once across two memories` (`entitiesWithCounts()` has one "Pepper" with `memories: 2`), `saveMemory keeps duplicate and update behaviour` (existing `test/` memory cases pass with the new return type).
- [ ] Implement; check; commit `feat(memory): memories know what kind of fact they are and who they mention`.

### Task A3: automatic capture

**Files:** create `src/memory/capture.ts`, `test/memory-capture.test.ts`; modify `src/config.ts` +
`src/configfields.ts` (`memory.capture`), `src/ui/app.tsx` (drop the exit review when capture is `auto`),
`src/interaction/lifecycle.ts` (`exitSteps`), `src/desktop/host.ts` (call after `turn.ended`), `src/store/db.ts`
(`sessions.captured_upto`).

**Interfaces:**

```ts
export function looksSecret(text: string): boolean;     // reuses the secret detectors behind src/agent/egress.ts
export async function captureFromSession(c: Config, s: Session): Promise<MemoryRecord[]>;
export function scheduleCapture(c: Config, s: Session, onSaved: (saved: MemoryRecord[]) => void): void;  // debounced 20 s after a turn ends, never while a turn runs; cancelled by a new turn
```

Config key `memory.capture = "auto" | "ask" | "off"`, default `"auto"`. `ask` keeps today's exit review. Capture
reads only messages after `captured_upto`, uses `suggestPrompt` (moved here, cap raised from 5 to 8 facts), skips
harness messages, drops any fact where `looksSecret` is true, saves with `source: 'auto'` and the session id, and
advances the cursor even when nothing was saved. It runs in every mode (today only chat is offered). The front end
shows a notice: `Remembered 2 things about you. /memory undo takes them back.` The notice is display only and never
enters `session.messages`.

- [ ] Tests:
  - `captures new facts once`: two calls on the same session → the second saves nothing and makes no model call.
  - `never stores a secret` (Review focus 4): the scripted model returns `"Their API key is sk-live-…"` → not saved.
  - `a wrong capture is undone` (Review focus 4): capture supersedes "Lives in Porto." with "Lives in Lisbon."; `undoLastEvent` → Porto active again, Lisbon gone.
  - `off saves nothing`, `ask keeps the exit review` (`exitSteps` still returns `offerMemories: true`).
  - `does not run while a turn is in flight`: `scheduleCapture` then a new turn → callback never fires for the cancelled run.
- [ ] Implement; check; commit `feat(memory): quail remembers what it learns without asking, and says so`.

### Task A4: episodes (what we talked about)

**Files:** create `src/memory/episodes.ts`, `test/memory-episodes.test.ts`; modify `src/store/memory.ts`,
`src/tools/personal.ts` (`memory` tool search), `src/memory/capture.ts` (call it).

**Interfaces:**

```ts
export interface Episode { sessionId: string; title: string; summary: string; topics: string[]; mode: string; cwd: string; at: number }
export async function summariseEpisode(c: Config, s: Session): Promise<Episode | undefined>;  // undefined under 3 user turns
export function searchEpisodes(q: string, limit?: number): Episode[];                        // FTS over title, summary, topics
export function recentEpisodes(limit?: number): Episode[];
```

One row per session, replaced when the session grows. The summary is 2–4 sentences from the fast model, written
about what the owner wanted and what was decided, with the same no-secrets rule. The `memory` tool's `search` action
appends up to 3 matching episodes under `Past conversations:` (id prefix, date, title, summary). No new tool and no
new tool parameter, so the frozen schema changes only in its description text.

- [ ] Tests: `summarises a session of three turns`, `skips a one-line session`, `search finds an episode by topic word`, `memory search lists past conversations after the facts`.
- [ ] Implement; check; commit `feat(memory): quail can recall earlier conversations by what they were about`.

### Task A5: the profile, and memory in every mode

**Files:** create `src/memory/profile.ts`, `test/memory-profile.test.ts`; modify `src/modes/index.ts`
(`chatContext`, the code/ask context), `src/memory/index.ts` (`memoriesForPrompt`), docs/performance.md.

**Interfaces:**

```ts
export const PROFILE_SECTIONS = ['identity', 'work', 'preferences', 'people', 'routines', 'goals'] as const;
export interface Profile { sections: Record<(typeof PROFILE_SECTIONS)[number], string>; builtAt: number; fromEvents: number }
export async function rebuildProfile(c: Config): Promise<Profile>;      // fast model, one call, JSON by section
export function profileIsStale(): boolean;                              // 5+ memory events since builtAt
export function storedProfile(): Profile | undefined;
export function profileForPrompt(mode: Mode): string;                   // chat: all sections, ≤ 1500 chars; code and ask: identity + work + preferences, ≤ 400 chars
```

`scheduleCapture` rebuilds the profile when it is stale. Chat context becomes: time, `About the user:` (profile),
`Relevant memories:` (the existing 12 relevant + 8 recent, with `markUsed`), todos. Code and ask context gain the
400-character `About the user:` block. With no profile yet, chat falls back to today's list and code/ask add
nothing.

- [ ] Tests: `builds six sections from memories`, `caps the code-mode block at 400 characters`, `chat context carries the profile and relevant memories`, `code context is unchanged when there is no profile`, and in `test/agent.test.ts` style: `each request still extends the one before with a profile present`.
- [ ] Measure: `quail bench verify` and one live task run before and after; add the prefill delta to docs/performance.md under "48 GB Mac". If code-mode prefill rises by more than 2%, drop the block from code mode and keep it in ask.
- [ ] Implement; check; commit `feat(memory): a short profile of you rides with every conversation`.

### Task A6: the memory commands

**Files:** modify `src/ui/slash/session.ts` (`cmdMemory`), `src/interaction/commands.ts`, `src/cli/memory.ts`;
create `test/memory-commands.test.ts`; run `npm run parity`.

`/memory` (list by kind), `/memory search <text>`, `/memory edit <id> <text>`, `/memory forget <id>`,
`/memory undo`, `/memory history <id>`, `/memory profile` (`rebuild` to refresh), `/memory people`.
`quail memory export [path]` writes the journal as JSON lines; `quail memory import <path>` applies it with
`applyEvent` (idempotent, so importing twice is safe).

- [ ] Tests: one per subcommand's output, `export then import into an empty database gives the same active records`, `import twice changes nothing`.
- [ ] Implement; check; commit `feat(memory): review, correct, undo and export what quail remembers`.

---

## Phase B: the gateway (protocol over WebSocket, signed in)

### Task B1: slash commands leave the Ink layer

**Files:** create `src/interaction/slash/{host,general,history,model,session,index}.ts`; shrink
`src/ui/slash.ts` and `src/ui/slash/context.ts` to an adapter; `test/slash-neutral.test.ts`; extend
`test/layering.test.ts`.

**Interfaces (produces):**

```ts
export interface CommandHost {
  session(): Session; busy(): boolean;
  say(markdown: string): void;
  notice(text: string): void;
  pick(p: { title: string; items: { label: string; value: string; hint?: string }[] }): Promise<string | undefined>;
  confirm(p: { title: string; body: string; choices: { label: string; value: string }[] }): Promise<string | undefined>;
  open(surface: 'settings' | 'models' | 'connect', arg?: string): void;
  replaceSession(next: Session): void;
  resetTranscript(): void;
  submit(text: string): Promise<void>;
  setAuto(on: boolean): void; setPlanMode(on: boolean): void;
  copy(text: string): void;
  save(name: string, text: string): void;      // /export: a file in the terminal, a download in the browser
  leave(): Promise<void>;
}
export async function runCommand(host: CommandHost, line: string): Promise<'ran' | 'unknown' | 'busy'>;
```

Every handler in `src/ui/slash/*.ts` moves to `src/interaction/slash/` and takes a `CommandHost`. The Ink app
implements `CommandHost` over its existing `SlashHost` members (`setPicker` → `pick`, `setConflict` → `confirm`,
`openSettings`/`openModelBrowser`/`setConnect` → `open`). Two commits: output-only commands first (`/help`,
`/context`, `/perf`, `/jobs`, `/mcp`, `/agents`, `/permissions`, `/doctor`, `/todos`, `/memory`, `/config`, `/web`,
`/say`, `/copy`, `/export`, `/output`), then the ones that change the session (`/model`, `/connect`, `/heavy`,
`/think`, `/auto`, `/plan`, `/code`, `/chat`, `/resume`, `/rename`, `/retry`, `/rewind`, `/undo`, `/diff`,
`/clear`, `/compact`, `/trust`, `/exit`). The existing slash tests are the regression suite and must pass unchanged.

- [ ] Tests: `runs /help against a recording host` (one `say`), `/rewind asks through confirm before writing`, `/model with no argument opens a pick and applies the choice`, `a command that waits for idle returns busy while a turn runs`, layering: `src/interaction/slash imports no Ink, React or src/ui`.
- [ ] Implement in the two commits; check each; `refactor(commands): slash commands run without the terminal UI`.

### Task B2: the session hub

**Files:** create `src/desktop/hub.ts`, `test/desktop-hub.test.ts`; modify `src/desktop/host.ts` (accept a
`CommandHost` factory; implement `command.invoke` and `queue.recall`), `src/desktop/protocol/{intents,events,version}.ts`,
fixtures, Swift shapes.

**Interfaces:**

```ts
export interface HubOptions { config: Config; roots: string[]; eventBuffer?: number /* default 5000 frames per session */ }
export class SessionHub {
  constructor(o: HubOptions);
  attach(client: { send(frame: Frame): void }): { handle(frame: RequestFrame): Promise<void>; detach(): void };
  closeAll(): Promise<void>;
}
```

New methods (protocol 1.1, capability `hub`): `session.attach { sessionId, afterSeq }` → replies with the snapshot
and then resends buffered frames with `seq > afterSeq` (if the buffer no longer reaches back, it replies
`{ reset: true }` and replays from the saved session with `replayFrames`); `session.live {}` → conversations
running in this hub; `prompt.answer { sessionId, promptId, value }`. New controller events: `prompt.requested
{ promptId, kind: 'pick' | 'confirm', title, body?, items }`, `prompt.closed`, `command.output { markdown }`,
`client.effect { effect: 'copy' | 'save' | 'open', … }`. The hub owns one `SessionHost` per open conversation and
fans each host's frames out to every attached client. A session's `cwd` must be inside one of `roots` after
`realpathSync` (`isInside` from `src/tools/fs.ts`), as `sessionCwd` does in `src/server.ts`. A conversation idle
with no clients for 30 minutes is saved and closed. Turns keep running with no client attached.

- [ ] Tests:
  - `a turn survives its client leaving` (Review focus 1): submit, detach mid-stream, attach a new client with `afterSeq` = last seen → frames resume at `afterSeq + 1`, the final transcript (folded with `reduce`) equals an uninterrupted run's.
  - `a waiting approval is still waiting after reconnect` (1): snapshot lists it; answering it runs the tool.
  - `attach after the buffer rolled over resets and replays` (1).
  - `two clients see the same frames, and an approval is answered once` (2): the second `decision.answer` gets the broker's "already answered" error; both clients receive `approval.answered`.
  - `command.invoke runs /context and emits command.output`; `/model` with no argument emits `prompt.requested`, and `prompt.answer` applies it.
  - `a cwd outside the roots is refused`, including through a symlink.
  - Protocol fixtures decode on both sides (TypeScript here; `swift test --package-path macos/QuailProtocol` in the lead's verification, needs Xcode).
- [ ] Implement; check; commit `feat(desktop): one engine process serves many conversations and reconnecting clients`.

### Task B3: data methods for the pages

**Files:** create `src/desktop/data.ts`, `test/desktop-data.test.ts`; modify protocol intents + fixtures + Swift.

Methods, each a strict zod schema, each a thin call into an existing function:

| Method | Calls |
|---|---|
| `sessions.list { mode?, query?, limit? }`, `sessions.rename`, `sessions.delete` | `listSessions`, `searchSessions`, `renameSession`, `deleteSessions` in `src/store/db.ts` |
| `memory.list { kind?, query?, entity? }`, `memory.edit`, `memory.forget`, `memory.restore`, `memory.undo`, `memory.history`, `memory.people`, `memory.profile { rebuild? }`, `memory.add`, `episodes.list { query? }` | Phase A |
| `config.fields {}`, `config.set { key, value }` | `CONFIG_FIELDS` in `src/configfields.ts`, `src/configedit.ts` |
| `doctor.run {}`, `stats.get { days? }`, `models.list {}` | `src/doctor.ts`, `src/cli/stats.ts`'s data function, `src/llm/client.ts` |
| `files.complete { sessionId, prefix }` | the @-mention completion in `src/ui/mentionpaths.ts`, moved to `src/interaction/` |

`config.set` refuses keys that only the machine's operator may set (`local.*`, `sandbox`, anything `CONFIG_FIELDS`
marks as not editable in a session). `sessions.delete` and `memory.forget` are plain requests: the browser asks the
owner to confirm before sending.

- [ ] Tests: one round trip per method against a temp database; `config.set refuses local.models`; `memory.undo restores the superseded fact`; `files.complete never returns a path outside the session's cwd`.
- [ ] Implement; check; commit `feat(desktop): sessions, memory, settings and diagnostics over the protocol`.

### Task B4: the cloud workspace

**Files:** create `src/workspace.ts`, `test/workspace.test.ts`; add methods `projects.list`, `projects.clone
{ url, name? }`, `projects.remove { name }` to `src/desktop/data.ts`; `src/paths.ts` gains `projectsDir()`
(`QUAIL_PROJECTS_DIR`, else `<data>/projects`).

```ts
export function projectName(url: string, wanted?: string): string | undefined;   // [a-z0-9._-]{1,64}, no leading dot; undefined = refuse
export async function cloneProject(url: string, name?: string, signal?: AbortSignal): Promise<{ name: string; path: string }>;
export function listProjects(): { name: string; path: string; branch: string; dirty: boolean; updated: number }[];
export async function removeProject(name: string): Promise<boolean>;
```

Only `https://` URLs are cloned (`git clone --` with the URL as an argument, never through a shell). Git reads the
GitHub token from a credential helper configured in the image, so the token is never in a URL, a remote or the
model's context. `removeProject` refuses a project with a running conversation.

- [ ] Tests (a local bare repo served from a temp dir, with `file://` allowed by a test-only option): `clones and lists`, `refuses ssh, file and option-looking URLs` (`--upload-pack=…`), `refuses names with slashes or dots that climb`, `remove refuses a path that resolves outside projectsDir`.
- [ ] Implement; check; commit `feat(workspace): clone repositories onto the server to work on them`.

### Task B5: passkey sign-in

**Files:** create `src/web/auth.ts`, `src/web/passkeys.ts` (store), `src/cli/web.ts` (`quail web enroll`),
`test/web-auth.test.ts`.

```ts
export interface AuthOptions { origin: string /* https://quail.fly */; rpId: string /* quail.fly */ }
export function enrolmentLink(o: AuthOptions): string;                         // one-time, 10 minutes, printed by `quail web enroll`
export async function handleAuth(req: IncomingMessage, res: ServerResponse, o: AuthOptions): Promise<boolean>;  // routes /auth/*; true when it answered
export function principalOf(req: IncomingMessage): { device: string } | undefined;   // from the session cookie, else a device bearer token
```

Routes: `POST /auth/register/options|verify` (needs the enrolment token), `POST /auth/login/options|verify`,
`POST /auth/logout`. The cookie is `__Host-quail`, `HttpOnly; Secure; SameSite=Strict; Path=/`, an opaque id whose
SHA-256 is stored in `web_sessions` with a 30-day sliding expiry. Registration is closed unless a live enrolment
token is presented, so the first passkey and every later device need the CLI (`fly ssh console -C "quail web
enroll"`). Login attempts are limited to 10 per minute per address. Every auth route checks `Origin === o.origin`.
The browser side uses `PublicKeyCredential.parseCreationOptionsFromJSON` / `parseRequestOptionsFromJSON`, no client
library.

- [ ] Tests (WebAuthn responses generated in-test with `node:crypto` P-256 keys): `registers with a live enrolment token`, `refuses registration without one, with a spent one and with an expired one`, `logs in and sets a __Host- cookie`, `refuses a replayed assertion (counter or challenge reuse)`, `refuses a wrong origin`, `an expired or unknown cookie is nobody`, `the eleventh attempt in a minute is 429`.
- [ ] Implement; check; commit `feat(web): sign in with a passkey` (body names `@simplewebauthn/server` and why).

### Task B6: the web server

**Files:** create `src/web/server.ts`, `src/web/wschannel.ts`, `test/web-server.test.ts`; modify `src/cli/web.ts`
(`quail web [--port] [--origin]`), `src/cli/commands.ts`, `src/config.ts` + `src/configfields.ts` (`[web] origin`,
`port`), `scripts/build.mjs`.

```ts
export interface WebOptions { port?: number; host?: string /* default 127.0.0.1; 0.0.0.0 only in the container */; origin: string; staticDir: string; hub: SessionHub }
export function startWebServer(config: Config, o: WebOptions): Promise<Server>;
```

`GET /health` (no auth, as `src/server.ts`), `/auth/*` (B5), static files from `dist/web` for signed-in and
signed-out alike (the bundle holds no secrets), and `GET /ws` upgraded with `ws` only when `principalOf(req)` is
someone and `Origin === o.origin`. Each socket is one hub client: the first message must be `hello`; messages are
decoded with `decodeFrame` (so the 1 MiB limit and strict schemas apply); a socket that sends 5 invalid frames is
closed. Responses carry `Content-Security-Policy: default-src 'self'; connect-src 'self'; img-src 'self' data:
blob:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, and HSTS. Reuse `refuse`'s Host check from `src/server.ts` with `o.origin`'s host.

- [ ] Tests (real server on 127.0.0.1:0, `ws` client): `upgrade without a cookie is 401`, `upgrade from another Origin is 403`, `a signed-in socket gets ready after hello and can open a session and run a turn against fake-openai`, `an oversized or malformed frame gets an error reply and five close the socket`, `static files never serve a path outside staticDir` (`/../config.toml`, encoded variants), `every response has the CSP header`.
- [ ] Implement; check; commit `feat(web): quail web serves the protocol to a signed-in browser`.

---

## Phase C: the browser client

Source in `web/` (TypeScript + React), bundled by `scripts/build.mjs` into `dist/web/` (`index.html`, `app.js`,
`app.css`, `manifest.webmanifest`, icons). Pure logic lives in `.ts` files beside the components so vitest calls it
directly; components are tested with `react-dom/server`'s `renderToStaticMarkup` (already a dev dependency), so no
DOM library is added. The implementer of C2–C4 loads the `frontend-design` skill first: the look should read as
quail's (the terminal's accent colours from `src/style.ts`), not as a stock chat app.

### Task C1: connection and store

**Files:** `web/src/connection.ts`, `web/src/store.ts`, `web/src/main.tsx`, `web/index.html`,
`test/web-connection.test.ts`, `scripts/build.mjs`, `test/build-all.test.ts`.

```ts
export class Connection {
  constructor(o: { url: string; socket?: (url: string) => WebSocketLike });
  request<M extends Method>(method: M, params: MethodParams<M>): Promise<Record<string, unknown>>;
  onEvent(fn: (frame: EventFrame) => void): () => void;
  onState(fn: (s: 'connecting' | 'ready' | 'offline' | 'signedOut') => void): () => void;
}
export interface ConversationState { transcript: TranscriptState; status: StatusLine; pending: PendingDecision[]; prompt?: PromptRequest; queue: string[]; lastSeq: number }
export function applyFrame(s: ConversationState, f: EventFrame): ConversationState;   // wraps reduce() from src/interaction/reduce.ts
```

Reconnects with backoff (1 s doubling to 30 s), then `session.attach` with `lastSeq` for every open conversation.
A reply of `{ reset: true }` clears that conversation's state before the replay. A 401 on upgrade moves to
`signedOut`.

- [ ] Tests (in-process `SessionHub` behind a fake socket pair): `request resolves with its reply and rejects on an error reply`, `reconnect resumes without duplicate blocks` (Review focus 1, client side), `reset clears and rebuilds`, `the golden transcripts in test/fixtures/desktop/v1/transcripts fold to the same blocks through applyFrame`.
- [ ] Implement; check; commit `feat(web): the browser client connects, reconnects and folds the transcript`.

### Task C2: the conversation

**Files:** `web/src/views/{Conversation,Transcript,Composer,StatusBar}.tsx`, `web/src/markdown.tsx`,
`web/src/composer.ts`, `test/web-markdown.test.ts`, `test/web-composer.test.ts`.

```ts
export function renderMarkdown(text: string): ReactNode;     // marked.lexer tokens → React elements; never dangerouslySetInnerHTML
export function safeHref(href: string): string | undefined;  // http, https and mailto only
export function composerKey(e: { key: string; shiftKey: boolean; composing: boolean }, state: ComposerState): ComposerAction;
```

Every block kind in `src/interaction/blocks.ts` has a component. Tool runs group into one card, one line per call,
as the Mac app does. The transcript follows new output only while the reader is at the end, with "Jump to latest".
Composer: Enter sends, Shift+Enter is a newline, Enter during IME composition does nothing; `/` opens the command
list from `command.list`; `@` completes paths with `files.complete`; a message sent while a turn runs is queued
(`queue.updated`, `queue.recall` on Up); images attach by paste, drop or picker and go in `turn.submit`'s `images`.
Stop interrupts. The status bar shows mode, model, auto, plan mode and context use.

- [ ] Tests:
  - `hostile markup is inert` (Review focus 3): for each of `<script>alert(1)</script>`, `<img src=x onerror=alert(1)>`, `[x](javascript:alert(1))`, `<a href="data:text/html,…">`, raw HTML blocks → the static markup contains no `<script`, no `on*=` attribute and no `javascript:` or `data:` href; the text is shown escaped.
  - `renders headings, lists, tables, code fences and links`.
  - `enter sends, shift+enter adds a line, enter while composing does nothing`, `a slash opens the command list`, `sending while busy queues`.
  - `each block kind renders` (one fixture per kind).
- [ ] Implement; check; commit `feat(web): read and write a conversation in the browser`.

### Task C3: approvals, prompts and attention

**Files:** `web/src/views/{ApprovalCard,PromptDialog}.tsx`, `web/src/approval.ts`, `web/src/attention.ts`,
`test/web-approval.test.ts`.

The card shows the tool, label, risk, reason, rule and the diff or command preview, and exactly the `choices` the
frame offers (labels from `src/interaction/approvals.ts`). Declining is on the left, allowing on the right.
**Enter never allows**: Cmd/Ctrl+Enter allows once, Escape declines. "Edit command…" sends `{ edit }`; "Decline
with feedback…" sends `{ feedback }`. The auto switch is disabled while an approval waits. `prompt.requested`
renders a list or a confirm dialog and answers with `prompt.answer`. When the tab is hidden, an approval, a
finished reply slower than `notifyAfter`, or an error raises a Web Notification that names the project only (never
the file or command) and the tab title shows the count waiting.

- [ ] Tests: `offers only the choices in the frame`, `enter alone sends nothing; ctrl+enter sends yes; escape sends no`, `an approval answered in another tab shows as answered` (Review focus 2, client side), `the notification text holds the project name and nothing from the label or preview`.
- [ ] Implement; check; commit `feat(web): approve, decline and edit from the browser`.

### Task C4: the pages

**Files:** `web/src/views/{Home,Sessions,Projects,Memory,Settings,Health,SignIn}.tsx`, `web/src/router.ts`,
`test/web-pages.test.ts`.

- **Home:** start a conversation (mode, project or plain chat), recent conversations, conversations running now.
- **Sessions:** list, search, resume (`session.open { resume }`), rename, delete (with confirm).
- **Projects:** clone by URL, list with branch and dirty state, open in code mode, remove.
- **Memory:** the profile on top (with Rebuild); facts grouped by kind with source, date, the conversation they came
  from (a link) and a sensitive badge; search; edit in place; forget; **Undo** for the newest change; a fact's
  history; People; Past conversations (episodes); Add a fact; Export.
- **Settings:** generated from `config.fields` (same labels and help as `/settings`), with machine-only keys shown
  read-only; passkeys and signed-in devices with revoke.
- **Health:** `doctor.run` and `stats.get`.
- **Sign in / Enrol:** the passkey ceremony; the enrol page works only with a live link.

Works at phone width (single column, composer pinned to the bottom) and installs as a PWA.

- [ ] Tests: `routes parse and build` (`/c/:id`, `/memory`, `/projects`, …), `the memory page groups by kind and shows the source conversation`, `settings shows a machine-only key as read-only`, `sessions search sends the query and renders the hits`.
- [ ] Implement; check; commit `feat(web): sessions, projects, memory, settings and health pages`.

### Task C5: the parity ledger

**Files:** modify `test/parity/inventory.ts`, `test/parity-inventory.test.ts`; create `docs/web/browser-contract.md`,
`test/web-contract.test.ts`; run `npm run parity`.

Every inventory id gains a `web` field: `native` (with the place in the web app and the test that covers it),
`engine-only`, or `not-in-browser` (with the reason). "Complete feature parity" is this test: it fails while any id
is unmapped. `docs/web/browser-contract.md` lists every `not-in-browser` id, why, and what to do instead, in the
style of `docs/desktop/terminal-only.md`. Expected entries: the local llama-server and model downloads (`pull`,
`local.*`, `warmup`), macOS tools (screen control, Reminders and Calendar, `say`, voice input, the sandbox),
`shell-init`, `bench`, `eval`, `--inline`, piping and exit codes, terminal theme and mouse settings. Anything else
that turns out unmapped is built, not listed.

- [ ] Tests: `no inventory id is unmapped for the web`, `every not-in-browser id appears in browser-contract.md exactly once`.
- [ ] Fill the ledger; build what it exposes as missing; check; commit `docs(web): every feature is in the browser or says why not`.

---

## Phase D: the cloud, and one memory

### Task D1: the container and the cloud profile

**Files:** create `Dockerfile`, `.dockerignore`, `fly.toml`, `docs/web/deploy.md`, `scripts/cloud-entry.mjs`,
`test/cloud-profile.test.ts`; modify `src/doctor/system.ts`, `src/startup.ts` (`autoModeWarning`), `.github/workflows/ci.yml`
(build the image).

Image: `node:22-slim` plus `git`, `ripgrep`, `ca-certificates`; a non-root user `quail`; `npm ci --omit=dev`; the
built `dist/`. Only `/data` (the Fly volume) is writable: `QUAIL_CONFIG_DIR=/data/config`,
`QUAIL_DATA_DIR=/data/share`, `QUAIL_PROJECTS_DIR=/data/projects`, `HOME=/data/home`. The entry script writes a
config on first boot (every mode's model an `openrouter/…` id from `QUAIL_CLOUD_MODEL`, `local.start = false`,
`startOllama = false`, `sandbox = false`, `memory.capture = "auto"`), then runs `quail web --host 0.0.0.0 --port
8080 --origin $QUAIL_WEB_ORIGIN`. `fly.toml`: one machine (shared-cpu-2x, 2 GB), `auto_stop_machines = "off"`,
`min_machines_running = 1`, the volume mounted at `/data`, an HTTP check on `/health`, `force_https`. On SIGTERM
the server calls `hub.closeAll()` so a deploy saves every conversation (the Review focus 1 restart case).

On Linux there is no `sandbox-exec`, so the container is the boundary. `autoModeWarning` says so in the cloud
(`Auto mode runs commands without the macOS sandbox here: the container limits them to /data.`) and `quail doctor`
reports the cloud profile (model reachable, volume writable and its free space, origin set, at least one passkey).

- [ ] Tests: `the first-boot config routes every mode to the cloud model and starts no local server`, `doctor reports a missing passkey and a missing origin`, `SIGTERM saves a running conversation before exit` (child process, fake-openai), `autoModeWarning names the container on linux`.
- [ ] Implement; `docker build .` passes in CI; check; commit `feat(cloud): a container image that runs quail web on Fly.io`.

### Task D2: one memory, synced

**Files:** create `src/memory/sync.ts`, `src/web/api.ts` (routes), `src/cli/remote.ts` (`quail remote login|status|logout`),
`test/memory-sync.test.ts`; modify `src/web/auth.ts` (device tokens), `src/config.ts` (`[memory] remote`),
`src/interactive.tsx` and `src/memory/capture.ts` (sync at start and after capture).

```ts
export async function syncMemory(c: Config): Promise<{ pushed: number; pulled: number } | { offline: true }>;
// server routes, bearer device token or cookie:
//   POST /api/memory/events   { events: MemoryEvent[] } → { accepted: string[], duplicates: string[] }
//   GET  /api/memory/events?after=<serverSeq>&limit=500 → { events: MemoryEvent[], next: number }
//   GET  /api/memory/profile → Profile
```

The cloud is home: it assigns the order. The Mac pushes its `unsyncedEvents()` (idempotent by event uid), marks
them synced, then pulls everything after its cursor and applies it with `applyEvent`. Two edits of one memory
resolve by the server's order: the later event's record wins and the earlier stays in `recordHistory`. Episodes
sync the same way; the profile is pulled, not rebuilt, on the Mac. `quail remote login <origin>` prints a link; the
owner approves the device in the signed-in web app, and a device token lands in `credentials.json` (0600), stored
on the server as a hash and revocable in Settings. Sync runs at terminal start, after each capture and on
`/memory sync`; it never blocks a turn and a failure is one quiet notice. With `memory.remote` unset nothing
changes: memory stays local.

- [ ] Tests (two temp databases and an in-process server):
  - `a fact saved on the Mac appears on the server and the reverse`.
  - `offline changes queue and arrive later, once` (Review focus 5): three saves with the server down → `{ offline: true }`, nothing lost; server up → `pushed: 3`; a second sync → `pushed: 0`, no duplicates.
  - `a push interrupted after the server accepted is safe to repeat` (5).
  - `both sides edited the same memory` (5): the server-later text is active on both; the other is in history on both.
  - `a forget on one side forgets on the other, and undo restores on both`.
  - `a revoked device token is refused and sync reports sign-in is needed`.
- [ ] Implement; check; commit `feat(memory): the Mac and the web share one memory`.

### Task D3: go live

Outward-facing and billed, so the lead runs each step with the owner's confirmation, following `docs/web/deploy.md`:

- [ ] **Confirm the address.** I could not confirm `.fly` as a public domain ending. `dig NS quail.fly` must return the owner's DNS host. If it doesn't, stop and ask for the exact domain; nothing else in the plan depends on the name (`web.origin`).
- [ ] `fly launch --no-deploy` (region nearest the owner), `fly volumes create quail_data --size 10`.
- [ ] `fly secrets set OPENROUTER_API_KEY=… GITHUB_TOKEN=… QUAIL_WEB_ORIGIN=https://<domain> QUAIL_CLOUD_MODEL=…`. The GitHub token is fine-grained: contents read/write on the chosen repositories only. The owner picks the model; check it against `quail bench` remote results before settling.
- [ ] `fly deploy`; `fly certs add <domain>`; add the A and AAAA records Fly prints; wait for the certificate.
- [ ] `fly ssh console -C "quail web enroll"`; open the link; register the passkey on the Mac and again on the phone.
- [ ] On the Mac: `quail remote login https://<domain>`, then `/memory sync`: today's memories arrive in the cloud.
- [ ] Turn on daily volume snapshots (`fly volumes update --snapshot-retention 14`). The Mac's synced copy is the second backup of memory.
- [ ] The lead updates README.md (web, memory, remote, deploy), CHANGELOG.md, PLAN.md, CLAUDE.md and `docs/web-seam.md`.

## Risks the owner should know

- **Memory leaves the Mac.** The cloud engine sends conversations, the profile and recalled memories to OpenRouter's
  model provider. That follows from running the engine in the cloud; the `sensitive` badge exists so those facts can
  be reviewed or forgotten.
- **A public page that runs commands.** The exposure is the passkey, the `__Host-` cookie, the Origin check and the
  CSP. The container limits damage to `/data` and the GitHub token's repositories. Auto mode in the cloud has no
  per-command sandbox.
- **Cloud quality differs from the Mac.** Prompts and tool surfaces are tuned for Ornith; a remote model may behave
  differently, and the cache-reuse numbers in docs/performance.md don't apply to OpenRouter.

## Verification

1. `npm run check` on `main` after every cherry-pick; `swift test --package-path macos/QuailProtocol` after B2 and B3.
2. Phase A, live on the Mac: chat in the terminal, mention three facts, wait 20 s → the notice appears; `/memory`
   lists them with kinds; `/memory undo`; start a code-mode session and confirm `About the user:` is in the context
   (`/context`); `quail bench verify` passes.
3. Phase B and C, local: `quail web --origin http://localhost:4318` with a test passkey; drive it with the Chrome
   tools: sign in, run a chat turn, run a code turn in a cloned project and approve an edit, close the tab mid-turn
   and reopen (transcript complete), open a second tab and answer an approval once, try every slash command from the
   list, paste the hostile-markup samples and confirm nothing runs (console clean).
4. Phase D, deployed: `curl https://<domain>/health`; sign in from the Mac and the phone; `fly deploy` during a
   running turn and confirm the conversation is saved; save a fact in the terminal and see it on the web Memory page,
   and the reverse; turn Wi-Fi off, save a fact, turn it on, `/memory sync`.
5. `npm run parity`: no id unmapped for the web.
