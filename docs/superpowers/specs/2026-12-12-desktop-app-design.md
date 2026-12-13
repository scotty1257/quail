# Quail desktop app on Electron: design

Date: 2026-12-12. Approved in conversation: "Approve".

## Intent

The owner wants one desktop app that shows quail web's pages but runs quail **on the computer**, so a conversation
can use what only the machine has: the local model on llama-server, the MCP servers in config.toml, any folder,
screen control (which needs macOS's Screen Recording and Accessibility permissions), Reminders, voice, the sandbox
and the rest of the tools the cloud copy can't offer (docs/web/browser-contract.md lists them). It replaces the
SwiftUI Mac app.

Why, as the owner said it: "so I can access tools, mcps, and local models on the computer (as well as folders,
screen recording, and more)". The lead's reading, not contradicted: the web client is now the better front end. It
has slash commands, images and older sessions, which the Mac app lacks, and keeping two front ends level costs
twice. One front end should do both jobs.

How the pieces fit today:

- `quail web` (src/cli/web.ts) runs a `SessionHub` (src/desktop/hub.ts) behind an HTTP server with passkeys
  (src/web/). The browser client in `web/` speaks the desktop protocol over a WebSocket at `/ws`.
- On Fly.io that engine runs on Linux, so the model gets no screen, Reminders or local model. The same engine run on
  this Mac already has them: the tools are chosen by `process.platform` (src/modes/index.ts).
- The Mac app (macos/QuailApp) starts one Node "desktop helper" per window over stdio (src/desktop/main.ts,
  docs/desktop/helper.md). It has its own Swift port of the transcript reducer.

## Decisions the owner made

| Question | Decision |
|---|---|
| Should quail.fly on the phone reach this computer? | **No: computer only.** The app runs quail on the computer; quail.fly stays as it is for the phone. Memory already syncs between them. |
| What to build the app on | **Electron.** |
| The Mac app | Replaced by this app. |
| What closing a window does | **The conversation keeps running**, as in the web app. The Mac app stopped it. |

## Goals

- **One app, one engine.** Opening Quail starts quail's engine on this computer and shows quail web's pages in a
  native window: Home, conversations, Conversations, Projects, Memory, Settings, Health.
- **No sign-in.** The app owns its engine, so there are no passkeys, device links or sign-in pages.
- **Any folder.** Open Folder… (⌘O), dropping a folder on the window or the Dock icon, and recent folders all start a
  conversation there. Projects shows the folders on this computer, not clones on a server.
- **Everything the terminal has locally**, through the existing engine: the local model and `/model`, MCP servers,
  screen control, Reminders, the sandbox. Settings may change the local model settings (`local.*`), auto-approve,
  the sandbox and permissions, because the person using the app is at the machine.
- **`/say` reads answers aloud in the app** (lead's call). Today only the terminal UI speaks (src/ui/turn.tsx); in the
  hub `/say` only flips the setting. In the app the engine speaks the reply when a turn ends, on macOS and only in
  the desktop hub. The cloud hub keeps its current behaviour.
- **Voice input is macOS's own Dictation** in the composer (lead's call). It works in Electron text fields with no
  code. The terminal's push-to-talk (ctrl+t, whisper.cpp) lives in the Ink UI, not the engine, and the Mac app never
  had voice input.
- **The Mac app's native behaviour, kept.** Notifications when a reply finishes, an approval waits, an error happens
  or the engine stops, following `ui.notify` and `ui.notifyAfter`. A Dock badge counting waiting approvals, and a Dock
  bounce when the app is in the background. The Conversation menu (Stop ⌘., Allow Once ⌘Return, Decline, Reveal in
  Finder ⇧⌘R). Quitting asks first while a turn runs. Windows reopen to the conversations they showed.
- **Closing a window never stops work** (the owner's decision). Its conversation keeps running in the engine, as it
  does when a browser tab closes, and stays under Recent to reopen. Approvals, notifications, the badge and Quit's
  question cover every conversation in the engine, including ones no window shows. The app keeps running after its
  last window closes, as Mac apps do.
- **Its own macOS permissions.** Screen Recording, Accessibility, microphone and speech recognition are granted to
  Quail, not borrowed from the terminal.
- **The Swift app is gone** once this app covers everything in docs/desktop/swift-app.md (the Swift app's page,
  formerly docs/desktop/app.md). The repo has one desktop front end, and it is the web client.

## Non-goals

- Reaching this computer from the phone or from quail.fly. No relay, no tunnel, no remote control.
- Changing `quail web` on Fly.io. Its pages, sign-in and limits stay as they are.
- Making the Mac-only tools (screen control, Reminders, voice, `say`, the sandbox) work on Windows or Linux.
- Signing, notarising, auto-update or distribution. It is a personal build, as the Mac app is.
- A menu bar icon, global hotkeys or launching at login. They can come later.
- Push-to-talk voice input in the composer (a microphone button, recording, whisper.cpp through the protocol). It can
  come later; system Dictation covers it for now.
- An embedded terminal (docs/desktop/terminal-only.md already says why).

## Anti-goals

These would make it a failure even if it ran:

- **A listening port** that another program on the machine, or a web page through DNS rebinding, could use to drive
  an engine with shell and screen access. The Mac helper never opened one; this app doesn't either.
- **A second front end in disguise.** If the desktop pages drift from the web pages (forked components, a separate
  reducer), the point is lost. Desktop differences are small switches in the same client.
- **A page that can widen its own reach.** The extra trust (operator-only settings, folders outside a server root)
  belongs to the app's own channel. Nothing a frame says can grant it.
- **Losing permissions on every rebuild.** If each build makes macOS forget the Screen Recording grant, screen
  control is unusable in practice.
- **An app that can't find the owner's tools.** An app launched from Finder has no shell PATH. If llama-server, git,
  `npx` or `uvx` can't be found, the local model and MCP servers silently don't work.

## Constraints

- CLAUDE.md applies: one user on one 48 GB Apple-silicon Mac, `npm run check` green, tests first, Conventional
  Commits on `main`, CHANGELOG and README for anything user-visible, new dependencies justified in the commit body.
- The cache prefix is sacred. The app changes no prompt or tool schema. The engine is the same code the terminal
  runs.
- Fail-closed files (CLAUDE.md lists them) include `src/desktop/hub.ts`, `src/desktop/data.ts`, `src/web/**` and
  `src/workspace.ts`. Changes there are reviewed as security changes.
- quail needs Node ≥ 22.13 with `node:sqlite` and WebAssembly (tree-sitter). There is no native addon.
- The browser client may import only `src/interaction` and `src/desktop/protocol` (test/web-build.test.ts,
  test/layering.test.ts).
- "Cross-platform", as the owner asked, is read as: the app is built on Electron, which runs everywhere, and its
  code makes no Mac-only call outside a platform check. Only the Mac build is built and checked. CLAUDE.md keeps
  quail to one Mac.

## Approaches

Four ways to build the app were considered. The owner picked Electron.

1. **Electron (picked).** Chromium and Node in one app. quail's engine runs on the app's own Node, so there is no
   separate Node to bundle. The pages use one browser engine everywhere, the one they are tested in. Menus,
   notifications, the Dock badge and folder dialogs are built in, in TypeScript. Costs: about 250 MB on disk and
   about 300 MB of memory, small next to a 20 GB model. Unknown: whether `node:sqlite` works in Electron's utility
   process. The first task checks it (see Risks).
2. **Tauri.** A small Rust shell on the system web view (WebKit on the Mac, WebView2 on Windows, WebKitGTK on
   Linux). The shell is small and light, but it still has to ship a Node binary for the engine. Its native code would
   be Rust, a new language for the repo, and the pages would need checking in three browser engines.
3. **The Swift app with its views swapped for a web view.** The smallest change, but Mac only. Dropped: it misses the
   cross-platform request.
4. **Installing local `quail web` as a browser app (PWA).** Dropped: it can't start the engine, can't get real
   folder paths and can't hold its own macOS permissions.

Within Electron, there are two ways for the page to reach the engine:

- **A message channel, no port (picked, lead's call).** The page is served from a custom `quail://` scheme. Frames
  travel over a MessagePort that the main process hands to each of its own windows. Nothing listens on the network,
  which keeps the Mac helper's rule.
- **A localhost HTTP server with a per-launch secret** (`startWebServer` on 127.0.0.1). This needs less new code,
  but it opens a port with shell and screen access behind it. Dropped for the first anti-goal.

## Design

### Processes

- **Main process** (Electron): windows, menus, dialogs, notifications, the Dock, the `quail://` scheme, app state
  (recent folders, open windows). It holds no conversation.
- **Engine process**: one Electron `utilityProcess` running a `SessionHub`, the same class `quail web` uses. It
  holds every conversation for every window. It runs apart from the main process so a stuck turn or a crash never
  freezes a window. If it exits unexpectedly, the main process restarts it. Each window then shows that the engine
  stopped (the Mac app's notification) and reattaches, and the hub reopens saved conversations from disk.
- **Windows**: each window is the web client on `quail://app/…`, with its own route. Several windows share the one
  engine. This changes the Mac app's model of one engine per window, which existed to isolate crashes; the restart
  above covers that.
- **Closing a window** detaches its port from the hub and nothing more. The hub already keeps a conversation running
  when its last client leaves, lets an approval wait with no deadline, and closes a conversation nobody watches only
  after 30 idle minutes, never during a turn (`detach` and `scheduleIdleClose` in src/desktop/hub.ts).
- **Quitting** closes the hub (`hub.closeAll()`, `closeDb()`) and waits at most five seconds, as the helper does;
  the app kills an engine still running a second after that. While a turn runs in any conversation, whether or not a
  window shows it, Quit asks first. Closing the last window doesn't quit on macOS.

### Attention: what needs the owner, across every conversation

A page sees only the conversations it follows, so a conversation whose window closed would raise nothing. The
engine therefore reports attention to the main process itself:

- The hub gains a **read-only observer** for every conversation's events: an approval is waiting or was answered, a
  turn started or finished, a turn failed. It doesn't count as a client, so idle closing still works, and it can't
  send anything to a conversation. hub.ts is a fail-closed file, so this is reviewed as a security change.
- The engine process forwards those events to the main process over the utility process's own channel
  (`process.parentPort`), and says when the engine itself stops.
- The main process keeps the totals and drives everything native from them: the Dock badge (approvals waiting in all
  conversations), the Dock bounce, notifications, and Quit's question (any turn running).
- **Notifications:** what each one says, and when to send one under `ui.notify` and `ui.notifyAfter`, comes from the
  pure function the page uses today (`notificationFor` in web/src/attention.ts), moved to a module both can import.
  The main process skips a notification when the focused window is showing that conversation. In desktop mode the
  page doesn't raise its own notifications, so nothing is announced twice.
- Clicking a notification brings forward a window showing that conversation, or opens one.

### The channel between a window and the engine

- The main process makes a `MessageChannelMain` for each window when its page loads. It gives one port to the engine
  and the other to the page through the preload script (`window.postMessage` with the port; the page takes it in a
  `message` listener).
- **Engine side:** a new transport beside `src/web/wschannel.ts`, serving one port as one hub client. It behaves
  the same way: hello first, `decodeFrame` on every message, the frame size limit, too many invalid frames closes
  it. There is no sign-in check: only the app's own windows get a port.
- **Page side:** the client's `Connection` (web/src/connection.ts) already takes a `socket` factory returning a
  `WebSocketLike`. Desktop mode passes one backed by the port, and `probeSignedIn` always answers yes.
- **Trust:** the transport, not any frame, marks its hub client as the operator. Operator clients may set the keys
  that `OPERATOR_ONLY` in src/desktop/data.ts refuses to a browser. The WebSocket transport never marks a client
  that way. A test shows a browser client still can't set them.

### The `quail://` scheme

- The scheme is registered as privileged (standard, secure) so the client's history routes (`/c/<id>`, `/sessions`)
  and secure-context APIs (clipboard, notifications) work.
- It serves `dist/web` with the same rules as `serveStatic` in src/web/server.ts: refuse `..`, backslashes, NUL
  bytes and paths that leave the folder after symlinks; give `index.html` for a path without an extension; send the
  same security headers. The path checks move to one shared pure function that both servers call.
- Links to http/https open in the default browser, never inside the app. A window can't navigate away from
  `quail://app`.

### The desktop bridge (preload)

The preload script exposes a small object, say `window.quailDesktop`, through `contextBridge`. Its presence is how
the page knows it is in the app. It offers:

- `chooseFolder()`: the native folder dialog; returns a path or nothing.
- `recentFolders()`: the recent folders with the mode each was opened in, newest first, and a way to forget one.
- `showing(conversationId)`: which conversation the window shows, so the main process can skip a notification the
  owner is already looking at and can bring the right window forward.
- `reveal(path)`: Reveal in Finder (Show in Folder elsewhere).
- `openSettingsFile()`: opens config.toml.
- `onCommand(fn)`: menu commands sent to the focused window (Stop, Allow Once, Decline, Reveal, New Conversation,
  Open Folder with a path).

Nothing on it runs commands, reads files or reaches the engine. That stays on the port, under the hub's rules.

### What the pages do differently in the app

These are switches in the same components, not copies:

- No Sign in, Enroll or Approve pages. The Devices part of Settings (passkeys and device tokens) is hidden; memory
  sync with quail.fly is still set up with `quail remote login` and keeps working, because the engine syncs as the
  terminal does.
- **Home:** the folder picker offers recent folders and "Choose folder…" instead of cloned projects. A chat with no
  folder starts in the home folder, as the Mac app's New Chat does.
- **Projects:** recent folders, each with Open, Continue (the folder's latest conversation, as `quail -c`), Reveal
  and Forget, plus Open Folder…. No clone or remove.
- **Settings:** operator-only settings are editable. It shows the config file's path with an Open button, the app
  and engine versions, and the engine's last output when it failed (the Mac app's Settings window had these).
- **Notifications and the badge** come from the main process (see Attention), not the page. The page's own
  notifications and tab-title count are off in desktop mode.

### Folders and the hub's roots

`SessionHub` runs a conversation only inside its roots. In the app the root is the owner's home folder, the same
reach the terminal has. The lead's reasoning: what keeps the model in check is each tool's path rules and the
approvals, not the hub's root, and the page only offers folders from the native dialog, a drop or the recent list. A
folder outside home (another volume) gets the hub's refusal, which names the folders quail may use. There is no
setting that adds roots (an earlier version of the refusal named a `web.roots` setting that never existed).

### The engine's environment

An app opened from Finder gets a minimal environment: a short PATH, no `LANG`, and none of the variables the owner
exports in ~/.zshrc. quail reads far more than PATH from its environment: provider keys (src/llm/providers.ts),
`$NAME` references in MCP servers' `env` (`expandEnvRefs` in src/util/childenv.ts), `BRAVE_API_KEY`,
`FIRECRAWL_API_KEY` and `HF_TOKEN`, the language servers' toolchain variables (`TOOLCHAIN_VARS`), and everything
the model's shell commands inherit.

So the engine gets **the login shell's whole environment**, the same one terminal quail would have (lead's call:
the app replaces the terminal for the same person on the same machine, so it holds the same secrets, and an
allow-list would drift from what quail reads). At startup the main process runs `$SHELL -ilc` once with a short
timeout, prints the environment NUL-separated, parses it, and starts the engine with it. When that fails or times
out, the engine gets the app's own environment plus the usual folders on PATH (`/opt/homebrew/bin`,
`/usr/local/bin`, `~/.local/bin`) and `LANG=en_US.UTF-8`, and the Health page says the shell's environment couldn't
be read and keys exported in ~/.zshrc are missing. config.toml and credentials.json are read from the usual quail
folders (src/paths.ts), so the app and the terminal share sessions, settings, keys and memory.

### Menus

They use Electron's roles where one exists, so they work on any platform:

- **Quail:** About, Settings… (⌘,) opens the Settings page, Quit (asks while a turn runs).
- **File:** New Conversation (⌘N), New Window (⇧⌘N), Open Folder… (⌘O), Open Recent, Close Window.
- **Edit:** the standard roles.
- **Conversation:** Stop (⌘.), Allow Once (⌘Return), Decline, Reveal in Finder (⇧⌘R). Enabled only when the focused
  window's page says they apply.
- **View:** reload and zoom. Developer tools only in development builds.
- **Window:** the standard roles.

Dropping a folder on the Dock icon, or choosing Quail in Finder's Open With, starts a conversation there in the
front window, or in a new window when none is open.

### macOS permissions

- The screen helper (src/screen) and the voice tools are launched from the engine process inside Quail.app, so macOS
  asks for, and records, Quail's permission.
- The app's Info.plist carries the usage strings for Apple Events (Reminders) and whatever screen capture needs.
  No microphone or speech-recognition strings: nothing in the app records audio (system Dictation asks on its own).
- Grants are tied to the app's code signature. A plain ad-hoc signature changes with every build, and macOS then
  forgets the grant. The build signs with one stable local identity (a self-signed code-signing certificate made
  once on this Mac), so a rebuild keeps the grants. Making that certificate is a one-time step in the docs.

### Building and running

- `npm run desktop` builds the CLI and the web client, bundles the main and preload scripts with esbuild, and
  starts Electron against the checkout (development).
- `npm run desktop:app` packages `dist/Quail-darwin-arm64/Quail.app` with the engine, `dist/web` and the production dependencies
  inside, and signs it with the local identity.
- New dependencies: `electron` (dev) and one packager (`@electron/packager`, or `electron-builder` if the packager
  falls short). Their reasons go in the commit body.
- The main process and preload live in their own top-level folder (for example `electron/`) with their own
  tsconfig, like `web/`. Nothing in `src/` imports them.

### Retiring the Swift app

This happens last, after the owner has used the new app and it covers every item in docs/desktop/swift-app.md's
"Using it":

- Remove `macos/`, `scripts/build-mac-app.mjs`, `scripts/mac-app-icon.swift` and the Mac step of
  `scripts/build-all.mjs`.
- Remove the stdio desktop helper (`src/desktop/main.ts`, `dist/desktop-helper.js`) and `scripts/bundle-helper.mjs`
  if nothing else uses them.
- Update the docs and tests that name them: docs/desktop/*, docs/web-seam.md, docs/architecture.md, README,
  test/desktop-docs-truth.test.ts, test/build-all.test.ts and the parity inventory's Mac destinations.
- The golden transcript fixtures (test/fixtures/desktop/v1) stay: they check `src/interaction/reduce.ts`, which the
  web client uses.
- docs/desktop/terminal-only.md keeps its contract, now saying what the desktop app does about each item.

### Testing

Logic is pulled out of Electron so vitest can call it directly:

- **Port transport:** against a real hub with fake ports. Hello, frame limits, invalid-frame cutoff, operator trust,
  and a browser client still refused operator-only keys.
- **Scheme path resolution:** the shared function, with the existing static-file cases.
- **Login-shell PATH parsing and its fallback.**
- **Menu enablement and the window-restore state** as pure functions.
- **Desktop mode in the page:** Home, Projects and Settings with a fake bridge.
- **Engine restart:** a page reattaches after its port closes and a new one arrives.
- **Attention:** with no client attached, a waiting approval and a finished turn still reach the observer. The
  observer can't act on a conversation, and it doesn't stop idle closing. The totals that drive the badge and Quit's
  question are a pure function of the observed events.

Electron itself isn't run in `npm run check`. A smoke script launches the packaged app headless, opens a
conversation through the bridge and checks a reply from the fake OpenAI server. The live check on the real model and
screen tool is done by hand, with the steps written down in docs/desktop/app.md.

## Risks to check first

1. **`node:sqlite` and tree-sitter WebAssembly in Electron's utility process.** A spike opens a WAL database, parses
   TypeScript with tree-sitter and runs a hub turn against the fake server inside a packaged app. If `node:sqlite` is
   missing, the engine runs as a child process on a bundled official Node instead (the recipe in
   docs/desktop/bundling.md), and the port becomes that child's stdio. The rest of the design is unchanged.
2. **Permission attribution.** The spike also runs the screen helper's `perms` command from the packaged app, to
   confirm macOS asks on Quail's behalf and the grant survives a rebuild with the stable signature.
3. **llama-server from the app.** The spike starts the local model from the app (quail's `[local]` auto-start) with
   the login-shell PATH, and checks its logs land in the data folder.

## Left to the builder

- The folder name for the Electron code, the bridge's exact names and the file split.
- The packager, if `@electron/packager` falls short.
- How the page tells the main process which Conversation menu items apply.
- The order of work. Expected order: the spike, then the port transport and operator trust, the scheme and the
  bridge, desktop mode in the pages, menus and notifications, packaging and signing, docs, and last the Swift app's
  removal.

## Reading of the request

"Screen recording", in the owner's words, is read as the screen tool (seeing and driving apps), which needs macOS's
Screen Recording permission. Recording the screen to video isn't part of this design.
