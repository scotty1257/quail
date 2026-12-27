# Calendar, steering, scheduled runs, forks and cost

The owner picked these five from a list of missing features on 2026-12-26 and said to build them. The choices below are
the lead's. Each feature is its own change and lands on its own.

Everywhere: the terminal, quail web and Quail.app have it, or docs/web/browser-contract.md says why not. The system
prompt and tool schemas stay byte-identical within a conversation.

## 1. Calendar in chat

**Why.** Chat is the most used mode, and it can't answer "what's on Thursday?" or add an event. Only `quail today`
reads Calendar, only for today, and AppleScript gives a repeating event only on its first date, so a weekly meeting
never shows there.

- The `reminders` tool gains two actions, `events` and `add_event`. No new tool: chat already has too many
  (PLAN.md §1). The arguments stay flat: `title`, `when`, and new `days` (how many days `events` covers, 1 to 31,
  default 1) and `minutes` (an event's length, default 60). `when` may be a date alone: for `events` it is the first day
  (default today), for `add_event` it makes an all-day event.
- `events` is risk `safe`, like `list`. `add_event` is `write`, so it shows the event and asks. A time that has passed is
  refused, as for a reminder. The event goes in the first calendar that can be written to, and the answer names it.
- Repeating events are worked out from their rule (RRULE), less the excluded dates, by a pure function. A rule it can't
  read is never guessed at: the answer names the event and says its dates couldn't be worked out. An occurrence that was
  moved or changed is a separate event, and AppleScript doesn't say which date it replaced. quail leaves the old time out
  only when it is sure (the series' own uid, or the same title at the same start). Otherwise it lists both and says that
  one may have been moved: hiding a real event is worse than showing one twice.
- All-day events and events that began earlier and run into the range show. Each line gives day, start, end, title and
  place, and the answer says so when it is cut short.
- `quail today` uses the same reader, so it gains repeating events.
- Titles and dates reach AppleScript as arguments, never as script text.
- What a calendar says is someone else's words (an invitation), so it counts as private data for a planned web search,
  as `list` does.
- macOS only. quail web has no Calendar, as it has no Reminders.

*Other ways:* EventKit gives occurrences ready-made, but macOS grants it to the program that started quail, and
Terminal.app doesn't declare it. A separate `calendar` tool is clearer to read but is one more for a small model to
choose from.

## 2. Fork a conversation

**Why.** `/edit` and `/delete` drop what follows. A fork keeps both.

- `/fork` copies the whole conversation into a new one and goes on there. `/fork 3` copies up to and including message 3
  and its answer. Numbers are those of `/edit` and `/delete`. It waits for idle.
- The original is untouched and stays in `/resume`. The copy's title is the original's with ` (fork)`.
- The copy keeps the mode, model, thinking, folder, images, the 3D part and the mockups. **It keeps everything the
  original has read (the egress taint), even when the message that read it is cut**, as `cutTo` does.
- The copy starts with no checkpoints: both share one folder, and rewinding files under both would lose work. `/rewind`
  in it reaches back to the fork. Waiting messages stay with the original. Memory isn't captured twice (`shareCaptured`).
- In the page, every answer's buttons gain **Fork**, which does the same as `/fork n` and opens the copy.
- Forking files too (a worktree per fork) is out.

## 3. What an answer cost

**Why.** The picker shows prices, but nothing says what an answer cost.

- OpenRouter reports a request's cost in US$ in its usage. quail keeps it with the request's metrics (`costUsd`). Only a
  reported cost is shown; quail never works one out from a price list. Local models show nothing.
- The line under an answer gains `$0.0042`, for everything the turn paid for: its replies, also those that were dropped,
  its subagents, advice, pictures and the summaries that made room. The breakdown gives each request's, and a last row the
  rest. When only some requests reported a cost, it says `at least`.
- What quail does by itself after a turn (memories, summaries, the profile) isn't counted, nor are hosted embeddings.
- `/perf` gives the session's total, `quail stats` each model's over its period, and `-p --output-format json` has
  `cost_usd` in `usage`.
- Two significant digits below a cent, two decimals from a cent up; `under $0.0001` for less. A reported 0 (a free
  model) shows nothing in the answer's line.

## 4. Steer a running turn

**Why.** A message typed while quail works waits until the whole turn ends, however wrong its path is.

- Enter still queues, so "then commit it" keeps working. **Enter again, on the empty message box, sends the waiting
  message in at the next step.** In the page a waiting message has **Send now** while quail works.
- At the next step boundary (every tool call has its result and the conversation is saved) the running turn ends, and
  the message starts a turn of its own. The model reads exactly what it would if the message were put in the middle, and
  nothing before it changes, so the cached prefix holds. The message has its own number and checkpoint, so `/rewind`,
  `/retry` and `/edit` work on it.
- Its `<context>` says it was sent while quail was working on the request before it, and to carry on with that work in
  the light of it unless it says otherwise.
- What the cut-short turn still owed carries over: files it edited count as edited by the next turn, so the automatic
  check and the finish gate still run. An unfinished plan stays. They are owed until a turn in code mode has checked
  them, also when the message is refused or its turn is stopped, and they are saved with the conversation.
- The work stays on the model that had it, the heavy one or one that a command names, and goes back at the end. Not when
  that model is at another provider and the conversation has read a secret by then, the message and its attachments
  counted: then the conversation's own model goes on, and quail says so.
- A Stop that names the turn before counts for the first five seconds of the one that carries on.
- A reply being written and a running tool are never cut off. An open approval is answered first. Stop still stops.
- The oldest waiting message goes in the terminal; in the page, the one pressed. A waiting `!cmd` or slash command that
  sends nothing to the model can't be sent in; it waits as today, and quail says so.
- A held Enter key must not count as the second press. Where the keyboard's repeat rate is known, a gap that no repeat
  leaves counts as one; elsewhere the row says to pause first. Approvals keep the stricter rule.

*Other way:* put the message into the running loop. The model sees the same, but numbering, checkpoints, hooks and the
queue's claims between windows would all need a second path.

## 5. Scheduled runs

**Why.** "Every weekday at 8, brief me" needs a hand-written crontab today.

- `quail schedule add "weekdays 8:00" "What's on today, and what is due?"`, `quail schedule` (the list, with each one's
  next and last run), `quail schedule run <n>`, `quail schedule rm <n>`. `/schedule` does the same in the terminal and
  Quail.app. The prompt `today` alone runs the `quail today` briefing.
- When: `hourly`, `daily 8:00`, `weekdays 8:00`, `weekends 9:30`, `mon,thu 18:00`. Anything else is refused with these
  examples.
- Each schedule is a launchd agent in `~/Library/LaunchAgents` (`fly.quail.schedule.<id>`), so nothing of quail's has to
  stay running, and a run missed while the Mac slept happens when it wakes. The file holds only the program and the id;
  the prompt stays in quail's database.
- **A run is in chat mode and changes nothing outside its own conversation.** Nobody is there to ask, so any call that
  writes, runs a command, drives an app, or saves a memory, note, todo, reminder or event is refused, whatever the allow
  rules or `trust` say. It is never in auto mode, and memory isn't captured from it. Hooks in the owner's own config.toml
  still run; a folder's don't.
- **What it reads can't be sent out.** It opens only addresses from the owner's prompt and its own search results. None
  from a page, not even its links: a page could list one for each word and have the model spell out a note. Ten searches
  and ten pages are the most, and once it has read a file it stays off the network. Notes, memories and the calendar
  don't take the network away, so a search can still carry a few of their words to the search provider.
- **It leaves a model in use alone.** The Mac holds one large model. Each quail notes what it uses
  (`src/models/inuse.ts`); a run waits up to ten minutes for a different model that is in use or was in the last 15, then
  fails and names it. After that it takes its place, and the idle conversation loads its model again by itself.
- The answer is saved as a conversation titled with the prompt and the date, and a notification says it is there. A run
  that fails says so in a notification with the reason. A second run of the same schedule doesn't start while one runs.
- Only the owner can make one. The model has no tool for it, and `quail schedule` in a command it runs always asks, in
  auto mode too, also when another program starts it. Words hidden in shell variables get past that check; the sandbox is
  what keeps such a command from quail's database and LaunchAgents.
- `quail doctor` lists schedules whose agent is missing, whose program has moved, or whose last run failed.
- quail web has none: its container has no launchd. The browser contract says so.
- Code and work mode are out for now.

*Other ways:* a daemon of quail's own (one more thing to keep running), or cron (skips what the Mac slept through).

## Order

Calendar, fork and cost touch different code and are built together; then steering and scheduled runs together, since
steering shares `src/agent/session.ts` and `src/engine/host.ts` with fork.
