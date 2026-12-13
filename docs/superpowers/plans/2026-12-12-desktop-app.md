# Quail desktop app on Electron: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan
> task-by-task. CLAUDE.md fixes the method: the lead dispatches one task per implementer in a worktree, a reviewer
> reads the diff against the task and CLAUDE.md, the lead cherry-picks onto `main` and runs `npm run check` there.
> Implementers leave CHANGELOG.md, README.md and PLAN.md to the lead and propose a CHANGELOG line in their report.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Quail desktop app (Electron) that runs quail's engine on this computer and shows quail web's pages,
replacing the SwiftUI Mac app.

**Architecture:** The Electron main process owns windows, menus, the Dock and notifications. One utility process runs
a `SessionHub` with operator trust and the owner's home folder as its root. Each window loads the existing web client
from a `quail://app` scheme and speaks the desktop protocol to the engine over a MessagePort; nothing listens on the
network. A read-only hub observer feeds attention (approvals, running turns) to the main process, so closing a window
never stops work and the badge, notifications and Quit's question still cover it.

**Tech stack:** TypeScript, Electron (new dev dependency), `@electron/packager` (new dev dependency), esbuild, React
19 (existing web client), `node:sqlite`, vitest.

**Spec:** docs/superpowers/specs/2026-12-12-desktop-app-design.md. Read it with this plan.

## Global constraints

- CLAUDE.md's definition of done applies to every task: `npm run check` green; a test written first and seen to
  fail; Conventional Commits with a scope (`feat(desktop): …`) and a body that says why; new dependencies named with
  their reason in the commit body.
- quail has one user on one 48 GB Apple-silicon Mac. Only the Mac build is built and checked. Code outside a
  `process.platform` check makes no Mac-only call; menus use Electron roles.
- The cache prefix is sacred: no task changes a system prompt or a tool schema.
- Fail-closed files (`src/desktop/hub.ts`, `src/desktop/data.ts`, `src/web/**`, `src/tools/*`, `src/workspace.ts`):
  when a path, frame or request can't be analysed, refuse. Reviewers read changes there as security changes.
- Nothing listens on a network port. The page reaches the engine only through a MessagePort the main process gives
  its own windows.
- Operator trust is set by the transport (`attach(out, { operator: true })`), never by anything a frame says. The
  WebSocket transport never sets it.
- The browser client imports only `src/interaction`, `src/desktop/protocol` and `src/art` (test/web-build.test.ts);
  `src/interaction` imports no React or Ink (test/layering.test.ts). Nothing in `src/` imports `electron/`.
- Tests use temp HOME and data folders (test/setup.ts), the fake servers in `test/fake-ollama.ts` and
  `test/fake-openai.ts`, and `vi.stubEnv` for every environment variable read. Electron itself never runs in
  `npm run check`.
- User-facing text: plain English, sentence case, says what happened and what to do next, names the setting.
- Notifications name the folder only, never a file, a command or the model's words (as `notificationFor` does now).
- Engine shutdown waits at most 5 seconds, as the stdio helper does.
- Login-shell environment read times out after 5 seconds.

## Review focus

The inputs and failures most likely to bite the owner that the spec implies but doesn't spell out. Each has a test in
the task named.

1. **Continue on a folder whose latest conversation is already running** (in another window, or with no window): it
   must join the running conversation, not start a second engine on the same session that overwrites its save. Test
   in Task 2.
2. **The engine crashes or exits at once on startup** (a broken config.toml): the badge and running count clear, the
   windows say the engine stopped and why, and restarts back off instead of looping. Tests in Tasks 7 and 10.
3. **A login shell that prints noise or hangs** (a banner, `echo` in ~/.zshrc, a prompt waiting for input, values with
   newlines or `=`): only the marked block is parsed, and a hang falls back after 5 seconds. Test in Task 8.
4. **A link in the model's output or a page** that is `file:`, `javascript:`, another `quail://` host, or `http(s)`:
   only `http`, `https` and `mailto` leave the app, to the default browser; nothing else navigates a window. Test in
   Task 10.
5. **One conversation shown in two windows:** an approval is counted once for the badge, and answering it in one
   window clears it in both. Test in Task 3.

---

## Order and waves

Tasks that touch disjoint files may run in parallel; the lead decides each wave from the Files blocks. The expected
order:

- Wave 1: Task 1 (spike), Task 2 then 3 then 4 (all in the hub and host, one after another), Task 6, Task 7, Task 8.
- Then Task 5 (needs 2), Task 9 (needs 3, 4, 5), Task 10 (needs 1, 6, 8, 9), Task 11 (needs 10), Task 12 (needs 11),
  Task 13 (needs 7, 10), Task 14 (needs everything before it).
- Task 15 starts only when the owner says the new app has replaced the Mac app for them.

**Decision gate after Task 1.** If `node:sqlite` or tree-sitter's WebAssembly fails in Electron's utility process,
the lead amends Tasks 9 and 10 before dispatching them: the engine becomes a child process on a bundled official Node
(docs/desktop/bundling.md), and the main process relays frames between each window's port and that child. Nothing
else in the plan changes.

---

### Task 1: Spike: quail's engine in Electron's utility process

**Files:**
- Modify: `package.json` (add `electron` to devDependencies)
- Create: `scripts/desktop-spike/main.mjs`, `scripts/desktop-spike/probe.mjs`
- Create: `docs/desktop/electron-spike.md` (the result)

**Interfaces:**
- Produces: the decision for the gate above, written in `docs/desktop/electron-spike.md`: Electron's version, its
  `process.versions.node`, and pass or fail for each check, with the exact error for a failure, and any `execArgv`
  the utility process needs (for example `--experimental-sqlite`).

- [ ] **Step 1: Add the dependency.** `npm install --save-dev electron` (current stable). The commit body says why:
  the desktop app's shell (spec, Approaches).
- [ ] **Step 2: Write the probe.** `probe.mjs` runs inside `utilityProcess.fork` and posts back one JSON object:
  `node` (`process.versions.node`), `sqlite` (opens a WAL database in a temp folder, writes and reads a row),
  `wasm` (initialises `@vscode/tree-sitter-wasm` and parses `const x = 1;` with the TypeScript grammar; root node
  type `program`, as `scripts/spike/verify-bundle.mjs` does), `hub` (constructs a `SessionHub` with the default
  config and a temp root, from `src/desktop/hub.ts` bundled by esbuild with `packages: 'external'`, as
  `scripts/build.mjs` bundles the helper).
- [ ] **Step 3: Write the launcher.** `main.mjs` is an Electron main script with no window: it forks the probe,
  prints its JSON, and quits with code 0 when every check passed, 1 otherwise. Run it with
  `npx electron scripts/desktop-spike/main.mjs`.
- [ ] **Step 4: Run it and record the result** in `docs/desktop/electron-spike.md`, including whether the probe
  needed any `execArgv` to pass.
- [ ] **Step 5: Commit** `chore(desktop): add Electron and record whether quail's engine runs in its utility process`.

---

### Task 2: Operator trust, Continue that joins, and an accurate folder refusal

**Files:**
- Modify: `src/desktop/hub.ts`, `src/desktop/data.ts`
- Test: `test/desktop-hub.test.ts`, `test/desktop-data.test.ts`

**Interfaces:**
- Produces:
  - `export interface HubClientOptions { operator?: boolean }`
  - `SessionHub.attach(out: HubClient, o?: HubClientOptions): HubConnection` (default not operator)
  - `DataContext.operator?: boolean` (absent means false)
  - In data.ts: `fieldWithValue(config, field, operator: boolean)` and `configSet(config, key, value, operator: boolean)`,
    both private; `config.fields` reports `editable: operator || !OPERATOR_ONLY.test(key)`.

- [ ] **Step 1: Write the failing tests.**
  - `desktop-data.test.ts` › `an operator client may set autoApprove and local.port; a browser client still may not`:
    with `operator: true`, `config.set` of `autoApprove` returns `{ saved: true }` and `config.fields` reports it
    `editable: true`; without it, the reply is `untrusted` with the existing sentence.
  - `desktop-hub.test.ts` › `continue joins the folder's running conversation instead of opening a second engine`:
    client A opens in `root` and runs a turn; client B sends `session.open` with `{ cwd: root, continue: true }`; B's
    reply has A's `sessionId`, `hub.live()` has length 1, and B receives the next event frame A's conversation emits.
  - `desktop-hub.test.ts` › `a folder outside the roots is refused with the roots named`: the error message contains
    the root path and does not contain `web.roots` (no such setting exists).
- [ ] **Step 2: Run them** with `npx vitest run test/desktop-hub.test.ts test/desktop-data.test.ts` and see them fail.
- [ ] **Step 3: Implement.**
  - `Client` gains `operator: boolean`; `dataContext(client)` passes it.
  - In `open`, when `params.continue` is set and `params.resume` is not, resolve
    `store.latestSession(params.mode, realpath(cwd))?.id` and treat it as `resume` for the join check, and pass it on
    as `resume` (so the host doesn't look it up again).
  - `folderRefusal`'s outside-roots sentence becomes
    `` `${cwd} is outside the folders quail may use here (${this.roots.join(', ')}). Choose a folder inside one.` ``
- [ ] **Step 4: Run the tests** and see them pass; then `npm run check`.
- [ ] **Step 5: Commit** `feat(desktop): the hub trusts an operator client with machine settings, and Continue joins a running conversation`.

---

### Task 3: A read-only observer of every conversation

**Files:**
- Modify: `src/desktop/hub.ts`
- Test: `test/desktop-hub.test.ts`

**Interfaces:**
- Consumes: Task 2's `attach` signature.
- Produces:
  - `export interface ObservedEvent { sessionId: string; cwd: string; frame: Extract<Frame, { kind: 'event' }> }`
  - `SessionHub.observe(fn: (e: ObservedEvent) => void): () => void`: the returned function unsubscribes.

- [ ] **Step 1: Write the failing tests** in `desktop-hub.test.ts`, using the file's existing approval-turn helper
  (a scripted tool call that asks for approval):
  - `an observer sees an approval in a conversation no client follows`: open, detach the client, start the turn that
    asks; the observer receives an event whose `controller.kind` is `approval.requested`, with the conversation's
    `cwd`.
  - `an observer sees each frame once however many clients follow`: two clients attached to one conversation; every
    `seq` reaches the observer exactly once.
  - `an observer does not keep a conversation open`: with `idleCloseMs: 50`, detach the only client and wait; the
    conversation leaves `hub.live()` while the observer is still subscribed.
  - `unsubscribing stops delivery`.
- [ ] **Step 2: Run them** and see them fail.
- [ ] **Step 3: Implement** in `fanOut`: after buffering, call each observer with the frame and the host's current
  `cwd`; an observer that throws is ignored (as `send` ignores a failing client). Observers are not clients and are
  never added to `conversation.clients`.
- [ ] **Step 4: Run the tests** and see them pass; `npm run check`.
- [ ] **Step 5: Commit** `feat(desktop): the hub lets the app watch every conversation for what needs the owner`.

---

### Task 4: `/say` reads answers aloud through the hub

**Files:**
- Modify: `src/desktop/host.ts`, `src/desktop/hub.ts`
- Test: `test/desktop-host.test.ts`

**Interfaces:**
- Produces: `HostOptions.speak?: (markdown: string) => void` and `HubOptions.speak?: (markdown: string) => void`
  (the hub passes it to every host it builds).

- [ ] **Step 1: Write the failing tests** in `desktop-host.test.ts`:
  - `speaks the turn's last answer when voice.speak is on`: with `config.voice.speak = true` and a fake `speak`, a
    turn whose final assistant message is `Done.` calls `speak` once with `Done.`.
  - `does not speak when voice.speak is off, when the turn is interrupted, or when it fails`.
  - `does not speak without a speak option` (the cloud hub passes none).
- [ ] **Step 2: Run them** and see them fail.
- [ ] **Step 3: Implement** in `runTurn`: keep the content of the last projected `assistant` event whose
  `message.content.trim()` is not empty (as `spoken` in src/ui/turn.tsx); after `turn.ended` with outcome `done`,
  call `this.speak?.(text)` when `live.session.config.voice.speak` is true. The hub threads `HubOptions.speak`
  through `newHost`.
- [ ] **Step 4: Run the tests** and see them pass; `npm run check`.
- [ ] **Step 5: Commit** `feat(desktop): a hub given a voice reads answers aloud after /say`.

---

### Task 5: One frame loop for sockets and message ports

**Files:**
- Create: `src/desktop/channel.ts`
- Modify: `src/web/wschannel.ts`
- Test: `test/desktop-channel.test.ts`; existing `test/web-server.test.ts` must stay green

**Interfaces:**
- Consumes: Task 2's `attach(out, { operator })`.
- Produces:
  - `export interface FramePort { post(text: string): void; onMessage(fn: (text: string) => void): void; onClose(fn: () => void): void; close(reason?: string): void }`
  - `export function serveChannel(port: FramePort, hub: SessionHub, o: { operator: boolean; signedIn?: () => boolean }): void`
    in `src/desktop/channel.ts`: the hello, `decodeFrame`, limits, `MAX_INVALID_FRAMES` and the 30-second sign-in
    recheck that `serveSocket` has today. With no `signedIn`, there is no check.
  - `serveSocket(ws, hub, signedIn)` keeps its signature and becomes an adapter onto `serveChannel` with
    `operator: false`. Binary WebSocket messages are still refused before they reach the loop.

- [ ] **Step 1: Write the failing tests** in `desktop-channel.test.ts` with an in-memory `FramePort` over a real hub:
  - `answers hello with ready, and refuses a request sent before hello`.
  - `an oversized frame gets a tooLarge reply, and five invalid frames close the port`.
  - `an operator port may set autoApprove; a port served without operator may not`.
  - `closing the port detaches its client, and its conversation keeps running`.
- [ ] **Step 2: Run them** and see them fail.
- [ ] **Step 3: Implement** `serveChannel` by moving the loop out of `serveSocket`; keep `MAX_INVALID_FRAMES`
  exported from `wschannel.ts` (re-export) so existing imports hold.
- [ ] **Step 4: Run** `npx vitest run test/desktop-channel.test.ts test/web-server.test.ts` and see both pass;
  `npm run check`.
- [ ] **Step 5: Commit** `refactor(web): one frame loop serves the browser socket and the desktop app's port`.

---

### Task 6: One static-file resolver for the server and the app's scheme

**Files:**
- Create: `src/web/static.ts`
- Modify: `src/web/server.ts`
- Test: `test/web-static.test.ts`; existing `test/web-server.test.ts` must stay green

**Interfaces:**
- Produces:
  - `export const SECURITY_HEADERS: Record<string, string>` and `export const CONTENT_TYPES: Record<string, string>`
    (moved from server.ts, unchanged).
  - `export type StaticTarget = { ok: true; file: string; contentType: string; cacheControl: string } | { ok: false; status: 400 | 404; error: string }`
  - `export function resolveStatic(staticRoot: string, rawPath: string): StaticTarget`, where `staticRoot` is already
    a real path. Same rules as `serveStatic` today: decode once, refuse `..` segments, backslashes, NUL and paths
    that leave the root after symlinks; an extensionless path gives `index.html` with `no-cache`; other files
    `public, max-age=300`.

- [ ] **Step 1: Write the failing tests** in `web-static.test.ts`: `..`, `%2e%2e/`, `a\\b`, `%00`, bad percent-encoding
  (`%E0%A4%A`) → 400; a symlink inside the root pointing outside → 400; `/c/abc` → `index.html`, `no-cache`;
  `/app.js` → its file, `text/javascript; charset=utf-8`; `/missing.js` → 404.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** `resolveStatic` from `serveStatic`'s body; `serveStatic` calls it and streams the file.
- [ ] **Step 4: Run** `npx vitest run test/web-static.test.ts test/web-server.test.ts`; `npm run check`.
- [ ] **Step 5: Commit** `refactor(web): the static-file rules live in one function the desktop app can share`.

---

### Task 7: Attention moves to `src/interaction` and counts what runs

**Files:**
- Create: `src/interaction/attention.ts` (from `web/src/attention.ts`)
- Delete: `web/src/attention.ts`
- Modify: `web/src/main.tsx`, `test/web-approval.test.ts` (import path)
- Test: `test/interaction-attention.test.ts`

**Interfaces:**
- Produces, in `src/interaction/attention.ts`:
  - `AttentionEvent`, `notificationFor(event, cwd)`, `attentionTitle(base, waiting)` unchanged.
  - `export interface AttentionCounts { waiting: number; running: number }`
  - `export interface AttentionDeps { hidden: (sessionId: string) => boolean; now: () => number; notify: (n: { title: string; body: string; sessionId: string }) => void; onCounts: (c: AttentionCounts) => void; notifyAfterMs: number | ((sessionId: string) => number); wants?: (sessionId: string) => boolean }`
  - `export class Attention { onFrame(f: { sessionId: string; controller?: unknown }, cwd: string): void; counts(): AttentionCounts; reset(): void }`.
    `running` counts conversations with a `turn.started` and no `turn.ended` yet. `reset()` clears waiting and running
    and calls `onCounts` (the engine stopped). `setTitle` and `baseTitle` go; the page builds its title in `onCounts`.

- [ ] **Step 1: Write the failing tests** in `interaction-attention.test.ts`:
  - `counts running turns across conversations, and a turn that ends stops counting`.
  - `asks hidden per conversation: a notification is skipped only for the conversation being looked at`.
  - `reset clears waiting approvals and running turns and reports zero counts`.
  - `notify carries the sessionId`.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement**; `web/src/main.tsx` keeps `const BASE_TITLE = document.title` from load, passes
  `hidden: () => document.hidden` and `onCounts: (c) => { document.title = attentionTitle(BASE_TITLE, c.waiting); }`. Existing tests in
  `web-approval.test.ts` move to the new import path and keep passing.
- [ ] **Step 4: Run** `npx vitest run test/interaction-attention.test.ts test/web-approval.test.ts`; `npm run check`.
- [ ] **Step 5: Commit** `refactor(web): attention lives in src/interaction, so the desktop app can raise the same notifications`.

---

### Task 8: The login shell's environment, and a Health check when it's missing

**Files:**
- Create: `electron/shellenv.ts`, `src/doctor/desktop.ts`
- Modify: `src/doctor.ts` (add the check to `runDoctor`)
- Test: `test/desktop-shellenv.test.ts`, `test/doctor-desktop.test.ts`

**Interfaces:**
- Produces, in `electron/shellenv.ts`:
  - `export const ENV_MARKER = '__QUAIL_ENV__'`
  - `export function shellEnvScript(execPath: string): string`: the command run as `$SHELL -ilc <script>`. It runs
    `execPath` with `ELECTRON_RUN_AS_NODE=1` to print `ENV_MARKER + JSON.stringify(process.env) + ENV_MARKER`.
  - `export function parseShellEnv(stdout: string): Record<string, string> | undefined`: the JSON between the first
    pair of markers, or undefined. Drops `ELECTRON_RUN_AS_NODE`.
  - `export function fallbackEnv(base: Record<string, string | undefined>, home: string): Record<string, string>`:
    `base` plus `/opt/homebrew/bin`, `/usr/local/bin` and `${home}/.local/bin` at the front of PATH (no duplicates),
    `LANG` defaulting to `en_US.UTF-8`, and `QUAIL_DESKTOP_ENV=fallback`.
  - `export async function loginShellEnv(o: { shell?: string; execPath: string; home: string; base: Record<string, string | undefined>; timeoutMs?: number; run?: (shell: string, args: string[], timeoutMs: number) => Promise<string> }): Promise<{ env: Record<string, string>; source: 'shell' | 'fallback' }>`:
    shell defaults to `/bin/zsh`, timeout 5000 ms; any failure, timeout or unparsable output gives `fallbackEnv`.
- Produces, in `src/doctor/desktop.ts`: `export function desktopEnvCheck(): Check | undefined`: undefined unless
  `QUAIL_DESKTOP_ENV` is set; with `fallback`, a `warn` named `Shell environment`, detail
  `Quail couldn't read your login shell's environment, so keys exported in ~/.zshrc are missing.`, fix
  `Check that zsh -ilc env finishes within 5 seconds, then quit and reopen Quail.`

- [ ] **Step 1: Write the failing tests.**
  - `parseShellEnv` with a banner and `echo` output before the block, a value containing newlines and `=`, and output
    with no markers (undefined).
  - `loginShellEnv` with a fake `run` that resolves, one that rejects, and one that never resolves (fake timers):
    `source` is `shell`, `fallback`, `fallback`.
  - `fallbackEnv` doesn't duplicate a PATH entry that's already there and keeps an existing `LANG`.
  - `desktopEnvCheck` with `vi.stubEnv('QUAIL_DESKTOP_ENV', 'fallback')` warns; unset gives undefined.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement.** `runDoctor` adds `...[desktopEnvCheck()].filter((c) => c !== undefined)`.
- [ ] **Step 4: Run** the two test files; `npm run check`.
- [ ] **Step 5: Commit** `feat(desktop): the app gives quail your login shell's environment, and Health says when it couldn't`.

---

### Task 9: The engine process

**Files:**
- Create: `electron/engine-core.ts`, `electron/engine.ts`, `electron/messages.ts`
- Test: `test/desktop-engine.test.ts`

**Interfaces:**
- Consumes: `serveChannel`, `FramePort` (Task 5); `SessionHub.observe` (Task 3); `HubOptions.speak` (Task 4).
- Produces, in `electron/messages.ts` (shared with the main process):
  - `export type EngineToMain = { type: 'ready'; version: string; notify: { on: boolean; afterSeconds: number } } | { type: 'attention'; sessionId: string; cwd: string; controller: unknown } | { type: 'closed' }`
  - `export type MainToEngine = { type: 'connect' } | { type: 'shutdown' }` (a `connect` message carries one port).
  - `export const ATTENTION_KINDS = ['approval.requested', 'approval.answered', 'approval.expired', 'turn.started', 'turn.ended'] as const`
- Produces, in `electron/engine-core.ts`:
  - `export interface ParentChannel { post(msg: EngineToMain): void; onMessage(fn: (msg: MainToEngine, port?: FramePort) => void): void }`
  - `export function startEngine(o: { config: Config; parent: ParentChannel; roots: string[]; speak?: (md: string) => void; closeDb?: () => void }): { hub: SessionHub; shutdown(): Promise<void> }`:
    posts `ready`; on `connect`, `serveChannel(port, hub, { operator: true })`; forwards observed frames whose
    `controller.kind` is in `ATTENTION_KINDS` as `attention`; on `shutdown`, `hub.closeAll()` then `closeDb()` then
    posts `closed`.
- `electron/engine.ts` is the utility-process entry: loads the config as the CLI does, adapts `process.parentPort`
  and each `MessagePortMain` to `ParentChannel` and `FramePort`, roots `[os.homedir()]`, `speak` from `src/voice.ts`
  (`speak(speakable(md), { voice: config.voice.name, rate: config.voice.rate })`), and calls `process.exit(0)` after
  `closed` or 5 seconds after `shutdown`, whichever is first.

- [ ] **Step 1: Write the failing tests** in `desktop-engine.test.ts` with a fake parent and in-memory ports, on the
  fake Ollama server:
  - `posts ready with the version and the notify settings`.
  - `a connected port answers hello with ready and can open a conversation in a folder inside the root`.
  - `an approval in a conversation with no port attached is posted as attention`.
  - `frames that aren't attention kinds are not posted`.
  - `shutdown saves and closes every conversation, then posts closed`.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** `messages.ts` and `engine-core.ts`, then the thin `engine.ts` adapter (untested; it holds
  no logic beyond wiring).
- [ ] **Step 4: Run** the test file; `npm run check`.
- [ ] **Step 5: Commit** `feat(desktop): an engine process serves the app's windows over message ports`.

---

### Task 10: The main process, the scheme and the windows

**Files:**
- Create: `electron/main.ts`, `electron/preload.ts`, `electron/scheme.ts`, `electron/links.ts`,
  `electron/windows.ts`, `electron/engineproc.ts`, `electron/tsconfig.json`, `scripts/desktop-build.mjs`
- Create: `web/src/desktop.ts` (the bridge's types, so preload and page share them)
- Modify: `package.json` (scripts `desktop`, `desktop:build`; `check` adds `tsc --noEmit -p electron`), `biome.json`
  (include `electron/**`)
- Test: `test/desktop-electron.test.ts`

**Interfaces:**
- Consumes: `resolveStatic`, `SECURITY_HEADERS` (Task 6); `loginShellEnv` (Task 8); `EngineToMain`,
  `MainToEngine` (Task 9).
- Produces, in `web/src/desktop.ts`:
  - `export interface RecentFolder { path: string; mode: 'code' | 'chat' | 'ask'; openedAt: number }`
  - `export type DesktopCommand = { kind: 'stop' } | { kind: 'allowOnce' } | { kind: 'decline' } | { kind: 'reveal' } | { kind: 'newConversation' } | { kind: 'openFolder'; path: string; mode?: RecentFolder['mode'] } | { kind: 'openConversation'; sessionId: string }`
  - `export interface WindowState { sessionId?: string; cwd?: string; canStop: boolean; approvalWaiting: boolean }`
  - `export interface DesktopBridge { requestPort(): void; chooseFolder(): Promise<string | undefined>; recentFolders(): Promise<RecentFolder[]>; forgetFolder(path: string): Promise<void>; opened(folder: Omit<RecentFolder, 'openedAt'>): void; state(s: WindowState): void; reveal(path: string): void; openSettingsFile(): void; engineInfo(): Promise<{ appVersion: string; log: string; failure?: string }>; onCommand(fn: (c: DesktopCommand) => void): () => void }`
  - `export function desktopBridge(): DesktopBridge | undefined` (reads `window.quailDesktop`).
  - The port arrives as a `window` `message` event whose `data` is `'quail:port'`, with the port in `ports[0]`. When
    the engine exits, the main process tells every window and the preload posts a `'quail:port-closed'` message the
    same way (a renderer `MessagePort` can't be relied on to report that its far end died).
- Produces, in electron/ (pure, tested):
  - `scheme.ts`: `export const APP_ORIGIN = 'quail://app'`; `export function schemeTarget(staticRoot: string, url: string): StaticTarget`:
    host other than `app` → `{ ok: false, status: 404 }`; otherwise `resolveStatic(staticRoot, pathname)`.
  - `links.ts`: `export function linkAction(url: string): 'internal' | 'external' | 'deny'`: `quail://app/…` is
    internal; `http:`, `https:`, `mailto:` external; everything else (including unparsable) deny.
  - `windows.ts`: `export interface WindowRecord { path: string; bounds?: { x: number; y: number; width: number; height: number } }`;
    `export function restorable(saved: unknown): WindowRecord[]`: keeps at most 10 records whose `path` parses with
    `parseRoute` to a page other than `signin`, `enroll`, `approve` or `notFound`; anything malformed is dropped.
  - `engineproc.ts`: `export function restartDelayMs(recentExits: number[], now: number): number | undefined`: exits
    in the last 60 seconds give 0, 1000, 2000, 4000, 8000 ms; a sixth stops restarting (undefined).
- `electron/main.ts` (glue, checked live): registers `quail` as privileged (`standard`, `secure`) before ready and
  serves it with `schemeTarget` and `SECURITY_HEADERS`; windows use `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`, the preload, `setWindowOpenHandler` and `will-navigate` through `linkAction` (external
  goes to `shell.openExternal`); forks the engine with `loginShellEnv`'s env (and the spike's `execArgv`), appends
  its stderr to `app.getPath('logs')/engine.log` and keeps the last 200 lines for `engineInfo`; on `quail:port` from
  a window, makes a `MessageChannelMain`, posts `connect` with one port to the engine and the other to that window
  (queued while the engine restarts); restarts on unexpected exit by `restartDelayMs`, and when it gives undefined
  keeps the failure for `engineInfo`; saves `WindowRecord`s to `app.getPath('userData')/windows.json` and restores
  them at launch (one Home window when none); Quit posts `shutdown` and kills the engine after 5 seconds.
- `scripts/desktop-build.mjs`: runs `scripts/build.mjs`, then bundles `electron/main.ts` → `dist/desktop-main.mjs`
  (esm), `electron/preload.ts` → `dist/desktop-preload.cjs` (cjs, sandboxed preload), `electron/engine.ts` →
  `dist/desktop-engine.mjs` (esm, beside `dist/screen-helper.swift` so the screen helper is found as it is for
  `dist/app.js`). `npm run desktop` = build then `electron dist/desktop-main.mjs`.

- [ ] **Step 1: Write the failing tests** in `desktop-electron.test.ts`:
  - `linkAction`: `https://example.com` external; `mailto:a@b.c` external; `quail://app/c/x` internal;
    `quail://other/x`, `file:///etc/passwd`, `javascript:alert(1)`, `not a url` deny.
  - `schemeTarget`: `quail://app/c/abc` → index.html; `quail://evil/app.js` → 404; `quail://app/..%2f..%2fetc` → 400.
  - `restorable`: drops a signin route, a non-object, a path that isn't a string; keeps a conversation route and its
    bounds; caps at 10.
  - `restartDelayMs`: 0, 1000, 2000, 4000, 8000 then undefined for six exits within 60 s; an exit older than 60 s
    doesn't count.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** the pure modules, then `main.ts`, `preload.ts` (implements `DesktopBridge` with
  `ipcRenderer`, and forwards a `quail:port` IPC message to `window.postMessage('quail:port', location.origin, ports)`),
  `tsconfig.json` (extends the root, `types: ["node", "electron"]` as needed), the build script and npm scripts.
- [ ] **Step 4: Run** the test file and `npm run check`.
- [ ] **Step 5: Live check.** `npm run desktop`: a window opens on Home without a sign-in (the page still uses the
  socket until Task 11, so expect it to say Offline; confirm the engine log shows `ready`). Record what was seen in
  the report.
- [ ] **Step 6: Commit** `feat(desktop): an Electron app that starts quail's engine and serves the pages from quail://app`.
  The commit body names `electron`'s reason if Task 1 didn't.

---

### Task 11: The page connects over the port in the app

**Files:**
- Create: `web/src/portsocket.ts`
- Modify: `web/src/main.tsx`, `web/src/router.ts`
- Test: `test/web-desktop.test.ts`

**Interfaces:**
- Consumes: `DesktopBridge`, `desktopBridge()` (Task 10); `Attention` (Task 7).
- Produces:
  - `export function portSocket(bridge: Pick<DesktopBridge, 'requestPort'>, target?: Pick<Window, 'addEventListener' | 'removeEventListener'>): WebSocketLike`:
    calls `requestPort()`; when the port message arrives it starts the port and calls `onopen`; `send` posts strings;
    a `'quail:port-closed'` message calls `onclose({ code: 1006 })` and closes the port. Each call makes a new one,
    so `Connection`'s reconnect asks for a fresh port.
  - `export function desktopRoute(route: Route): Route` in router.ts: `signin`, `enroll` and `approve` become
    `notFound`.
- In `main.tsx`, when `desktopBridge()` is defined: `Connection` gets `socket: () => portSocket(bridge)` and
  `probeSignedIn: async () => true`; the page's own notifications and title count are off (no `Attention`); routes
  go through `desktopRoute`; the page calls `bridge.state(...)` whenever the open conversation, its busy flag or its
  waiting approval changes, and `bridge.opened({ path: cwd, mode })` after each successful `session.open`; it
  handles `onCommand`: `stop` → `turn.interrupt`; `allowOnce` → `decision.answer` `yes` for the open conversation's
  unanswered approval when its choices include `yes`; `decline` → `no`; `reveal` → `bridge.reveal(cwd)`;
  `newConversation` → Home; `openFolder` → open a conversation there (`mode` or `code`); `openConversation` → its route.

- [ ] **Step 1: Write the failing tests** in `web-desktop.test.ts` with a fake bridge and a fake window target, and a
  `MessageChannel` from `node:worker_threads` standing in for the port:
  - `portSocket opens when the port arrives, carries frames both ways, and closes on quail:port-closed`.
  - `a second portSocket asks for a new port`.
  - `desktopRoute turns the sign-in pages into notFound and leaves the others`.
  - `the command handler answers yes only when the approval offers it` (extract the handler as
    `export function commandAction(c: DesktopCommand, view: { sessionId?: string; cwd?: string; pending?: { decisionId: string; choices: string[] } }): { request?: [method: string, params: Record<string, unknown>]; go?: Route; reveal?: string; open?: { cwd: string; mode: string } } | undefined`
    in `web/src/desktop.ts`, and test it).
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test file; `npm run check`.
- [ ] **Step 5: Live check.** `npm run desktop`: start a chat from Home with the local model and see the reply; open
  a second window on the same conversation and answer an approval in one; the other clears.
- [ ] **Step 6: Commit** `feat(desktop): the pages talk to the app's own engine, with no sign-in`.

---

### Task 12: Home, Projects and Settings in the app

**Files:**
- Modify: `web/src/views/Home.tsx`, `web/src/views/Projects.tsx`, `web/src/views/Settings.tsx`, `web/src/main.tsx`
- Test: `test/web-pages.test.ts`

**Interfaces:**
- Consumes: `DesktopBridge`, `RecentFolder` (Task 10).
- Produces:
  - `HomePage` takes `desktop?: Pick<DesktopBridge, 'recentFolders' | 'chooseFolder'>`; with it, the folder picker
    lists recent folders (by last path segment, full path as the hint) then `Choose folder…`; the empty choice keeps
    `startFolder`'s fallback to `roots[0]` (the home folder in the app).
  - `export function LocalProjectsPage(props: { desktop: Pick<DesktopBridge, 'recentFolders' | 'forgetFolder' | 'chooseFolder' | 'reveal'>; onOpen: (cwd: string, o: { continue?: boolean }) => Promise<void> }): ReactNode`:
    Open Folder… and, per recent folder, Open, Continue (`session.open` with `continue: true`), Reveal in Finder and
    Forget. Empty state: `No folders yet. Open a folder to work in it.`
  - `SettingsPage` takes `desktop?: Pick<DesktopBridge, 'openSettingsFile' | 'engineInfo'>`; with it, the Devices
    section is not rendered and `/auth/devices` is not fetched; an `Engine` section shows the app version, an
    `Open config.toml` button, and, when `failure` is set, the failure and the log in a code block.

- [ ] **Step 1: Write the failing tests** in `web-pages.test.ts` (static markup, as the file does):
  - `Home in the app offers recent folders and Choose folder…`.
  - `LocalProjectsPage lists recent folders with Open, Continue, Reveal in Finder and Forget, and says so when empty`.
  - `Settings in the app shows the engine section and no devices, and fetches nothing from /auth`.
  - `operator-only settings render editable when config.fields says so` (Settings already follows `editable`; this
    pins it).
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement**; `main.tsx` routes `projects` to `LocalProjectsPage` in the app.
- [ ] **Step 4: Run** the test file; `npm run check`.
- [ ] **Step 5: Live check.** Open a folder with a space in its name, Continue it, change `autoApprove` in Settings.
- [ ] **Step 6: Commit** `feat(desktop): Home, Projects and Settings work with this computer's folders and settings`.

---

### Task 13: Badge, notifications, menus, recent folders and the Dock

**Files:**
- Create: `electron/menu.ts`, `electron/recent.ts`, `electron/attention.ts`
- Modify: `electron/main.ts`, `electron/preload.ts`
- Test: `test/desktop-electron.test.ts`

**Interfaces:**
- Consumes: `Attention`, `notificationFor` (Task 7); `EngineToMain` (Task 9); `WindowState`, `DesktopCommand`,
  `RecentFolder` (Task 10).
- Produces:
  - `recent.ts`: `export function addRecent(list: RecentFolder[], entry: RecentFolder, max = 10): RecentFolder[]`
    (newest first, one entry per path); `export function forgetRecent(list: RecentFolder[], path: string): RecentFolder[]`;
    stored at `app.getPath('userData')/recent.json`.
  - `menu.ts`: `export interface MenuState { recent: RecentFolder[]; focused?: WindowState }`;
    `export function menuTemplate(s: MenuState, platform: NodeJS.Platform, send: (c: DesktopCommand | 'openFolderDialog' | 'newWindow' | 'settings') => void): MenuItemConstructorOptions[]`.
    Accelerators: New Conversation `CmdOrCtrl+N`, New Window `CmdOrCtrl+Shift+N`, Open Folder… `CmdOrCtrl+O`,
    Settings… `CmdOrCtrl+,`, Stop `CmdOrCtrl+.`, Allow Once `CmdOrCtrl+Return`, Reveal `CmdOrCtrl+Shift+R`; Decline
    has none. Stop is enabled when `focused.canStop`; Allow Once and Decline when `focused.approvalWaiting`; Reveal
    when `focused.cwd`. Reveal reads `Reveal in Finder` on darwin and `Show in Folder` elsewhere. Open Recent lists
    `recent`. The Quail menu exists on darwin only (About, Settings…, Quit); elsewhere Settings… sits in File.
  - `attention.ts`: `export function quitQuestion(c: AttentionCounts): string | undefined`: undefined when
    `c.running === 0`; otherwise
    `` `A turn is still running in ${c.running} conversation${c.running === 1 ? '' : 's'}. Quit anyway? Each one is saved up to where it stops.` ``
  - `export const ENGINE_STOPPED = { title: 'Quail’s engine stopped', body: 'Quail is restarting it. Open Settings to see why it stopped.' }`
- In `main.ts`: an `Attention` fed by `attention` messages (with `ready`'s notify settings); `hidden(id)` is false
  only when the focused window's last `WindowState.sessionId` is `id` and the app is focused; `notify` shows an
  Electron `Notification` whose click focuses a window showing that conversation or opens one; `onCounts` sets
  `app.setBadgeCount(waiting)` and bounces the Dock (`informational`) when `waiting` grows while the app isn't
  focused. On an unexpected engine exit: `attention.reset()` and the `ENGINE_STOPPED` notification. Quit asks
  `quitQuestion` in a dialog (Quit / Cancel). Closing the last window doesn't quit on darwin. `open-file` and a
  folder dropped on the Dock icon send `openFolder` to the front window, or open a window first. `bridge.opened`
  updates the recent list and the menu.

- [ ] **Step 1: Write the failing tests** for `addRecent`, `forgetRecent`, `menuTemplate` (accelerators, enablement
  from `WindowState`, darwin vs linux labels and the Quail menu) and `quitQuestion` (0, 1 and 2 running).
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement**, then wire `main.ts` and `preload.ts`.
- [ ] **Step 4: Run** the test file; `npm run check`.
- [ ] **Step 5: Live check.** Start a long turn, close its window, wait for the approval: the Dock badge shows 1 and
  a notification names the folder; clicking it reopens the conversation. Quit during a turn asks first. ⌘O, the
  Open Recent menu and a folder dropped on the Dock icon each start a conversation.
- [ ] **Step 6: Commit** `feat(desktop): the Dock badge, notifications, menus and recent folders cover every conversation`.

---

### Task 14: A Quail.app that keeps its permissions, and the docs

**Files:**
- Modify: `package.json` (add `@electron/packager` to devDependencies; script `desktop:app`)
- Create: `scripts/desktop-package.mjs`, `scripts/desktop-smoke.mjs`
- Modify: `electron/main.ts` (smoke mode), `docs/desktop/app.md` (rewritten for the new app), `docs/web-seam.md`,
  `docs/architecture.md`
- Test: `test/desktop-package.test.ts`

**Interfaces:**
- Produces:
  - `export function packagerOptions(o: { repo: string; out: string; identity?: string }): Record<string, unknown>`
    in `scripts/desktop-package.mjs`: app name `Quail`, bundle id `dev.quail.desktop`, the `extendInfo` usage
    strings (`NSAppleEventsUsageDescription`: `Quail uses Reminders when you ask it to add or read one.`; plus the
    screen-capture string the spike or Apple's current docs require), no microphone or speech-recognition strings;
    `osxSign` with `identity` when given (default identity name `Quail Local Signing`); `dist/` and production
    dependencies only (the same set `scripts/bundle-helper.mjs` follows), no `devDependencies`, no tests, no `macos/`.
  - Smoke mode: with `QUAIL_DESKTOP_SMOKE=1`, `main.ts` opens no window, connects one port itself, sends hello,
    `session.open` (chat, in the home folder), a `turn.submit` of `Say OK.`, waits for `turn.ended`, prints
    `smoke: ok` or `smoke: <reason>`, and quits with 0 or 1.
  - `scripts/desktop-smoke.mjs`: starts the fake OpenAI server, writes a config pointing quail at it in a temp
    HOME, runs the packaged app's binary in smoke mode with that HOME, and exits with its code.
- `docs/desktop/app.md`: building (`npm run desktop:app`, `open dist/Quail-darwin-arm64/Quail.app`), the one-time
  signing certificate (Keychain Access ▸ Certificate Assistant ▸ Create a Certificate, name `Quail Local Signing`,
  type Code Signing), what the app does (the spec's Goals, as the owner meets them), and the live-check steps below.

- [ ] **Step 1: Write the failing test** `desktop-package.test.ts`: `packagerOptions` names Quail, carries the
  Reminders usage string and no microphone string, signs with the given identity, and ignores `macos/`, `test/` and
  dev dependencies.
- [ ] **Step 2: Run** and see it fail.
- [ ] **Step 3: Implement** the package and smoke scripts and smoke mode; rewrite the docs.
- [ ] **Step 4: Run** `npm run check`, then `npm run desktop:app` and `node scripts/desktop-smoke.mjs`; expect
  `smoke: ok`.
- [ ] **Step 5: Live checks, with the owner** (record each result in the report):
  1. Ask Quail to look at the screen: macOS asks for Screen Recording and Accessibility **for Quail**.
  2. Rebuild with `npm run desktop:app` and ask again: no new prompt (the stable signature kept the grant).
  3. A chat on the local model starts llama-server from the app (its log lands in quail's data folder), and an MCP
     server from config.toml that uses `npx` lists its tools.
- [ ] **Step 6: Commit** `feat(desktop): package a signed Quail.app that keeps its macOS permissions across builds`.
  The body names `@electron/packager`'s reason.

---

### Task 15: Retire the Swift app

Starts only when the owner says the new app has replaced the Mac app for them. The lead asks; a "yes" from the owner
in chat is the gate.

**Files:**
- Delete: `macos/`, `scripts/build-mac-app.mjs`, `scripts/mac-app-icon.swift`; `src/desktop/main.ts`,
  `scripts/bundle-helper.mjs`, `scripts/spike/` and `docs/desktop/bundling.md` when `grep` shows nothing else uses them
  (Task 1's decision may keep the bundling recipe)
- Modify: `scripts/build-all.mjs` (the Mac step builds `npm run desktop:app` instead), `scripts/build.mjs` (no
  `dist/desktop-helper.js`), `docs/desktop/helper.md` (remove, or reduce to the protocol notes the port still follows),
  `docs/desktop/terminal-only.md` (what the desktop app does about each item), `docs/web-seam.md`,
  `docs/architecture.md`, `docs/parity/inventory.json` and `docs/parity/inventory.md` (Mac destinations become the
  desktop app's), `test/desktop-docs-truth.test.ts`, `test/build-all.test.ts`, `test/desktop-helper.test.ts`,
  `test/desktop-transcripts.test.ts` (the fixtures stay; drop the Swift mention)

- [ ] **Step 1: Update the tests first** so they describe the new state (`build-all` plans `desktop:app`; the docs
  test checks `docs/desktop/app.md` against `electron/` instead of the Swift sources) and see them fail.
- [ ] **Step 2: Delete and update** the files above.
- [ ] **Step 3: Run** `npm run check` and `npm run build:all`.
- [ ] **Step 4: Commit** `chore(desktop): remove the SwiftUI Mac app, which the Electron app replaces`.

---

## Lead's checklist after the last task

- CHANGELOG `## [Unreleased]`: the desktop app (what it does for the owner), `/say` in the app, Continue joining a
  running conversation, the Health check for the shell environment.
- README: the desktop app section (build, the certificate, what it adds over quail web).
- PLAN.md: the item and its status.
