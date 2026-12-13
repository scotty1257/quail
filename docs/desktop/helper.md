# The desktop helper

The Mac app runs quail's engine in a separate Node process, the desktop helper. This page covers how the app starts
it, what it says on each stream, and when it exits.

## Starting it

The app starts the helper with the bundled Node:

    node dist/desktop-helper.js

The working directory can be anywhere: the helper takes each session's folder from the app's `session.open` request.
The app connects stdin and stdout as pipes. Stdin is the app's requests; stdout is the helper's replies and events.

## The handshake

The first frame the app sends must be `hello`. The helper answers with `ready`, which carries its protocol version, its
engine version, its capabilities and the largest frame it accepts (1 MiB). Until then it answers any request with an
`invalid` reply, which tells the app to send `hello` first.

A `hello` from another protocol major gets a `reject` frame with code `incompatible`, and the helper exits with code 1.
The message says to reinstall the app so the two match.

## Stdout is protocol only

Stdout carries one JSON frame per line and nothing else. The app reads each line as a frame and refuses a line that is
not one, so a stray `console.log` in the engine would break the session. The helper therefore sends everything the
engine prints (`console.*` and direct writes to stdout) to stderr.

Stderr is free-form logs for a developer. The app does not parse it.

## When the helper exits

- The app closes stdin: the helper closes the session, saves it and the database, and exits with code 0.
- The helper gets SIGTERM or SIGHUP: it does the same and exits with code 0.
- The app sends an incompatible `hello`: the helper sends `reject` and exits with code 1.

Closing takes at most five seconds. After that the helper exits without waiting for the rest, so a stuck turn cannot
hold the database open for longer than that.

The helper never opens a listening socket. It talks only over its stdin and stdout.

## Protocol 1.1

1.1 adds to 1.0 without changing any 1.0 shape, so a 1.0 app keeps working.

- `turn.submit` takes `queue: true`: while a turn runs, the message waits and runs when the turn ends, as in the
  terminal. `queue.recall` gives the newest waiting message back. A `queue.updated` event lists what waits.
- `command.invoke` runs a slash command. What it prints arrives as `command.output` (Markdown); a command that asks
  (`/model` with no name, `/rewind`) sends `prompt.requested` and waits for `prompt.answer`, which accepts only an
  offered value or `null` to cancel. Copy, save and "open settings" arrive as `client.effect`, because only the client
  can do them. `/retry` and `/rewind` send `transcript.reset` before the rewritten conversation.
- The capability `hub` belongs to the session hub behind `quail web` (`src/desktop/hub.ts`), not to this helper. The hub
  runs many conversations in one process and keeps the last 5000 event frames of each. `session.attach` follows a
  conversation from a given seq: the reply is a snapshot, and the missed frames follow it. When the hub no longer holds
  them, the reply says `reset: true` and the saved conversation follows instead. `session.live` lists the running
  conversations. The hub runs a conversation only in a folder inside its roots, after symlinks are resolved, and a
  conversation nobody watches is saved and closed after 30 minutes.

## Protocol 1.2

1.2 adds the 3D viewer, capability `viewer3d`. Only the hub offers it; this helper does not, and answers its methods
`unavailable`.

- `viewer.scene` (event) carries the whole scene whenever it changes, with `meshId`, the part file's fingerprint. Both
  are null with no part open, or when a deny rule covers the part. The attach snapshot carries the current one as
  `viewer: { scene, meshId }`, and the hub keeps no `viewer.scene` in its replay buffer.
- `viewer.mesh` is answered with a reply `{ meshId, bytes }` and then one binary message to that client alone: the
  part as `encodePart` in `src/model3d/wire.ts` lays it out, read with `decodePart`. A part over 64 MiB, or a client
  that takes no binary, gets an error in words instead. Binary from a client is still an invalid frame.
- `viewer.snapshot.requested` (event, never replayed) asks every following client to draw; the first `viewer.snapshot`
  answer under its `snapshotId` wins, and a later or unknown one is answered `stale`. The engine gives up after 15
  seconds.
- `viewer.camera`, `viewer.clip` (the scene's clip shape, or null for none), `viewer.select` and `viewer.flag` carry
  the owner's actions, so a snapshot shows what the owner's pane shows. Piece names are checked against the
  open part first; an unknown one is an `invalid` reply and changes nothing.
