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
