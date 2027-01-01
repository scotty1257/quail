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
  terminal. `queue.recall` gives the newest waiting message back, or the one at `index` with the words `text` (both
  or neither), to edit or drop. A `queue.updated` event lists what waits. What waits when the owner stops a
  turn or a command is held back: none of it is sent, whatever else runs, until the client sends one (`queue.send`,
  protocol 1.20), and the ones held back with it then follow it. A message queued after that is not held back by them:
  it runs when its turn ends, and sending it leaves them waiting. What waits is saved with the conversation: when it is
  opened again, a `queue.updated` event follows its replay, and all of it is held back in the same way. Another engine
  (`quail web` beside the app) that has the same conversation open lists the same messages, and each goes once: after a
  turn of the engine it was sent to, or when a client of either sends it. While both have it open, `/clear` in one
  leaves them with the conversation; otherwise they go along to the new one.
- `command.invoke` runs a slash command. What it prints arrives as `command.output` (Markdown; since 1.35 with
  `drawing`, a job id, when `/image` has started a picture that the client can show as it is drawn); a command that asks
  (`/model` with no name, `/rewind`) sends `prompt.requested` and waits for `prompt.answer`, which accepts only an
  offered value or `null` to cancel. Copy, save and "open settings" arrive as `client.effect`, because only the client
  can do them. `/retry`, `/delete` and `/rewind` send `transcript.reset` before the rewritten conversation.
- The capability `hub` belongs to the session hub behind `quail web` (`src/engine/hub.ts`), not to this helper. The hub
  runs many conversations in one process and keeps the last 5000 event frames of each. `session.attach` follows a
  conversation from a given seq: the reply is a snapshot, and the missed frames follow it. When the hub no longer holds
  them, the reply says `reset: true` and the saved conversation follows instead. `session.live` lists the running
  conversations. The hub runs a conversation only in a folder inside its roots, after symlinks are resolved, and a
  conversation nobody watches is saved and closed after 30 minutes.

## Protocol 1.2

1.2 adds to 1.1 without changing any earlier shape.

- `session.share` takes a `format` (`html` or `markdown`) and replies with the whole conversation as the file `/export`
  writes: `{ name, mime, text }`. It changes nothing. While a turn runs it answers `busy`, as `/export` waits for the
  turn to end. A document that would not fit in one frame is refused with `tooLarge`, never cut short.
- A `client.effect` that saves a file carries an optional `mime` (`text/html` for `/export html`). A save that would
  not fit in one frame is not sent: the conversation gets a notice that says so instead.

## Protocol 1.3

1.3 adds to 1.2 without changing any earlier shape.

- Each row of `sessions.list` carries an optional `description`: one sentence about the conversation, taken from its
  saved episode summary or else from the first message the owner typed. A title is the start of that same message
  until the owner renames the conversation, so under such a title the description is what follows it, behind an
  ellipsis ("… without a trailing newline? Fix it and add a test"). A row with nothing to add to its title has
  none. It costs no model call. A conversation whose saved messages are damaged has "Its saved messages are damaged
  and cannot be read." as its description, whatever its episode says: `session.attach` and `session.open` refuse
  it with `unavailable`, and `sessions.delete` deletes it.
- `sessions.inspect` takes a `sessionId` and replies with that row as `session`, the number of `messages` there are
  to read, and the `first` message the owner typed and the `last` message of either side, each cut to 600 characters.
  It reads the saved conversation and opens nothing. The id must be whole, as for `sessions.delete`. A conversation
  whose saved messages cannot be read is refused with `unavailable`.
- An `event` frame carries an optional `at`: when its body happened, in whole milliseconds since 1970. The engine
  stamps every live frame. A line replayed from a saved conversation carries the time its message was saved with
  (the owner's message and quail's reply each keep one), and none for a message saved before times were kept. A client
  shows it beside the message and makes none up.
- `status.changed`, and the replies to `session.open`, `session.snapshot` and `session.attach`, carry how full the
  context is: `contextUsed` (the tokens the conversation holds as the engine counts them: what the server measured
  for the last prompt and its reply, the number the terminal's status line is drawn from; a resumed conversation starts
  with the count it was saved with; 0 until the first reply of a new conversation is measured, and after `/clear`,
  `/retry`, `/edit`, `/delete` (or `session.revise`) and a `/rewind` that trims the conversation), `contextLimit` (the window the engine budgets for the session's model, from `[context]`) and
  `contextCompactAt` (the count past which it summarises before the next request). These are a client's only source
  for its meter: a `status.changed` follows every change, so during a turn one comes after each `assistant` event
  and each `compacted` event, when a turn moves to the heavy model and back, and after a command that changes the
  conversation or its model. A `request` event's `promptTokens` is an estimate made before the server has counted
  anything (about 1.2 times the measured count on the development Mac) and is not the count. A window that is not a
  whole number above zero is left out with the compaction point, and a client then shows the count alone.
- A `compacted` event's `before` is how full the usable context was when the summary started, as a share: 0.867 is
  87%, and a context that overflowed is above 1. A client prints it as a percentage. (It was declared a whole count,
  which no real value met, so the stdio transport refused the frame.) A `compacting` with no `compacted` before the
  next `request` or the end of the turn is a summary that did not finish: nothing was summarised.
- A `tool_end` event's `result` carries an optional `map` when the tool found places or a route:
  `{ kind: "map", points: [{ lat, lon, label }], origin?, route?, travel?, distance?, duration? }`. It has at least
  one point or an `origin` (a point with `you: boolean`, where the tool measured from), at most 50 points, and a
  `route` of 2 to 500 vertices (`[lat, lon]` pairs). Every coordinate is in range. Every `label` is one line of plain
  text of at most 80 UTF-16 units, with no control character and none of the marks that turn the reading direction
  round (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069). `travel` is `car`, `bike` or `foot`;
  `distance` (metres) and `duration` (seconds) are the route's own, each from 0 to 100,000,000. Unlike the rest of a
  tool result it is strict: a frame whose map has an unknown key or a value out of range is refused. The model never
  sees it. A line replayed from a saved conversation carries the map its result was saved with.
- A `tool_end` event's `result` carries an optional `sources` when a search found pages: `[{ title, url }]`, 1 to 20
  of them, numbered by position from 1 as the model was given them, so a client can link an answer's `[1]` to the
  first. Every `url` is an http or https address of at most 2048 UTF-16 units, with no user name or password, written
  exactly as the WHATWG URL parser writes it; every `title` is one line of plain text of at most 200 UTF-16 units, held
  to the same rules as a map label (it may be empty). Like the map it is strict: a frame whose sources break a rule is
  refused. The automatic web search before an answer carries them on its `web_search` row too. The model never sees
  them, and a line replayed from a saved conversation carries the sources its result was saved with.
- `turn.ended` carries an optional `turn`: the number of the message that turn stored, among the ones the owner
  typed, 1 for the first. It comes when the turn ends, live or replayed, because only then is the message known to be
  in the conversation: a turn whose message a `UserPromptSubmit` hook blocked ends with no `turn`, and so does a `!`
  shell run. Messages quail sends itself (plan feedback, automatic checks) are never counted. The number does not
  change when older turns are summarised to save context, and a replayed conversation carries the same numbers as
  the live turns did, so a client keeps the number with the message that started the turn (the shared reducer puts
  it on the user block). The numbers stay the same when the conversation is closed and opened again, except in one
  an older quail summarised, which counts from the first message it still holds; so read the number from the events
  and never work it out from a position on the screen.
- `session.revise` takes a `sessionId`, an `action` and optionally a `turn` number and a `text`, and changes an idle
  conversation at that message:

  | `action` | `turn`                        | `text`          | What happens                                             |
  | -------- | ----------------------------- | --------------- | -------------------------------------------------------- |
  | `retry`  | the last message, or left out | ignored         | the last answer goes, the turn's files are put back, and it runs again |
  | `edit`   | any; left out means the last  | the new message | the message and all after it go, and `text` runs in its place |
  | `delete` | any; left out means the last  | ignored         | the message, its answer and all after it go              |

  The reply is `{ action, turn, later }`, where `later` counts the owner's messages after `turn` that went with it.
  Before the reply every attached client receives `transcript.reset`, the conversation that is left as replayed
  turns, and a notice that says what happened ("Deleted message 2 and the message after it."); for `retry` and
  `edit` the new turn follows as usual. `delete` never asks: a client asks its owner first (the `/delete` command
  does, through a prompt). Only `retry` puts files back. `edit` and `delete` leave the files the dropped turns
  changed as they are, and the notice says so and names `/rewind`.

  A refusal changes nothing and its `message` is a sentence to show as it is:

  | Code          | When                                                                                          |
  | ------------- | --------------------------------------------------------------------------------------------- |
  | `busy`        | a turn is running, or a command that changes the conversation (`/compact`) has not finished   |
  | `invalid`     | an `edit` with no text                                                                        |
  | `notFound`    | a number that names no message                                                                |
  | `stale`       | a `retry` of a message that is no longer the last, or a conversation that someone else changed while this request was being prepared |
  | `unavailable` | a message that was summarised away; a conversation quail cannot cut cleanly there; a message that would not be sent (a `UserPromptSubmit` hook blocks it); a `retry` whose files changed outside quail |

  Whatever can refuse the new message is asked before anything is cut, so a refused `edit` or `retry` leaves the
  conversation and its saved copy as they were. While a command that changes the conversation runs, `turn.submit`
  is refused with `busy` too, or waits with `queue: true`, as during a turn.
- `status.changed` carries an optional `busy` when a command that holds the conversation (`/compact` while it writes
  its summary) starts, `true`, and when it ends or is stopped, `false`. A turn says the same with `turn.started` and
  `turn.ended`; a frame without `busy` says nothing about it. A client attaching while such a command runs gets
  `busy: true` in the reply, and the frames that follow end with a `status.changed` that says so after the last
  turn's `turn.ended`. `turn.interrupt` stops the command as it stops a turn, and as after a stopped turn a message
  waiting with `queue: true` does not start on its own.

## Protocol 1.4

1.4 adds to 1.3 without changing any earlier shape: the 3D viewer, capability `viewer3d`. Only the hub offers it;
this helper does not, and answers its methods `unavailable`.

- `viewer.scene` (event) carries the whole scene whenever it changes, with `meshId`, the part file's fingerprint. Both
  are null with no part open, or when a deny rule covers the part. The attach snapshot carries the current one as
  `viewer: { scene, meshId }`, and the hub keeps no `viewer.scene` in its replay buffer.
- `viewer.mesh` is answered with a reply `{ meshId, bytes }` and then one binary message to that client alone: the
  part as `encodePart` in `src/model3d/wire.ts` lays it out, read with `decodePart`. A part over 64 MiB, or a client
  that takes no binary, gets an error in words instead. Binary from a client is still an invalid frame.
- `viewer.snapshot.requested` (event, never replayed) asks every following client to draw; the first `viewer.snapshot`
  picture under its `snapshotId` wins, and a later or unknown one is answered `stale`. A client that can't draw it
  answers with `error`, which counts once every client that followed when it was asked has answered. The engine gives
  up after 15 seconds, with the first such error if there is one.
- `viewer.camera`, `viewer.clip` (the scene's clip shape, or null for none), `viewer.select` and `viewer.flag` carry
  the owner's actions, so a snapshot shows what the owner's pane shows. Piece names are checked against the
  open part first; an unknown one is an `invalid` reply and changes nothing.

## Protocol 1.5

1.5 adds to 1.4 without changing any earlier shape. Its voice methods and the capability `voice` belong to the hub
(see `src/engine/voice.ts`); this helper does not offer them. These reach every client:

- The hub's `session.attach` takes an optional `generation`, a non-empty string. Every hub reply to `session.open` and
  `session.attach` carries one for the engine running the conversation, which changes when the conversation is closed
  (idle, or a restart) and reopened, because the new engine numbers its frames from 1 again. A client keeps the
  generation beside its last seq and sends both on attach; a client whose generation differs, or that sends none with
  `afterSeq` above 0, gets `reset: true` and the saved conversation as a replay. Only a client of the same engine
  gets just the frames it missed. A client that gets a new generation from an open of a conversation it already holds
  should start that conversation over too.
- A reset replay ends with the decisions still waiting: each `approval.requested` and `prompt.requested` the owner has
  not answered, in that order, after the saved messages (and after the `status.changed` that a holding command sends).
  An answered or withdrawn one is not in it. The attach reply's `pendingDecisions` names the same approvals.
- A `tool_end` event's `result` carries an optional `warning: true` when the call did its job but a check that ran
  after it failed and the model was told to fix it: the automatic check after an edit (summary `… · check failed`) or
  the language server's compiler errors (`… · 1 error`). The call is neither a clean success nor a failure, so a
  client should draw it apart from both. It is never sent together with `isError`. A call replayed from a saved
  conversation has none, because the saved conversation does not keep it.
- A `notice` event carries an optional `tone: "info"` when it only reports a step quail took on its own and nothing
  went wrong: the finish check, "Continue", "Try it", and keeping thinking fixed after a switch made the model re-read
  the conversation. Without it a notice is a warning, as before. Later versions add tones; one a version does not have
  is refused.
- `sessions.pin` (hub only, as the other data methods) takes a `sessionId` and `pinned`, true or false, and pins that
  saved conversation to the top of the lists or unpins it; the reply is `{ pinned }`. The id must be whole, as for
  `sessions.delete`. Pinning changes nothing else about the conversation: its `updated` time stays. `sessions.list`
  sends the pinned conversations first, most recently pinned first and however old, then the newest of the rest,
  `limit` in all; a search's hits keep their own order. A pinned row carries `pinnedAt`, when it was pinned, in
  milliseconds since 1970.
- A row `sessions.list` sends for a `query` that found the words in the conversation's messages, and not in its
  title, carries `snippet`: about 120 characters of the first message that holds them, round the words, with its
  whitespace run together and an ellipsis at each end that was cut. A user's message is searched without the context,
  git status, web results, reminder, API hints and files quail added to it, and a tool's result without the reminder
  and API hints, so words only in those find nothing; a compaction summary's text and a `!` command's output are
  searched, as records of the conversation. Finding the line costs the search no second reading of the messages.

## Protocol 1.6

1.6 adds one optional field and changes no earlier shape. `status.changed` carries `title`, the conversation's title,
when it has one. A rename of the open conversation (`sessions.rename` on the hub) sends a `status.changed` with the new
title, so every page following it shows the name.

## Protocol 1.7

1.7 adds one method and changes no earlier shape. `session.diff` takes a `scope` (`session` or `turn`) and replies
with what the conversation changed in its folder, as `/diff` and `/diff turn` show it: `{ heading, patch, truncated? }`.
`heading` says what the patch covers ("Changes this session"), or, with an empty patch, why there is none ("No changes
this session"). With no checkpoints it compares the working tree with git's HEAD, as `/diff` does. It changes nothing
and answers while a turn runs. A patch too big for one frame is cut after the last whole file that fits, and the
reply says `truncated: true`; a failure to read the checkpoints answers `unavailable`.

## Protocol 1.8

1.8 adds one optional field and changes no earlier shape. After the sandbox blocks a command, quail asks whether to run
it again outside the sandbox, and that `approval.requested` carries `rerunPrefix`: the start of the command (`npm
install -g`) that answering `always` stops asking about for the rest of the session. A client words that answer with
it, as the terminal does ("Yes, and don't ask again for commands starting npm install -g this session"). It is sent only
for such a rerun when it offers `always`. A rerun that remembers nothing (after a secret read, or when the command's
program could be a file the model wrote) offers no `always` and has no `rerunPrefix`.

## Protocol 1.15

1.15 adds one method and one surface, and changes no earlier shape. `session.context` takes a `sessionId` and replies
with where that conversation's context goes, as `/context` shows it in the terminal: `{ used, measured, budget,
compactAt?, free, buffer, images, categories, largest }`. Each of `categories` is `{ id, name, tokens, parts }`, with
an `id` of `system`, `tools`, `messages` or `added` and `parts` of `{ name, tokens }`, largest first. The categories'
tokens add up to `used`, and each category's parts to the category. `measured` is false until a request has run, when
the numbers are quail's estimate. It carries names and counts, not messages: the only text from the conversation is
the first 50 characters of a tool result named in `largest`. It changes nothing and answers while a turn runs.

On the hub, `/context` sends a `client.effect` that opens the surface `context`, and the page asks for
`session.context` itself. The stdio helper still answers `/context` with a `command.output` report.

## Protocol 1.16

1.16 adds one optional parameter and one optional field, and changes no earlier shape. `command.list` takes an
optional `sessionId`, and its reply adds `own`: the skills, custom commands and MCP prompts that `/name` runs, as
`{ name, help, source }` with a `source` of `skill`, `command` or `mcp`. The order and the rules are the terminal's
`/help`: custom commands no built-in takes, then skills no built-in or custom command takes, then MCP prompts. `help`
is the description alone. `commands` still holds only the built-ins.

Without `sessionId` the list holds the user's and turned-on plugins' commands and skills, never a project's. With it,
it adds that conversation's project commands, and its project skills once the project is trusted. A `sessionId` that
names no conversation, or on the hub one the client doesn't follow, is refused as `notFound`; a client then asks again
without it. An engine before 1.16 refuses the parameter as `invalid`.

A project skill typed before it is trusted (`command.invoke`) is refused with a sentence saying it waits for `/trust`,
not as an unknown command, and `/help` in a client lists the owner's commands as the terminal does.

## Protocol 1.18

1.18 adds one optional field and changes no earlier shape. A `tool_end` event's `result` carries an optional `weather`
when the `weather` tool fetched a forecast, for a client's weather card: `{ kind: "weather", place, imperial, at, now?,
days }`. `place` is a label held to the map label's rules (one line, at most 80 UTF-16 units). `imperial` says the
numbers are °F and mph, else °C and km/h. `at` is when it was fetched, in whole milliseconds since 1970. `now` is `{
temp, feels, code, wind, day }`, and `days` is 1 to 7 of `{ date, code, hi, lo, rain, sunset }`, today first. `date`
is a real day written `YYYY-MM-DD` and `sunset` is `HH:MM` on a 24-hour clock, both in the place's own time. `code`
is a WMO weather code, a whole number from 0 to 99. Temperatures are from -200 to 200, `wind` from 0 to 500 and `rain`
(the chance of rain or snow) from 0 to 100. `day` is false at night. Like the map it is strict: a frame whose forecast
has an unknown key or a value out of range is refused. The model never sees it, and a line replayed from a saved
conversation carries the forecast its result was saved with.

## Protocol 1.19

1.19 adds one event, one frame from the hub, one field and one surface, and changes no earlier shape. The `live` frame,
`{ kind: "live", sessionId, running, waiting }`, says that a conversation started or stopped running, or started or
stopped waiting for its owner (an approval or a question). The hub sends it to every client that has said hello,
whether or not it follows the conversation, only when one of the two changes, so a list can mark conversations no
window shows. It carries no sequence number and is never replayed: a client that connects asks `session.live`, whose
rows now carry `waiting` beside `busy`. It says nothing else about the conversation. The stdio helper never sends it.

On the hub, `/diff` with no scope sends a `client.effect` that opens the surface `changes` for a Code or Work
conversation. `/diff turn`, `/diff git`, a chat, and the stdio helper still print the patch.

On the hub, `/fork` saves a copy of the conversation, runs it beside the original, and sends the client that asked a
`client.effect` that opens the surface `conversation`, with the copy's id as `arg`. The client then attaches to it as to
any other. The original goes on as it was: whoever else follows it is told nothing, and every client gets a `saved`
frame, as there is a conversation more to list. A `/fork` that can't be made is refused in the error reply, as
`session.revise` is, and the conversation shows nothing. The stdio helper, which runs one conversation, stays in the
original, and its error reply names the saved copy.

A new conversation's first `turn.started` is followed at once by a `status.changed` whose `title` is the one its save
will give it. If the message is refused, a `status.changed` with an empty title follows `turn.ended`.

The `tool_draft` event says the model is writing a tool call that has not
started: `{ type: "tool_draft", name, label? }`. `name` is the tool. `label` is the file the call is for; it comes in a
second event, once the arguments name it, so a call sends at most two. A client shows it as its live line ("Writing
src/store.js…") and forgets it when the call starts, the request is retried or the turn ends. It is never saved or
replayed.

## Protocol 1.20

1.20 adds one method and changes no earlier shape. `queue.send` runs a queued message now, named as `queue.recall`
names one: its place (`index`) and its words (`text`), both required, and from 1.25 its `id`. What waits when the owner
stops a turn never starts on its own, so this is how a client sends what is left. The reply is `{ "turnId": … }`, or
`{ "turnId": null }` when that message is no longer queued and nothing starts. Before 1.29 it was refused as `busy`
while a turn ran; now the message goes into that turn (Protocol 1.29).

## Protocol 1.21

1.21 adds one optional field and changes no earlier shape. A day of a `tool_end` result's `weather` (1.18) carries an
optional `sunrise`, `HH:MM` on a 24-hour clock in the place's own time, as `sunset` is. A forecast saved before 1.21 has
none.

## Protocol 1.23

1.23 adds one optional field and changes no earlier shape. A `tool_end` event's `result` carries an optional `finance`
when a finance tool fetched prices or a company, for a client's finance card. Its `kind` says which.

A quote is `{ kind: "quote", at, range, quotes }`: `at` is when it was fetched, in whole milliseconds since 1970, and
`range` is the span that was asked for, one of `1d`, `5d`, `1mo`, `6mo`, `ytd`, `1y`, `5y` and `max`. `quotes` is 1 to 4
of `{ symbol, name, exchange, asset, currency, decimals, price, previousClose, marketTime, zone?, state, dayLow?,
dayHigh?, yearLow?, yearHigh?, volume?, series }`. `symbol` is 1 to 16 of `A-Z 0-9 . ^ = -`, `currency` is 3 or 4
letters, and `asset` is `stock`, `etf`, `fund`, `index`, `future`, `currency` or `crypto`. `decimals`, 0 to 6, is how
many digits after the point a price is written with. `marketTime` is the price's own time, in milliseconds, and `state`
is `open`, `pre`, `post` or `closed`. `zone` is the exchange's IANA time zone, such as `America/New_York`: a letter,
then letters, digits, `_`, `+` and `-`, in one to three parts joined by `/`, at most 64 characters. Date a daily close
in it, and in UTC when it is missing or your system does not know it. `volume` is zero or more. `series` is 0 to 5 of `{
range, t, c }`: times in seconds since 1970 and closing prices, two lists of the same length, 2 to 300. Every price is
above zero, except that any price of a `future` may be zero or below.

A company is `{ kind: "company", at, symbol, name, exchange, currency, price, previousClose, sector?, industry?,
country?, employees?, summary?, website?, facts, nextEarnings?, financialCurrency?, years, quarters }`. `website` is an
`https` address with no user name or password, at most 2048 UTF-16 units, and `nextEarnings` is a real day written
`YYYY-MM-DD`. `facts` holds any of `marketCap`, `pe`, `forwardPe`, `eps`, `dividendYield`, `beta`, `profitMargin`,
`revenueGrowth`, `yearLow` and `yearHigh`; yields, margins and growth are fractions, so 0.27 is 27%. `years` and
`quarters` are each 0 to 4 of `{ label, revenue, earnings }`, in `financialCurrency`.

`at`, `marketTime` and `employees` are whole numbers of zero or more. `at` and `marketTime` are at most
8640000000000000, the last millisecond a JavaScript Date holds, and a series' times are within 8640000000000 seconds of
1970 either way.

Text is one line held to the map label's rules, in UTF-16 units: `name`, `sector`, `industry` and `country` at most 80,
`exchange` and a period's `label` at most 40, `summary` at most 600. `name`, `exchange` and `label` are never empty.
Like the map it is strict: a frame whose card has an unknown key or a value out of range is refused. The model never
sees it, and a line replayed from a saved conversation carries the card its result was saved with.

## Protocol 1.24

1.24 adds one method, one optional parameter and optional fields, and changes no earlier shape.

A `memory.list` reply gives as
many memories as fit in one frame, newest first, and says in `more` how many older ones it left out; a reply that holds
them all has no `more`. `after`, the uid of the last memory a reply gave, asks for the ones that follow it, with the same
`kind`, `query` and `entity`. A uid no memory has is `notFound`.

The `file` of a `viewer.scene`'s scene (1.4) carries an optional `openedAt`: when the part was opened, in whole
milliseconds since 1970. Opening the same file again leaves `meshId` as it was and moves `openedAt` on, so a client
whose owner had put its viewer away can show it again. A scene saved before 1.24 has none.

A `tool_end` event's `result` may carry a `card`, for a client to draw. It has one of eight shapes, named by `kind`
(1.41 adds a ninth, `graph`):

- `table`: `{ title?, columns, rows, more? }`. `columns` is 1 to 12 of `{ label, numeric? }`; `rows` is 0 to 200 lists,
  each as long as `columns`, of strings, numbers, booleans and nulls. `title` is at most 80, a `label` at most 40, a
  string cell at most 200, and all the string cells together at most 100,000.
- `calc`: `{ lines, more? }`, 1 to 8 of `{ expression, result }`, each at most 200. `result` starts with `≈ `
  when it is rounded, which stands in place of the equals sign. `more` counts the lines left out.
- `page`: `{ url, site, title, description?, words, minutes, published?, cut? }`. `url` is an `http` or `https`
  address with no user name or password, written as a URL parser writes it, at most 2048. `site` and `title` are at
  most 200, `description` at most 300, and `published` is a real day written `YYYY-MM-DD`.
- `list`: `{ of, items, changed?, more? }`. `of` is `todos`, `notes` or `memories`; `items` is 0 to 50 of
  `{ id, text, due?, done?, created? }`, `text` at most 500, `due` at most 80, `created` in milliseconds since 1970.
  `changed` is the id that was just added or ticked.
- `matches`: `{ query?, files, total, more?, partial? }`. `files` is 1 to 30 of `{ path, hits }`, a `path` at most 1024,
  and `hits` of `{ line, text, spans? }`, at most 200 in all. `query` is at most 200 and `text` at most 300. `spans` are
  `[start, end]` offsets into `text` in UTF-16 units, in order and apart. `total` is every match found, and equals the
  hits shown plus `more`. With `partial` the search did not count everything (it stopped at a cap or left a file
  unsearched), so `total` is only a floor.
- `problems`: `{ items, more? }`, 1 to 50 of `{ file, line?, column?, severity, message, code? }`. `severity` is
  `error` or `warning`; `file` is at most 1024, `message` at most 300 and `code` at most 80.
- `json`: `{ text }`, valid JSON of at most 65,536, nested at most 100 deep, whose strings and keys are all one line of
  plain text.
- `clock`: `{ at, zones }`. `at` is a moment in milliseconds since 1970; `zones` is 1 to 3 of `{ label, timeZone }`,
  `label` at most 80 and `timeZone` an IANA name.

`cut`, `done` and `partial` are only ever `true`, `numeric` likewise, and `more` is one or more. Lengths are in UTF-16
units. Every string is one line with no control character and no mark that turns the reading direction round; only a
table cell and a matched line may be empty. Like the map it is strict: a frame whose card has an unknown kind or key or
a value out of range is refused. A failed call's result carries a card only when it is a `problems` card. The model
never sees it, and a line replayed from a saved conversation carries the card its result was saved with.

A route's `map` (1.14) also gains `steps`, 0 to 25 of `{ text, distance, turn }` (`text` one plain line of at most 120,
`distance` in metres, `turn` one of `depart`, `left`, `right`, `straight`, `uturn`, `roundabout`, `merge` and
`arrive`); `profile`, 2 to 100 elevations in metres, between -20000 and 20000, evenly spaced along `route`, which it
needs; and `climb` and `descent`, in metres, zero or more.

`todos.set` (hub only, as the other data methods) ticks a todo of the user's list or unticks it, for the boxes of a
`list` card of `todos`. It takes `id`, the card item's, a whole number of one or more, and `done`, true or false; both
are required and no other key is taken. The reply is `{ todo: { id, text, due?, done }, at }`, the todo as the list has
it now: show that `done`, not the one that was asked for. `at` is when the change was made, in whole milliseconds since
1970, by the clock of the event frames' `at`: a `list` card in a frame with a later one knows better. Asking for the
state a todo is already in succeeds. An `id` that is not on the list is `notFound` and changes nothing. An id is not
used again after its todo is deleted by a quail of this version or later; an older one, on the same list, may give it to
the next todo. No event follows, and the model is not told: it sees the change with the next chat message, which carries
the open todos, or the next time it lists them.

## Protocol 1.25

1.25 adds one optional parameter and one optional field to `command.invoke`, and changes no earlier shape. `images` go
to the model with the turn a custom command, a skill or an MCP prompt starts, as they do in a `turn.submit`. Quail's own
commands take none, so a client keeps them for the message after one of those; only `/image` does, since 1.35. When a
turn started at once, the reply names it in `turnId`; without one, the command waits in the queue. `turn.started` also
gets an optional `line`: the slash command that started the turn, as it was typed, which `input` shows in place of the
prompt it stands for. A client that sent a command which waited knows its message by it. A message the owner typed has
none, and neither has a replayed one.

A `queue.updated` event names each of its `items` in `ids`, in the same order. `queue.send` and `queue.recall` take that
`id` beside the place and the words, and then act on that message or, once it is no longer queued, on none; without it
they take the nearest one with the same words, which may be another. An id is the message's for as long as it waits, also
in another engine on the same conversation and after a restart.

A custom command with a shell part, or an MCP prompt, can take a while to write its message, and it keeps its place
meanwhile. With nothing else running it holds the conversation, as `/compact` does (`busy` in `status.changed`), so a
message sent after it waits; behind a turn it is in the queue under its line, and sent into that turn (`queue.send`,
1.29) it goes once it is written.
`turn.interrupt` ends the writing, and the reply to `command.invoke` is then `cancelled`: nothing was sent. When it
fails, the reply is `invalid` with why, and what waits behind it runs.

A page that was loaded again since it sent such a command never gets that reply. So when the client that sent it has
gone, the reply to the `turn.interrupt` that stops it carries it in `unsent`: its line as `text`, its `images`, the
`message` that says why, and in `asked` the id its client gave that request. The client puts it in its message box. Only
the first of several stops gets it. When such a command fails, it goes on waiting, and a `notice` says so and why. A
client whose connection only dropped learns from `request.outcome` what became of a request it made, so it leaves out one
that `asked` names as its own.

A stop for a command (`turnId: null`) can arrive when the command's message has just begun to run. It then stops nothing
and answers `interrupted: false`. A client that sees by then that the turn running began as that command stops that turn.

A `retry` or an `edit` (`session.revise`, or typed as a command) holds the conversation too until its message is sent,
which can take a moment: the model's server is asked whether the model sees images, a `UserPromptSubmit` hook runs, and
a retry puts files back. `turn.interrupt` ends that wait. `session.revise` is then refused as `unavailable`, and the
conversation and its files are as they were. Once files are back the retry goes through, and its turn ends as
`interrupted`. What was sent meanwhile with `queue: true` goes after the message, or in its place when it is refused.

While a command that holds the conversation writes its message, the `status.changed` with `busy: true` names it in
`command`: its line, as it was typed. A client shows that line as the newest message until `turn.started` brings the
message, or a `busy` without `command` says that none came. A command that is ready at once is not announced. After a
replay from the saved conversation the frame comes again, last but for the queue and the open questions.

A message that is stopped before a `UserPromptSubmit` hook has let it through is not sent: it waits in the queue, ahead of
the rest, for a client to send. Its `turn.ended` then has `queued: true`, and a client takes the message out of the
conversation, with the notices of that turn.

Such a command is saved with the messages that wait from the moment it is sent. When the conversation closes or the
engine stops before its message is written, it waits there under its line, with its images, as any message that waited.
The reply is then `ok` without a `turnId`, so a client doesn't put the line back in its box as well. It is `cancelled`
only when nothing keeps the command, as in a conversation that was deleted. Its message is written when a client sends
it: `queue.send` replies once that is done, with the turn it started. One that fails or is stopped goes on waiting, and
the reply is `invalid` or `cancelled`.

A `queue.updated` event says in `forOwner` which of its `items`, by their places from 0, go only when a client sends one
(`queue.send`), whatever turn ends: those held back by a stop, or waiting when the conversation was last closed. It is
left out when there are none. In `images` it says how many images each of them has, and leaves it out when none has any.

A message that waited stays saved until the conversation holds it, which can be some seconds after its `turn.started`:
hooks read it first, and a model server may have to start. When the engine is killed in between, the message waits again
at the front of the reopened conversation's queue, and the transcript doesn't have it.

1.25 also adds one method, `copy.done`, and an optional `copyId` on the `client.effect` that copies. A browser can refuse
its clipboard, so the engine no longer says "Copied answer" as it sends the text: the client copies it and answers
`copy.done` with the `copyId`, and the engine then sends that notice to every client, once (`accepted: false` when it
already has). A client whose clipboard refused sends nothing and says so itself.

1.25 also adds one optional field to `approval.requested`: for a call with no `preview` it carries `args`, every argument
the call would send, one to a line as `name: value`, in plain text. Its `label` often names only the first, so a client
shows `args` with the question, as text and never as HTML or Markdown. The model writes the names and the values, and
neither may pass for another argument on a card someone approves from:

- A line of the text that doesn't start with two spaces starts an argument. The later lines of a value are indented by
  two spaces, and a name that is more than letters, digits and `_ $ . -` is quoted, with its line breaks as `\n`.
- The indent covers only the lines in the text. A client that wraps long lines has to indent the wrapped rows too: the
  page draws each argument as a block of its own, with every row after its first set in.
- A character that draws nothing or moves the text around it (a control, bidirectional or zero-width character) is
  written as an escape such as `\u202e`. More than three blank lines in a row are a line that says how many there were,
  and more than 40 spaces in a row are `(400 spaces)`.
- The arguments that take the fewest rows come first, and of those that take as many the shorter, not in the order of
  the call. A client that shows only part of the text says that there is more: the page does, beside its buttons.

When the arguments are too long for one frame, the long values are cut and a line in the text says how many characters
are not shown. It is not sent for a command, a plan or a question, or for a call with no arguments. The decision is what
it is for: once the request is answered, a client need not keep showing it.

1.25 makes one field of 1.18 optional: a day of a `tool_end` result's `weather` has no `rain` when the forecast gives no
chance of rain or snow for it. A client leaves the chance out then, and doesn't show 0%. An app from before 1.25 refuses
a frame with such a day.

`approval.requested` has a second new field under 1.25: `background: true`, for a command that keeps running after its
call. Its `label` ends in ` &`, as before, but a command that stops with its call can end so too, so a client says that
the command goes on from this field.

`memory.edit` takes an optional `was`, the fact's text as the client's form was opened with. When the fact says something
else by now, because another device or a conversation changed it, the edit is refused as `stale` and nothing is saved; the
client shows what the fact says now (`memory.history` gives the `memory` as it is, with its `status`, forgotten ones too)
and sends the edit again with that text to replace it. Without `was` an edit replaces whatever the fact says.

1.25 also adds `request.outcome` to the hub, which tells a client whose connection dropped before a reply came what that
reply was. Its params are `sessionId` and `asked`, the `requestId` of the earlier request. The reply's `reply` is
`{ "ok": true, "result": … }` or `{ "ok": false, "error": … }`, as the lost reply frame had them, or `null` when the hub
knows of no such request in that conversation: it never arrived, or the engine has restarted since. After a restart it
still knows the request of a message or a command that waits, by the id its client gave it, and answers `{ "queued": true }`
or `{ "ran": true, "turn": true }`; so a client's ids must differ from those of every page before it. It only reads: it
never runs the request, and it waits for one that is still at work.

The hub remembers the last 4096 requests, in every conversation together, of the kinds that would do something again if
they were made again: `turn.submit`, `queue.recall`, `queue.send`, `command.invoke`, `session.revise`, `sessions.delete`
and `memory.undo`, with `decision.answer` and `turn.interrupt`, whose reply says whether an answer or a Stop took. It
finds them by `requestId`, so a client that asks must give every request an id no other client and no earlier connection
of its own has used. A client must follow the conversation to ask. The replies it keeps hold at most 8 MiB together: the
oldest with pictures go first, then the oldest. A deleted conversation's go with it, and a request still at work is never
forgotten.

Nobody can follow a deleted conversation, so a client asks about its `sessions.delete` without a `sessionId`. Only the
sign-in that asked for the delete is told; to any other the answer is `null`. The messages that `waited` are in that
answer for one minute after the delete. After that it has `waitedGone: true` in their place, so the client can say that
they are lost. Another client's delete of the same conversation is a request of its own and never gets them. A client asks
about its `memory.undo`, which is for no conversation, in the same way.

A client whose connection is away should not hold a change for long: a newer one may be made on another device meanwhile,
and a conversation it deletes may be continued there. `web/src/late.ts` says of every method whether the page may send it
late. Most changes go out up to a minute after they were pressed, by the clock, and then the owner is asked to press
again. A message, an approval, a Stop for a turn and an edit that sends `was` say what they are for, so they go whenever
the connection is back. A message or a command stays back when a change before it in its conversation came too late: it
would run without that change (auto mode off, say). A new name or a turned 3D part holds nothing back, as no work depends
on it. After a sign-out no change is held for the next sign-in.

A command that sent the client a `client.effect` (a copy, a file to save, a pane to open) is the exception. The hub sends
an effect once and keeps it nowhere, so for such a command the reply told is an `unavailable` error that says to run it
again, not `ran: true`. For `/fork` it says that the copy is saved and on the Conversations page: run again, the command
would make another.

The hub's `ready` frame names this start of the engine in `engine.instance`. A `null` from the engine the request went to
means that it never came. From another start it says nothing: the request may have run before the restart, so a client
says that it can't tell.

A `null` is a promise: the client may make the request again, so the hub refuses that `requestId` with `cancelled` if it
arrives afterwards, as it can on a socket the server has not seen the end of.

A client cut off partway through the replay that follows a `reset: true` must send its next `session.attach` without a
`generation`. The replay's frames borrow the newest seqs the engine has used, so the last one it got says nothing about
what it missed. An answered `session.snapshot`, sent after the reply with `reset: true`, says the replay is all in.

1.25 also adds one frame from the hub. `{ kind: "saved", deleted: [...] }` says that a client pinned, renamed or deleted
a saved conversation, so what `sessions.list` answers has changed. Like `live`, it goes to every client that has said
hello, whatever it follows, and is never replayed: a client that connects reads the list. `deleted` holds the ids that
are gone for good, for a window that shows one.

The hub closes an idle conversation, with a `session.closed`, before it deletes it or removes its project. If the change
is then refused, or was a removed project, `saved` still follows with an empty `deleted`, and a client that shows the
closed conversation attaches again: it opens from its save, or the refusal says why it cannot. The hub sends nothing when
a conversation is saved or titled by its own turns, and the stdio helper never sends this frame.

`sessions.list` takes an optional `include`, the whole id of the conversation a client has open: its row is among those
sent however old it is, so the client knows when it was last saved. An id nothing is saved under adds no row. A list
cut by `limit` keeps room for the newest three conversations however many are pinned.

A row of `sessions.list` carries `waiting`, how many messages wait unsent in the conversation, when any do. The reply to
`sessions.delete` then carries `waited`, one `{ sessionId, items, images? }` for each conversation deleted with messages
waiting: their words and, when any had images, how many each had, as in `queue.updated`. They are deleted with the
conversation, so the client that asked shows them to the owner. When they would not fit in one frame, the request is
refused with `tooLarge` and nothing is deleted.

`turn.interrupt` takes an optional `turnId`, the turn the owner pressed Stop on, and `generation`, the engine that
numbered it (as in `session.attach`). A Stop can arrive long after it was pressed. One that names another turn than the
one running, or another engine, stops nothing and answers `interrupted: false`, so a client may send it again until it is
answered. A `turnId` of `null` is for a command such as `/compact`, which is no turn: it never stops one. Without a
`turnId` it stops whatever runs, as before. The `status.changed` that ends a rebuilt replay carries the running turn's
`turnId`.

Each row of `episodes.list` also says `saved`: whether the conversation it sums up is saved here. Memory keeps the
summary of one that was deleted, and of one from another machine, so a client links only the saved ones.

A client has one search at a time: a `sessions.list` with a `query` ends the one it sent before, if that is still
looking, and the earlier request is answered as `stale`.

1.25 adds one optional field to a row of `config.fields`: `note`, what the saved value of a choice puts out of use, in
the words the `note` of `config.set` had (a saved voice the speech engine can't use, and what is used instead). A client
whose connection dropped before that answer came reads the settings again, and shows it then.

1.25 makes one field of a `stats.get` row optional too: a model has no `reuse` when no request to it said what came from
the server's cache, as with a hosted provider that doesn't report it. A client says so, and doesn't show 0%.

An entry of `command.list`'s `own` list says `needsWords` (1.25): whether it waits for words after its name, as a custom
command whose template has a place for them does, or an MCP prompt with a required argument. A client can run any other
as soon as its name is typed. It takes one that doesn't say as needing them.

An `extensions.mcp.save` with `create: false` and no `enabled` leaves the server switched off or on as it is by then.
Before 1.25 that switched it on. A client with a form for a server sends no `enabled`, as the switch may be pressed while
the form is open. A server with a command also keeps its `permissions` and `sandbox`, which a save can't set.

A `notice` event's optional `tone` (1.5) may also be `ok`, for what a slash command did ("Renamed to…"), and `error`,
for what one could not do. A command's plain information has `info`. A notice without a `tone` is still a warning.

A `status.changed` event, and the `session.snapshot` and `session.attach` replies, may say `canStop: false` beside a true
`busy`: files are going back (`/rewind`, `/retry`), which `turn.interrupt` does not end. A client then offers no Stop.
Where `busy` comes without it, Stop works.

1.25 names the images that went with the owner's messages. A `turn.started` event has an optional `images`: the ids
of the images its message was sent with, live and when a saved conversation is replayed. `imagesGone` is how many more
it had that could not be read back from the save; the model is told of them too, and a message sent again (`/retry`,
`session.revise`) keeps both. The hub serves them through `image.read`, which since 1.11 gives the bytes of a picture a
tool saved for the owner. That request names the picture in one of two ways:

- `path`: a picture in a `tool_end` result's `shownImages`, by its absolute path. Only a png, jpeg, webp or gif file in
  the conversation's own `.quail/images` folder is served.
- `sent`: an image sent with one of the conversation's messages, by an id from `turn.started`. It is never read as a
  path. A picture a tool took for the model alone, such as a screenshot, has no id a client is told and is not served.

Either way the reply is `{ imageId, bytes, mime }`, with one binary message after it for that client alone, as for
`viewer.mesh`. An image nothing holds is `notFound`, and one too big for the connection is `tooLarge`. The stdio helper,
which sends no binary, serves neither.

The reply to `config.set` has an optional `note`: what else the change does, or what it does not reach in a conversation
that is already open, in sentences to show after "Saved.".

## Protocol 1.27

1.27 adds three methods and one surface, for the values `/tune` sets for a local model, and changes no earlier shape.
Each takes the full `model` id and the conversation's `mode`, whose temperature is what applies while the owner set
none, and each replies with `{ view, note? }`:

- `tune.get`: the values as they are.
- `tune.set`: also takes a `key` and a `value`. It saves that number for the model, or takes the owner's out when `value`
  is `null`. The next request to the model has an answering value, in every conversation.
- `tune.reload`: gives the llama-server quail started the saved loading values, and loads the model again if it was
  loaded. `note` is the sentence that says how that went. It is refused as `busy` while any conversation has a turn, a
  command or a waiting approval.

`view` is `{ model, name, rows, reload }`, always with every row, so a client shows the reply in place of the last one.
A row is `{ key, group, label, help, min, max, integer, value?, now, maker?, locked? }`. Its `group` is `Answering` (sent
with each request) or `Loading` (needs the model to load again, and only a model on quail's own llama-server has these).
`value` is there when the owner set one. `now` says in words what applies, and `maker` what the model's maker suggests:
`text` to show, and a `value` when it is one number that can be set. `reload` is true while the server has other loading
values than the saved ones.

Any client may read, and set the answering values. The loading ones are for the desktop app alone, as `local.*` is in
`config.set`: any other client gets those rows with `locked`, the sentence that says where to change them, and `untrusted`
for a `tune.set` of one (a reset too) and for `tune.reload`. A row that nobody can change has its own reason in `locked`.
A hosted model, one that isn't in the models folder, an unknown key and a value outside the limits are `invalid`, with
the sentence to show.

On the hub, `/tune` sends a `client.effect` that opens the surface `tune`, to the client that typed it alone. The stdio
helper serves none of the three, and still answers `/tune` with a `command.output` table.

## Protocol 1.28

1.28 adds one event and changes no earlier shape. The `spent` event says what a turn paid for beside its replies, each of
which has its own cost in its `assistant` event's `stats.metrics`: `{ type: "spent", on, costUsd?, costUnknown? }`. `on`
is what it went to:

- `subagents`: everything the turn's subagents asked for, also one that failed or was stopped.
- `advice`: what the heavy model was asked on a stuck turn.
- `search_decision`: asking the fast model whether to search the web before the answer. Not the search itself.
- `pictures`: what `generate_image` made on OpenRouter.
- `memory`: asking the fast model about a fact the `memory` tool saves: what kind it is, and whether a similar one is
  known.
- `summaries`: the summaries and digests that made room in the conversation.
- `dropped`: tries whose reply was not kept, because it broke off, ran out of tokens while it was thinking or was stopped.

`costUsd` is in US$, as the providers reported it, and is left out when none did. `costUnknown: true` says that a hosted
provider did not say what some of it cost, so a sum with it is the least the turn cost. Each event counts what was spent
since the last one of its kind, so a client adds them all up. The last ones come just before `turn.ended`, also when the
turn failed or was stopped. A client that doesn't know the event can ignore it, and shows too low a cost. It is never
saved or replayed from a save.

The metrics of an `assistant` event, and a row of `stats.get`, have the same two optional fields. A row's cost counts the
search decisions, pictures and saved memories too, and its other figures the replies alone. A model that wrote none, such
as one that draws, has a row with `requests: 0`, whose cost is all there is to show.

## Protocol 1.29

1.29 lets a client send a waiting message into the running turn, and adds only optional fields. `queue.send` (1.20) does
that while a turn runs, where it was refused as `busy`. No answer being written and no tool that runs is cut off: when
the calls of the current step have their results, the turn ends as `done`, and the message starts a turn of its own,
with a number and a checkpoint. The model is told that the message came while it worked, and to carry on with that work
in the light of it, also when `session.revise` sends the message again. The second turn runs on the model that had the
work, the heavy one too, and an unfinished plan stays. When the conversation or the message holds a secret and that model
runs elsewhere, the turn runs on the conversation's own model, and one `notice` says so. It also checks the files the
first turn edited; if it is stopped or fails before that, the next turn that runs checks them.

- The reply is `{ "turnId": null, "next": true }`: the turn that the message will start has no id yet. A client from
  before 1.29 reads it as a message that starts nothing now, and the `queue.updated` events show it where it is.
- `queue.updated` says in `next` the place in `items` of the message that goes in. It waits like the others until then:
  `queue.recall` takes it back, and when the conversation closes or the engine is killed, it is saved as one that waits.
- One message goes in at a time. A second `queue.send` for the same one, from any client, changes nothing, and one for
  another message puts that in its place. The others wait in their order, and run after the message's turn.
- `turn.ended` says `goesOn: true` when the turn ended for a message. The next `turn.started` brings it, and the work
  goes on there, so a client does not say that quail has finished.
- When a hook refuses the message, that turn ends without a `turn` number, and one `notice` says why and that the work
  before it stopped there. A client says that quail has stopped, not that a reply is ready.
- An open approval or question is answered first. When the answer ends the turn, or the turn ends by itself before
  another step, the message still goes first, as any queued one does.
- `turn.interrupt` holds it back with the rest, and `next` is gone. In the first 5 seconds of the message's turn, the id
  of the turn that ended for it stops that turn too: a Stop pressed just as the one became the other still stops the
  work. After that it answers `{ "interrupted": false }`, so a Stop that a client sends again when it is back online
  stops nothing that was asked for later.

A step counts only when it ended in tool results. After one of quail's own messages to the model (an automatic check, a
Stop hook) the message waits for the next such step or the end of the turn.

`queue.send` is still refused as `busy`, with a sentence to show: while the turn is stopping, while a command holds the
conversation and no turn runs (`/compact`), and for a command that came back unwritten with a saved conversation. One
whose message is still being written is taken, and goes in once that is done.

## Protocol 1.30

1.30 changes no earlier shape. It adds an event, optional fields and methods.

`turn.started` says `untyped: true` when the owner typed no words of its message, live and when a saved conversation is
replayed: a prompt that quail wrote (a briefing, on the page, from `quail today` or from a schedule), text piped in with
nothing typed, or pictures alone. A client that gives the owner their own messages back leaves such a message out. A
command has none, as its line was typed. A replayed message has none either when it was saved before quail kept whose
words it held, unless a label shows in place of its text.

`reading`, `{ type: "reading", processed, total }`, says that the model is still reading the prompt of the request that
is out and has written nothing yet. Both numbers are tokens and count what came from the server's cache; `processed`
never passes `total`, and `total` is at least 1.

- Only a llama-server says so. The engine sends the event once a read has taken two seconds, unless its pace so far says
  that it ends within the next one, and then at most five times a second as the server reports, so a client shows every
  one it gets and needs no timer. Within one request `processed` only grows; the next request starts afresh.
- It is over with the next event of the turn, or the turn's end. A client shows it in place of its waiting line
  ("Reading the conversation", a bar, "11.3k of 18.4k tokens") and announces it to a screen reader once.
- It is live only: never saved, and in no replay of an old turn. A client that attaches while the model reads gets the
  newest one, after the `status.changed` that names the running turn when its conversation is rebuilt; the `request`
  before it is not in such a replay, so a `reading` also says that a request is out.
- What a subagent or a background job reads is not told.

The reply of `session.context` (1.15) has two more optional fields, for a client that offers `/compact` beside the
numbers:

- `nothingToCompact: true` when `/compact` would find nothing to take out of the conversation as it is now, and answer
  "Nothing to compact yet". Left out when it has something to do, and by an engine before 1.30, which doesn't say.
- `hosted: true` when the conversation's model runs at a hosted provider or in Ollama's cloud, so that a summary sends
  the conversation there again. Left out for any other model.

The numbers are of the conversation as `/compact` would find it: when nothing works on it, `session.context` first takes
in the turns another window added. Then the events of that come before the reply, as on `session.attach`: a
`transcript.reset`, the conversation again, and a notice that says so.

When `/compact`, `/retry` or another command that holds the conversation has it drawn again, a `status.changed` with
`busy: true` follows the replayed turns, so a client goes on showing that quail works.

Four methods are for the questions quail asks by itself at set times (`quail schedule`). A schedule makes macOS run
quail later with nobody there, so all four, the list too, are for the desktop app alone: the hub answers any other
client with `untrusted`, whatever it sends, also a browser on a `quail web` that runs on the Mac. The stdio helper
serves none of them.

- `schedules.list`: `{ schedules, examples }`. `examples` are the times that can be typed. `schedules` is `null` on a
  computer without launchd, where a client offers nothing, and otherwise has a row for each question: `{ id, timing,
  prompt, next, last, session?, wrong, running?, started? }`. `timing` is as it was typed (`weekdays 8:00`), `prompt`
  is the question on one line, cut at 4,000 characters, and `next` and `last` are in words: "next Mon 28 Dec, 08:00"
  or why it won't run, and "answered Fri 25 Dec, 08:01". `wrong` says that one of them is a problem. `session` is the
  conversation of the last run, while it is saved. `running` is there while a run goes on, and `started` is when the
  last one began.
- `schedules.add`: takes `when` (at most 100 characters) and `question` (at most 4,000). It replies with `{ note }`,
  what to know about the new question in sentences, or with `{ refused: { when?, question? } }`, a sentence for each
  text that quail can't read, to show beside its field. Nothing was added then.
- `schedules.run`: takes an `id` from the list and replies with `{ note, started? }`. `started` is when the run before
  this one began, so that a client whose list is older doesn't take that one for the new run.
- `schedules.remove`: takes an `id` and replies with `{ note }`. A run that goes on may take a few seconds more to
  end.

An `id` that is no longer in the list is `notFound`, and what macOS or the database refuses is `unavailable`, each
with the sentence to show. `schedules.add` and `schedules.run` are among the requests that must not be made twice:
after a dropped connection, a client asks `request.outcome` what became of one. Nothing is sent when a run ends, as it
is another process: a client reads the list again while a row has `running`, and for a while after `schedules.run`,
until the row's `started` is later than the reply's.

A `sessions.list` with `titles: true` beside its `query` looks at the titles alone, so that a client can find
conversations as they are typed. Every word must be in the title, in any order, case and form of an accent. Titles that
start with the words come first, then those with a word that does, and the newest first among equals: a pinned
conversation has no place of its own, and one without a title is never found. `limit` and `mode` hold as before.

A row has the conversation's `id`, `mode`, `model`, `title`, `cwd`, `created` and `updated`, and none of the optional
fields: its messages are not read, so a client may ask on each key. Such a search ends no other search of the client's,
and none ends it. Without a `query`, `titles` changes nothing.

`models.unload` takes nothing and takes quail's local models out of memory, as `/unload` does. It replies with
`{ note }`, the sentence to show, once they are gone, which can take some seconds. While something uses one of them it is
refused as `busy`, with a sentence that says what does. It is for the desktop app alone, like the schedules: the hub
answers any other client with `untrusted`, and the stdio helper doesn't serve it.

The hub keeps which conversations have a reply their owner has not seen. The stdio helper does none of this.

- `sessions.seen` takes a `sessionId` and says that a window its owner can see shows that conversation, to its last
  reply. The mark goes, for every client, and the reply is `{ "seen": true }`, also when there was none. Any client that
  may pin or rename may send it, and it need not follow the conversation. It changes neither the conversation's
  last-active time nor its place in a list. An optional `turnId` is the last turn whose end the window shows. When a
  newer turn has ended since, the word came late and the mark stays.
- The `live` frame says `unseen: true` while the conversation is marked. The hub sends one when that changes too, and
  each frame says all three things, so one without the field takes the mark away.
- `session.live` lists in `unseen` the ids of the marked conversations, open or not. It is left out when there are none.

A turn that ends marks its conversation, also when it failed. One its owner stopped does not, nor does one that ended
for a message sent into it (`goesOn`), or a command that is no turn. One that the engine cuts off as it stops does mark
it, though it ends as `interrupted` too. When a client follows the conversation, the hub waits a second and a half for a
`sessions.seen` before it marks anything, so a reply that is on screen is never marked for a moment, there or on another
device. The marks are kept with the saved conversations: they outlive the engine, and go with a conversation that is
deleted.

A scheduled question marks its own conversation, and the terminal takes the mark off a conversation it opens. Both are
other processes, so the hub reads the marks again when a client asks `session.live`, `sessions.list` or
`projects.glance`, and on a Mac every 30 seconds as well. It sends nothing when none came or went.

A client sends `sessions.seen` when the conversation opens, when a turn ends in it and when its window comes back into
view, once it has all of the conversation: while a replay is still on its way, or when it could not open the
conversation, the reply is not on screen. A client that doesn't know the field shows no mark.

## Protocol 1.31

1.31 changes no earlier shape. It lets a question from `ask_user` (1.13) take several options.

`approval.requested` may carry `multiple: true` in its `question`. Its `choices` are then exactly `picks`, `feedback` and
`no`, never `pick`; a question without it is as before, and `multiple` is never `false`. A client draws a box to tick for
each option and one for the owner's own words, and sends them together.

The answer, in `decision.answer` and back in `approval.answered`, is
`{ "picks": { "options": [1, 3], "words": "bigger fonts" } }`:

- `options` names the ticked options, 1 first, each once and in any order. There is at least one: words without a tick
  are `{ "feedback": text }`, as for any question.
- `words` is the owner's own words beside the ticks, left out when there are none.
- An empty list, a repeat, a number past the options, anything that is not a whole number or a field beside these two is
  refused, and so are `picks` for a question that takes one option and `pick` for one that takes several. The decision
  keeps waiting.

## Protocol 1.32

1.32 changes no earlier shape. It adds two methods and some optional fields, for the Projects page. Any client of the
hub may send both methods; the stdio helper serves neither.

- `projects.glance`: what a card says of each folder a client lists. It takes `{ paths }`, from 1 to 100 whole paths,
  and replies with `{ projects }`, one for each path, in the same order: `{ path, git?, total, conversations }`. `path`
  is as it was asked for. `total` is how many conversations are saved in that very folder, by this path or its real
  one, and `conversations` are the three newest, as `sessions.list` sends them. `git` is `{ branch?, changed }`:
  `branch` is that of the repository the folder is in, left out when the head is detached, and `changed` counts the
  files in the folder itself that are changed, staged or untracked, without submodules.
- There is no `git` for a folder in no repository, for one that a repository above it ignores or keeps no file of, for
  one that is gone or outside the engine's roots, or when git fails or takes over two seconds. The rest of the answer is
  there all the same.
- The engine looks at four folders at a time, and once for all who ask about the same one meanwhile. It replies after
  four seconds at the latest: a folder git has not answered for by then has no `git`, and is not looked at any more.
- git starts no program that a config names (fsmonitor, hooks, filters, your git-lfs among them), fetches nothing and
  writes no index. There is no `git` either where that can't be made sure of, as with a config that is not UTF-8, is
  over 1 MB or has over 200 filters, or where `core.worktree` puts the repository's files outside the folder. Without
  git-lfs, a file of its whose date changed since git last looked at it counts as changed.
- `projects.pin`: takes `{ name, pinned }`, a clone's name from `projects.list`, and replies with `{ pinned }`. A name
  that is not in the list is `notFound`. `projects.list` then sends the clone with `pinnedAt`, in ms, and in its usual
  place: the client puts the pinned ones first. Pinning one that is pinned keeps its time, and removing a clone drops
  its pin.

- A row of `projects.list` also says when the clone was last used: `used`, in ms, is the time of its newest conversation
  in any mode, and `mode` (`code` or `work`) that of its newest conversation in either. Each is left out when there is
  none.
- `sessions.list` takes an optional `folder`, a whole path. It then answers only for the conversations of that very
  folder, matched as `projects.glance` matches them, so there are as many as its `total` (up to `limit`, at most 500).
  The other params work as before, within the folder: a `query` is searched there before `limit` cuts it, and an
  `include` of another folder adds no row.

No frame tells the other clients of a pin. They have it when they read the list again.

## Protocol 1.33

1.33 changes no earlier shape. It adds two things: the eggs of the Projects page, and the assistant that works by
itself.

### The eggs of the Projects page

One method and one optional field. Any client of the hub may send it; the stdio helper does not serve it.

- `projects.egg`: takes `{ name, egg }`, a clone's name from `projects.list` and the egg its owner chose, and replies
  with `{ egg }`. An egg is `{ shell, marks, pattern, seed }`: a name from each of the sets in `src/art/egglook.ts`, and a
  whole number from 0 up to 4294967295 that arranges the markings. `null` is the egg drawn from the clone's name. A
  clone that is not in the list is `notFound`.
- `projects.list` then sends the clone with `egg`, left out when none was chosen, or when the one saved has a name this
  engine does not know. Removing a clone drops its egg.

### The assistant

The assistant is still being built and is off: the capability `assistant`, one frame, twenty methods, two optional
fields and the error code `needsPasskey`. The hub serves it all, on `quail web` too; the stdio helper offers none of it
and answers these methods with `unavailable`.

The `assistant` frame is `{ kind: "assistant", rev, state, waiting, held, recording }`. The hub sends it to every client
at most twice a second when something changed. It has no word of the owner's in it: a client that shows more reads
`assistant.get` again when `rev` is higher than the one it drew. `state` is `off`, `starting`, `working`, `paused` or
`elsewhere`, which is what `quail web` says, since the assistant works on the Mac. `waiting` counts cards and questions,
and `recording` names what records now (`screen`, `demonstration`, `call`, `live`).

- `assistant.get` replies with `{ view, leftOut? }`, all of the Assistant page (`AssistantView` in
  `src/interaction/assistant.ts`). `leftOut` counts the rows that one frame had no room for: each row that is there is
  whole.
- `assistant.receipts` replies with `{ receipts, more? }`, what quail did, the newest first and 50 at a time. It takes
  `before` (the id of the last one the client has), `find` (words to look for) or `ids` (at most 50).

Every other method replies with `{ text, said? }`. `text` is the sentence to show. With `said` nothing was done yet: it
is what the owner would allow, by now or at that place, so the client shows it and sends it back as `said` when they
press again. A refusal is an error with its sentence.

| Method | Params | Who may ask |
|---|---|---|
| `assistant.answer` | `id`, `digest`, `answer` (`yes` or `no`), `why?`, `edit?`, `fromNowOn?`, `said?` | any client; `fromNowOn` the app |
| `assistant.reply` | `question`, `answer` | any client |
| `assistant.takeBack`, `assistant.sendNow`, `assistant.again`, `assistant.wrong` | `id` | any client |
| `assistant.settle` | `id`, `happened` | any client |
| `assistant.pause` | `until?` | any client |
| `assistant.resume` | | any client |
| `assistant.notNow` | `effect`, `forGood?` | any client |
| `assistant.end` | `grant` | any client |
| `assistant.refresh` | `source` | any client |
| `assistant.allow` | one of `effect`, `grant` and `starter` (with `place?`), `said?` | the app |
| `assistant.renew` | `grant` | the app |
| `assistant.setUp` | `outcome`, `choice` (`yes`, `here` or `no`), `from` and `by` together or neither, `said?` | the app |
| `assistant.mailSetup` | `address`, `password`, `user?`, `imap?`, `smtp?` | the app |
| `assistant.permission` | `name` | the app |
| `assistant.phone` | one of `believe` and `forget`, a passkey's id | the app |

- "The app" is a window of Quail.app, by its connection and never by what a frame says. Any other client gets
  `untrusted`, also one that confirmed with a passkey: a standing yes is given in front of the Mac.
- `digest` is the card's, as `assistant.get` had it: what the owner read is what is done, or nothing is. `why` is the
  reason it asks, as the card had it, and `edit` has the fields that they changed.
- An answer or `sendNow` whose act takes longer than about a second is replied to before it ends, with a sentence that
  says so. The row has what came of it, and an `assistant` frame tells when it changed.
- `assistant.permission` and `assistant.phone` answer `unavailable` so far: nothing can carry them out yet.
- The methods that would do something twice (`answer`, `reply`, `takeBack`, `sendNow`, `again`, `wrong`, `allow`,
  `renew`, `setUp`, `mailSetup`, `phone`) are done once for one request id: sent again under it, they get the first
  reply. `request.outcome` (1.25) has that too.
- The password of `assistant.mailSetup` is in no reply and no log.

`needsPasskey` answers a client that is signed in and has not shown lately that its owner is there: for `config.set` of
`assistant.*`, `sources.*`, `share.calendar`, `share.mail` and `models.assistant` with anything but off, and of `models.chat` while the
assistant is on. `command.invoke` gets it then too, for `/model save` in a chat, and the command has done nothing. The
client has the owner confirm with their passkey and makes the request again with a new request id, since the hub keeps
the first one's answer. A check counts for five minutes (docs/web-seam.md). The app's windows never get it.

- `approval.requested` may carry `shown`: `{ title, rows: [{ label, value }], body?, files? }`, what a call that others
  may see (a mail, an event) would do, made by code from its arguments. A client shows all of it, wraps it and never
  cuts it: a yes is a yes to this. A file is `{ name, path, size, sha256, start? }`. It is strict: a frame whose `shown`
  has an unknown key is refused.
- A `tool_end` event's `result` may carry `effect`, the id of what the call did for the owner. Its row, under
  `assistant.receipts`, says what came of it and whether it can be undone.

## Protocol 1.34

1.34 changes no earlier shape. It adds one method for the assistant, which any client of the hub may send; the stdio
helper answers it with `unavailable`, as it does the others.

- `assistant.goOn` takes `{ grant }`, a standing yes from `assistant.get`, and replies with `{ text }`. It is the
  owner's answer to the question a grant's `takenBack` asks ("You took back 3 of the last 10. Go on?"): it gives nothing
  new, and only what they take back after it counts towards asking again. A grant that has ended is refused as
  `invalid`.
- Like `assistant.answer`, it is done once for one request id, and `request.outcome` has its reply: made again later,
  it would pass over what was taken back meanwhile. For the same reason a client sends it within a minute of the press
  or not at all.

## Protocol 1.35

1.35 changes no earlier shape. It adds the pictures that a model on this Mac draws: the capability `pictures`, one frame
and six methods.

They are for a window of Quail.app alone, by its connection and never by what a frame says. Any other client gets
`untrusted` for each of them and is never sent the frame, also on `quail web` that runs on the owner's Mac, and one that
confirmed with a passkey. The hub offers the capability only to those windows, and only where pictures are drawn: on a
Mac, with `images.local` on. The stdio helper offers none of it and answers these methods with `unavailable`.

`/image` edits the first of the `images` that come with its `command.invoke`, and a notice says so when there were
more. It is for the owner at the Mac, as without a picture. When nothing is drawn, the reply is `invalid` with why, so
the client can put the line and its pictures back in the box: anyone else asked, no words say what to change, bytes that
are no PNG, JPEG, WebP or GIF, a file named with an `@` that isn't there, or one named beside an attached picture.

The `pictures` frame is `{ kind: "pictures", jobs }`. The hub sends it at most twice a second when a job changed, and
always once one ended. A job is `{ id, prompt, promptCut?, shape, quality, isEdit?, state, progress?, error?,
picture? }`:

- `state` is `waiting`, `drawing`, `done`, `failed` or `stopped`. One job is drawn at a time. The frame has that one
  first, then those that wait, in their order, then those that ended in the last hour, the latest first. A picture that
  a conversation asked for (`generate_image`, `/image`) is a job too.
- `isEdit` is `true` when it changes a picture that was given with it: its words alone would draw something else.
- `progress` is there only for the one that is drawn: `{ stage, step?, steps?, secondsLeft?, preview? }`. `stage` is
  `starting`, `reading`, `drawing` or `finishing`, `step` counts the steps that are done, `secondsLeft` is an estimate
  from the second step on, and `preview` is the picture as far as it is, a small PNG in base64.
- `error` is the sentence of one that failed, and `picture` what one that is done has drawn, as `pictures.list` has it.
- `promptCut` is `true` when the words were longer than 8000 characters, which a tool or the terminal can draw from:
  `prompt` is then their start.
- The jobs take at most half a frame. When there are more, the last ones are left out, so those that ended longest ago
  go first.

| Method | Params | Reply |
|---|---|---|
| `pictures.list` | | `{ pictures, jobs, missing, folder, more? }` |
| `pictures.draw` | `prompt` (1 to 8000 characters), `shape`, `quality`, `from?` | `{ jobId }` |
| `pictures.again` | `id` | `{ jobId }` |
| `pictures.stop` | `jobId` | `{ stopped }` |
| `pictures.remove` | `id` | `{ removed }` |
| `pictures.read` | `id`, `which` (`full` or `thumb`) | `{ imageId, bytes, mime }`, then the bytes |

- `pictures.list` has every picture drawn on this Mac, the newest first: `{ id, prompt, promptCut?, shape, quality,
  megapixels?, width, height, seed, at, ms, from?, hasSource? }`. `at` is when it was done and `ms` how long it took. `from` is the id
  of the picture in the library that it was edited from, which may be gone, and `hasSource` says that a picture it was
  edited from is kept with it. `more` is `true` when there are older ones, for which the frame has no room. `jobs` are
  those of the frame. `missing` has the whole paths of the files that drawing needs and that aren't there, and
  `folder` is where the pictures are kept, with `~` for the home folder.
- `shape` is `square`, `portrait` or `landscape`, and `quality` is `quick`, `best` or, from 1.38,
  `max`. The words are drawn from exactly as
  they came. `from` is the picture to edit: `{ picture }`, an id of the library, or `{ image }`, its bytes in base64, at
  most 983,040 characters so that they fit a frame. Bytes that are no PNG, JPEG, WebP or GIF are `invalid`. An edit has
  the proportions of its picture, whatever `shape` says.
- `pictures.draw` and `pictures.again` reply once the job is in the line. Where no pictures are drawn they are
  `unavailable`. The other methods work there too, for what is still drawn and what was drawn before.
- `pictures.again` draws the same words, source and size with a new seed. An `id` that isn't in the library is `notFound`, as
  it is for `from` and `pictures.read`.
- `stopped` and `removed` are `false` when there was nothing to stop or remove. A picture that is removed is gone for
  good.
- `pictures.read` is answered as `image.read` is (1.11): the reply, and then one binary message to that client alone.
  `thumb` is a copy with sides of at most 512 points, or the whole picture where there is none.
- `pictures.draw`, `pictures.again` and `pictures.remove` are done once for one request id: sent again under it, they get
  the first reply. `request.outcome` (1.25) has that too.

A window that goes away stops no drawing. When the engine stops, every drawing stops with it.

## Protocol 1.36

1.36 changes no earlier shape. It adds the requests of the Money page, for the desktop app on the owner's Mac alone. The
hub answers any other client with `untrusted`, whatever it sends, also a browser on a `quail web` that runs on the Mac.
An engine that is not on a Mac, and `quail web` itself, answers the app with `unavailable` and makes no `money.db`. The
stdio helper serves none of them. No event or frame says anything of money to another client.

Amounts are whole cents of one currency, at most 10 billion either side of zero, signed as they are stored: a balance is
what the account adds to your net worth, so what you owe is negative, and a transaction is negative for money out. Days
are `YYYY-MM-DD`. The shapes of the records are in `src/money/types.ts`, and that of the overview in
`src/money/figures.ts`.

- `money.overview`: takes an optional `month` (`YYYY-MM`) and replies with `{ overview, layout, usual, invested }`.
  `overview` is null without an account. `usual` is `{ category, cents }` for what each category took a month on average
  over the three whole months before, and `invested` is `{ on, cents }` for what all holdings were worth by day, without
  the days on which one of them has no value. The engine waits three seconds for new prices. Holdings with an older one
  are then `stale`, and the next request has the new ones. `overview.netWorth` and `invested` have a point a day for ten
  years, and one a month, its last, before that.
- `money.transactions`: takes `q`, `accountId`, `category` (null for those without one), `from`, `to` and `before`, all
  optional. It replies with `{ rows, total, next? }`: at most 100 rows, the newest first, how many the whole filter
  finds, and the `before` of the next page when there is one.
- `money.edit`: takes `ids` (at most 1,000), and a `category`, a `note` or both, where null clears it. `always: true`
  makes the category the rule for the merchant of those rows, who has to be one. It replies with `{ changed }`, which
  doesn't count other rows that a rule changed. `money.unpair` splits the transfer that `id` is one side of, and
  replies with `{ done }`. `money.pair` takes that back: it pairs `id` again with `with`, the one it was split from, and
  replies with `{ done }`, false when they weren't split from each other or one is gone or in another transfer.
- `money.account.save` adds an account or changes the one with `id`, and replies with `{ account, signsKept? }`.
  `signsKept` is true when the kind went from what you own to what you owe, or back, on an account with imported
  transactions, which keep their sign. The first account needs a `currency`, which stays from then on. `money.balance`
  sets what an account held on a day, 1970-01-01 at the earliest, and replies with `{ account }`. `money.account.remove`
  replies with `{ removed }`.
- `money.budget` takes a `category` and the `cents` of a month, null for no limit, and replies with both.
- `money.holding.save` takes `accountId`, `symbol` (a name will do), `units` as decimal text and `costCents`. It replies
  with the holding as it was saved and the `name` found for it. `money.holding.remove` replies with the one it removed.
- `money.rules` and `money.rule.remove` reply with `{ rules }`, the second with those that are left.
- `money.layout` takes and gives back `layout`, the widgets in their order.
- `money.suggest` has a model on the Mac suggest categories, and replies with `{ suggested }`, how many, or with
  `{ refused }`, a sentence that says why it asked none. It can take minutes. Two requests at once share one run.

A statement is sent as text with `money.upload`, in up to 1,024 parts of at most 256 KiB each and 16 MiB together,
counted in UTF-8. `upload` is a name that the client makes up for the file. The parts are numbered from 1, come in any
order, and one sent again takes the place of the first. The reply, `{ received }`, is how many are there. The engine
keeps an upload in memory only, for ten minutes after its last use, and at most four for a client. It goes with the
import and with the client. One that is too large stays refused under its name for as long.

- `money.preview`: takes `upload`, `accountId` and, when the owner has said how the columns are to be read, `mapping`. It
  replies with what an import would do, or with the question to ask first (`read.kind` is `ask`). When the rows are too
  many for one frame, `leftOut` says how many of them and of the skipped lines are not there. `reversed` is true when
  the account has these rows with the opposite sign; `money.import` refuses such a file.
- `money.import`: takes the same and replies with `{ importId?, added }`. There is no `importId` when nothing was new.
- `money.undo`: takes an `importId` and replies with `{ removed }`.

What the owner can put right is refused as `invalid`, with the sentence to show, which never quotes the statement. A
damaged file is `unavailable`, with a sentence that says how to go back to the last backup.
`money.import`, `money.account.save` and `money.holding.save` are among the requests that must not be made twice: after a
dropped connection, a client asks `request.outcome` what became of one. Only a client that is the desktop app too is told.

## Protocol 1.37

1.37 adds funds without a ticker, like those of a workplace plan, to the requests of the Money page. They are for the
desktop app alone, as all of those are.

- `money.holding.save` takes either `units`, as before, or `fund`: `{ name, balanceCents, on, fee, followedFee }`. `on`
  is the day the balance is from, at its end. The fees are percent a year, as decimal text from 0 to 10 with at most 4
  decimals. `symbol` is then the public fund that this one follows. A request with both or neither is refused.
- A holding in a reply has `fund` in place of `units` when it is one, and its `name` is the fund's own.
- In `money.overview`, such a holding has no `price`. Its `cents` are an estimate: the balance, moved by the return of
  what it follows, with dividends, less the difference between the fees.

## Protocol 1.38

1.38 adds a size and a third quality to the pictures drawn on this Mac.

- `pictures.draw` takes `megapixels`: 1, 2 or 4, about how many million points the picture has. Left out, it is 1. A
  picture and a job in a reply or a frame have it when it was given.
- `quality` can also be `max`: the steps of `best` on the model's full-precision build. When the file of that build is
  missing, the job fails with a sentence that names it; `missing` in `pictures.list` doesn't have it, since the other
  qualities can still be drawn.

## Protocol 1.39

1.39 adds two methods for the Thinking menu of a page that has no conversation open yet, and changes no earlier shape.
Each takes a `model` id and a `mode`, and replies with `{ think, thinkLevels }`, as `session.open` says them.

- `thinking.get`: the level a new conversation on that model starts at in that mode, and the levels the model takes.
- `thinking.set`: also takes a `level`, and saves it for the model, in every mode, as `/think` does. Conversations that
  are open keep theirs. A level the model doesn't take is `invalid`, with the sentence to show.

## Protocol 1.40

1.40 adds what quail said by itself, and why, to the assistant's page, and seven methods for it. It changes no earlier
shape.

- The `assistant` frame has `told`: how many things quail said that the owner has not answered. It is absent when there
  are none, so a client from before 1.40, which takes no field it doesn't know, reads the frame as before until quail
  first says something.
- The view of `assistant.get` has `initiative` once there is any of it: `told` (each with its title, text, `why` in
  sentences, the cards that wait for it, and in `can` what can be pressed), `watching`, `quiet`, and `digest`, the last
  summary. `leftOut` counts the rows of these that one frame had no room for, too.
- `assistant.nudge.react`: takes an `id` and a `reaction`: `opened`, `done`, `later`, `quiet` or `sooner`.
- `assistant.nudge.draft`: has quail draft an answer to what the nudge is about. The draft waits on a card.
- `assistant.want.add`: takes `words`, what the owner typed. Without `ok` nothing is stored: the reply has `said`, what
  quail would watch for, and `understood`. With `ok: true` the fields of `understood` and `said` come back with the words,
  and the wish is kept. When `said` is no longer what quail would say, nothing is kept and the reply has the new one.
- `assistant.want.end`: stops watching for the wish `id`, or with `keep: true` goes on for longer.
- `assistant.tone.set`: either `nudge`, `for` (`person` or `anyone`) and `say` (`digest`, `never` or `sooner`), or an
  `address` and `say: 'unread'`. The reply has `tone`, the id to take it back with, only when this wrote a word: what
  held already has none. A whole domain (`@example.com`) is refused, since the owner is asked about it in a terminal.
- `assistant.tone.end`: takes back the word with that `id`. What it took the place of holds again, and `text` says so,
  but the end of a `sooner` brings back no other `sooner`.
- `assistant.digest`: the last summary, or the last before the one with the id `before`. It counts as read from then on.

What has quail speak more, or has a model read a mail, is `untrusted` for a client that is not the desktop app, with a
passkey or without: `nudge.draft`, `want.add`, a `sooner`, `want.end` with `keep`, and `tone.end` of a word that keeps
something quiet. Quieter and ending a wish is taken from any client.
`nudge.react`, `nudge.draft`, `want.add` and `tone.set` are among the requests that must not be made twice.

## Protocol 1.41

1.41 adds a ninth shape of a `tool_end` result's `card` (1.24), and changes no earlier shape.

- `graph`: `{ formulas, x, y }`. `formulas` is 1 to 4 formulas in `x`, each at most 200, in the calculator's notation,
  with `²`, `³` and products written with no sign (`2x`, `(x+1)(x-1)`) as well. `x` and `y` are the ranges the graph
  opens with, each `[from, to]`: two numbers, the smaller first, apart by at least a billionth of the larger of their
  sizes. `x` stays within 1,000,000 of 0 and `y` within 1e100.

The card has no points: a client works them out from the formulas, so that it can go beyond the first view. A card
with a formula that can't be read is refused. So is the whole card by a client from before 1.41, as any kind it doesn't
know is.
