# The front-end seam

quail has two front ends today: the terminal UI (Ink, in `src/ui`) and the Mac app (SwiftUI, in `macos/`). A web
interface is **not built and not planned for now**. This page records where a third front end would attach, so the
code keeps that option open without anyone building it.

## The layers

| Layer | Where | Knows about |
|---|---|---|
| Engine | `src/agent`, `src/modes`, `src/tools`, `src/store` | sessions, tools, models; no front end |
| Interaction | `src/interaction` | what a front end shows and accepts: transcript blocks (`blocks.ts`, `reduce.ts`), approval answers (`approvals.ts`), slash commands (`commands.ts`), input rules, replay of a saved session |
| Desktop protocol | `src/desktop` | the JSON-lines protocol the Mac app speaks to its helper (`protocol/`), the session host and the approval broker |
| Terminal UI | `src/ui` | Ink and React |
| Mac app | `macos/` | SwiftUI; talks only to the desktop helper |

`src/interaction` and `src/desktop` must not import Ink, React or anything in `src/ui`, and hold no `.tsx` files.
`test/layering.test.ts` fails if they do.

## How a web front end would attach

The desktop protocol is already transport-neutral: frames are JSON objects with a size limit
(`src/desktop/protocol/frames.ts`), the helper reads them from stdin and writes them to stdout
(`src/desktop/transport.ts`), and the session host (`src/desktop/host.ts`) does not care where they come from. A web
front end would put the same frames on a WebSocket served next to `quail serve`, and render `src/interaction`'s
blocks in the browser, as the Mac app's QuailStore does in Swift.

Before that could ship, it would need what `quail serve` has (a token, loopback-only Host and Origin checks; see the
README) and a decision about approvals from a browser tab. Neither is designed yet.
