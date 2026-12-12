# The front-end seam

quail has three front ends: the terminal UI (Ink, in `src/ui`), the Mac app (SwiftUI, in `macos/`) and the browser
client behind `quail web` (React, in `web/`). This page records where each attaches and which layers they share.

## The layers

| Layer | Where | Knows about |
|---|---|---|
| Engine | `src/agent`, `src/modes`, `src/tools`, `src/store` | sessions, tools, models; no front end |
| Interaction | `src/interaction` | what a front end shows and accepts: transcript blocks (`blocks.ts`, `reduce.ts`), approval answers (`approvals.ts`), slash commands (`commands.ts`), input rules, replay of a saved session |
| Desktop protocol | `src/desktop` | the JSON-lines protocol the Mac app speaks to its helper (`protocol/`), the session host, the approval broker, the session hub that runs many conversations (`hub.ts`) and the pages' data methods (`data.ts`) |
| Terminal UI | `src/ui` | Ink and React |
| Mac app | `macos/` | SwiftUI; talks only to the desktop helper |
| Web server | `src/web` | passkeys, sessions and device tokens (`auth.ts`, `passkeys.ts`), the socket (`wschannel.ts`), memory sync and device links (`api.ts`) |
| Browser client | `web/` | React; imports only `src/interaction` and `src/desktop/protocol` (`test/web-build.test.ts`) |

`src/interaction` and `src/desktop` must not import Ink, React or anything in `src/ui`, and hold no `.tsx` files.
`test/layering.test.ts` fails if they do.

## How the web front end attaches

The desktop protocol is transport-neutral: frames are JSON objects with a size limit
(`src/desktop/protocol/frames.ts`), and neither the session host (`src/desktop/host.ts`) nor the hub
(`src/desktop/hub.ts`) cares where they come from. The Mac helper carries them over stdin and stdout; `quail web`
carries the same frames over a WebSocket, with the hub behind it so a tab can leave and come back to a running turn.
The browser renders `src/interaction`'s blocks with the same reducer the terminal and the Mac app use.

The hub fails closed: a conversation runs only in a folder inside its roots after symlinks are resolved, a client
acts only on conversations it opened or attached to, and an approval is answered once whichever tab answers it.
Settings that widen what runs without a person (auto-approval, the sandbox, permissions, `local.*`) can't be changed
from a browser.

Two kinds of sign-in reach the server. A passkey sign-in (the session cookie) may do anything: open the socket,
approve a device, sign devices out. A device token (`quail remote login`, `quail web token`) only syncs memory
through `/api/memory/*`. An open socket checks its sign-in before each request and every 30 seconds.

## Memory sync

The cloud's database is home and decides the order. The Mac pushes the journal events it hasn't sent, then pulls
everything after its cursor (`src/memory/sync.ts`); each memory takes its latest event's record in the server's
order, so both sides settle the same way and the losing change stays in the history.

