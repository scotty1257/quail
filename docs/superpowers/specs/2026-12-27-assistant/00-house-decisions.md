# House decisions (the lead's; designers build on these and may overturn one only with evidence, saying so at the top)

The owner asked for six features, "absolutely max capability", and allows remote models for assistant work. One owner,
one 48 GB Mac on macOS 27, plus the same engine on Fly.io (`quail web`). Breaking changes are fine; other users,
other systems and migrations don't matter.

1. **The code decides, the model proposes.** Whether an action runs is decided by a pure function outside the model
   (`src/autonomy/`). No model output, and nothing a model read, can grant, widen or trigger authority on its own.
   Everything fails closed: an unreadable row, an empty table after a damaged database, an unknown label = ask/refuse.
2. **Everything new is off until the owner turns it on**, one switch per source and per ability. Recording has a
   visible state. One pause switch stops all of it (keeper, recorder, missions, live voice) from every surface.
3. **One keeper, no second daemon.** A `Keeper` loop runs inside a long-lived engine process: Quail.app's engine
   (opened at login) or `quail web` on Fly. `quail keep` runs it in a terminal. Work is claimed in SQLite by a lease
   with an expiry, so two engines never do one job twice. launchd is used only to open the app, and as schedules use it.
   The Mac and Fly have separate databases (only memory syncs today). A mission lives where it was made.
4. **One event path.** Every source (calendar, reminders, mail, messages, weather, app activity, mission waits,
   schedules) writes typed rows to one `inbox` table with a source, an external id, a time and an integrity label. Initiative,
   missions and recall all read it. No feature polls a source on its own.
5. **Mail is IMAP IDLE + SMTP** (`imapflow`, `nodemailer`) with an app password the owner enters himself or herself in a
   setup command, so one path serves the Mac and Fly and needs no Full Disk Access. The credential that sends is
   reachable only from the approved-effect executor, never from the reader or a tool.
6. **Messages, contacts, app activity, calendar changes, screen text, demonstration recording and call audio come from one
   signed Swift helper, `quail-sense`** (long-running, NDJSON on stdio, one subcommand per job), beside the existing
   screen helper. It returns narrow typed records, and does privacy gating before anything reaches disk. If Full Disk
   Access is needed (Messages), the grant goes to the helper, never to Quail.app or node; and the known hole is closed
   first: Messages, Mail, Safari and other browsers' data, contacts and calendars join the secret paths, taint a
   conversation, and are unreadable in the command sandbox.
7. **Models.** A new role `models.assistant` (empty = the chat model) runs initiative, missions, recall answers and the
   demonstration compiler; hosted is expected. `models.fast` triages. Prompt caching on OpenRouter for Claude is added
   (`cache_control`, `session_id`), measured in tests by request shape. What may leave the Mac is an owner setting per
   data type (`calendar, mail, messages, screenText, screenImages, audio, files`), default: calendar only; when the
   assistant model is hosted and a type isn't allowed, that content is withheld and the owner is told what was left out.
   The rule that no tool picture goes to a hosted model stays, with this one explicit exception.
8. **The local model's frozen prefix isn't disturbed** for modes that exist today beyond at most two new chat tools.
   Background sessions (initiative, mission, recall answer, demonstration) have their own small tool sets and prompts,
   built by `createSession` with a purpose. No fifth mode.
9. **Live voice holds the provider's socket in the engine.** Audio goes page <-> engine over quail's own WebSocket; the page's
   CSP and Electron's WebRTC policy stay as they are. A `LiveTransport` interface with OpenRouter realtime (WebSocket,
   existing key) as the first hosted transport; whisper + Caramel-2 stays as the local cascade and must gain barge-in too.
   Delegation: the voice model talks, a normal quail session does the work. Speech never approves a risky action.
10. **Effects are rows before they are acts.** Anything that leaves a mark outside quail goes: frozen arguments + digest
    -> `effects` row (intended -> sending -> done | unknown) -> act -> receipt. Keys come from code. Unknown is never
    retried blindly.
11. **Three surfaces**: terminal, quail web, Quail.app, sharing wording and logic from `src/interaction/`. One new page,
    "Assistant", holds what waits for a decision, missions, what quail did (receipts, undo), grants, and the switches.
    docs/web/browser-contract.md says what a browser can't do. A standing grant needs the desktop app, the terminal, or
    a fresh passkey check on the web.
12. **Tests**: fake mail server, fake quail-sense (scripted NDJSON), fake live transport, fake clock. No test touches the Mac's
    permissions, the network or the owner's data. The home guard means the keeper must not write to the real
    folders while `npm run check` runs: design the pause handshake.
13. **Out**: anything that needs Apple's paid developer program; recording other people without notice; bypassing a
    permission; new cloud services beyond OpenRouter and the owner's own mail.
