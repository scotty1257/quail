# The front-end seam

quail has three front ends: the terminal UI (Ink, in `src/ui`), the browser client (React, in `web/`) and the SwiftUI
Mac app (in `macos/`). The browser client has two homes: `quail web` serves it to a browser, and the desktop app
(Electron, in `electron/`, see docs/desktop/app.md) shows it in its windows, which replaces the SwiftUI app. This page
records where each attaches and which layers they share.

## The layers

| Layer | Where | Knows about |
|---|---|---|
| Engine | `src/agent`, `src/modes`, `src/tools`, `src/store` | sessions, tools, models; no front end |
| Interaction | `src/interaction` | what a front end shows and accepts: transcript blocks (`blocks.ts`, `reduce.ts`), approval answers (`approvals.ts`), slash commands (`commands.ts`), input rules, replay of a saved session |
| Desktop protocol | `src/engine` | the protocol every front end but the terminal speaks (`protocol/`), the frame loop any transport serves (`channel.ts`), the session host, the approval broker, the session hub that runs many conversations (`hub.ts`) and the pages' data methods (`data.ts`) |
| Terminal UI | `src/ui` | Ink and React |
| Mac app | `macos/` | SwiftUI; talks only to the desktop helper. Replaced by the desktop app |
| Desktop app | `electron/` | Electron's main process (windows, menus, the Dock, notifications, the `quail://` scheme) and the engine it runs in a utility process (`engine.ts`, one hub for every window). Nothing in `src/` imports it |
| iPhone app | `ios/` | SwiftUI and WebKit. Shows the browser client from the server's address in one web view; its rules are the pure Swift package `ios/QuailKit`. Speaks no protocol of its own |
| Web server | `src/web` | passkeys, sessions and device tokens (`auth.ts`, `passkeys.ts`), the socket (`wschannel.ts`), memory sync and device links (`api.ts`) |
| Browser client | `web/` | React; imports only `src/interaction` and `src/engine/protocol` (`test/web-build.test.ts`) |

`src/interaction` and `src/engine` must not import Ink, React or anything in `src/ui`, and hold no `.tsx` files.
`test/layering.test.ts` fails if they do.

## How the web front end attaches

The desktop protocol is transport-neutral: frames are JSON objects with a size limit
(`src/engine/protocol/frames.ts`), and neither the session host (`src/engine/host.ts`) nor the hub
(`src/engine/hub.ts`) cares where they come from. The Mac helper carries them over stdin and stdout; `quail web`
carries the same frames over a WebSocket, with the hub behind it so a tab can leave and come back to a running turn.
The socket and the desktop app's ports are both served by `serveChannel` (`src/engine/channel.ts`), so the hello,
the size limit and the invalid-frame cut-off are one piece of code for both. The browser renders `src/interaction`'s blocks with the same reducer the terminal and
the Mac app use.

The hub fails closed: a conversation runs only in a folder inside its roots after symlinks are resolved, a client
acts only on conversations it opened or attached to, and an approval is answered once whichever tab answers it.
Settings that widen what runs without a person (auto-approval, the sandbox, permissions, `local.*`) can't be changed
from a browser, and neither can what the assistant does, looks at and shares, its model and the mail account
(`assistant.*`, `sources.*`, `share.*`, `models.assistant`, `mail.*`), nor what `/tune` has a local model load with. The
scheduled questions (`schedules.*`), which make macOS run quail later by itself, are neither shown to a browser nor
changed from one.

## How the desktop app attaches

The desktop app serves the same client from a `quail://app` scheme and runs one hub in an Electron utility process
(`electron/engine.ts`). Nothing listens on the network. When a window's page loads, the main process makes a
MessageChannel, hands one end to the engine and the other to that window through its preload, and the engine serves
its end with `serveChannel`. Only the app's own windows get a port, so the engine marks those clients as the
operator: they may change the settings a browser can't. That trust comes from the transport (`attach(out, { operator:
true })`), never from anything a frame says, and the WebSocket transport never sets it. A read-only observer on the
hub tells the main process about approvals and turns in every conversation, which drives the Dock badge,
notifications and Quit's question even for conversations no window shows. It hears what happens and not the history a
reopened conversation replays, so an old turn is never announced as news.

Every client is also told, in a `live` frame, when any conversation starts or stops running or waiting for its owner,
so the sidebar marks the ones no window shows, and in quail web the tab's title counts those that wait and a hidden tab
notifies you of them (`web/src/attention.ts`). The frame holds the conversation's id and those two facts, which
`session.live` already tells any client; a conversation's events still go only to the clients that follow it.

## How the iPhone app attaches

The app loads the browser client from quail web itself, so to the server it is one more browser: the same page, cookie,
socket and Origin check. Only signing in differs. A web view can't use passkeys without Apple's paid program, so the app
opens `/app-signin` in Safari's sign-in sheet with a PKCE challenge; the owner confirms there with their passkey, the
page gets a one-time code (`POST /api/app/code`) and hands it to the app, and the app trades it, with the verifier only
it holds, for a session of its own (`POST /api/app/redeem`, `src/web/applink.ts`). The session belongs to the passkey
that approved it, so removing that passkey signs the app out. When the page finds itself signed out inside the app it
says so through `web/src/iosapp.ts`, and the app shows its own signed-out screen.

## Signing in to quail web

Two kinds of sign-in reach the server. A passkey sign-in (the session cookie) may do anything: open the socket,
approve a device, sign devices out. A device token (`quail remote login`, `quail web token`) only syncs memory
through `/api/memory/*`. An open socket checks its sign-in before each request and every 30 seconds.

## Memory sync

The cloud's database is home and decides the order. The Mac pushes the journal events it hasn't sent, then pulls
everything after its cursor (`src/memory/sync.ts`); each memory takes its latest event's record in the server's
order, so both sides settle the same way and the losing change stays in the history.

