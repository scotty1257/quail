# Browser contract

`quail web` aims for complete parity with the terminal. Some features only make sense on the Mac quail runs on, or
in a shell. This page lists each one, says why the browser leaves it out, and says what to do instead. Nothing here
is allowed to drop a feature silently: every id the parity inventory marks `not-in-browser`
(`web.status` in `docs/parity/inventory.json`) appears in the table exactly once, and `test/web-contract.test.ts`
fails when one is missing or repeated.

The browser talks to the cloud engine: Linux in a container on Fly.io, on a remote model. Everything else, every
slash command typed in the composer, every page and every approval, is in the browser; the inventory names where.

| Behaviour | Inventory ids | Why the browser leaves it out | Instead |
|---|---|---|---|
| The local llama-server: downloading, pinning and tuning models, and starting the server | `cli:pull` `cli:profile` `config:local.models` `config:local.port` `config:local.start` `config:startOllama` `config:warmup` `flag:--vision` `flag:--ctx` `flag:--kv` `flag:--parallel` `flag:--keep-alive` `flag:--no-draft` `flag:--url` `flag:--id` | They run or tune the local model server on the Mac. The cloud engine uses a remote model and has no local server. | Run `quail pull`, `quail profile` and the `local.*` settings on the Mac. In the browser, the model picker (Model on the home page, the model's name under a conversation's composer, or `/model`) lists the models the cloud engine can use. |
| Unloading the model | `slash:/unload` | It frees the memory of the Mac the model runs on, and stops the servers quail started there. The cloud engine has no local model, and a page open on the Mac's own engine may be anyone's, so the engine answers `models.unload` (protocol 1.30) from a page with a refusal. | Press Unload beside the loaded model in the Quail app's model list, or type `/unload` there or in the terminal. `/unload` in the browser says so. |
| Benchmarks and evals | `cli:bench` `cli:eval` `flag:--suite` `flag:--runs` `flag:--models` `flag:--suggest` `flag:--label` `flag:--fixtures` `flag:--reasoning` `flag:--tasks` `flag:--record` `flag:--metric` `flag:--depths` `flag:--out` | They measure local models from the command line. There is nothing to measure from a page. | Run `quail bench` and `quail eval` on the Mac. The Health page shows the cloud engine's last week of requests. |
| Model provider keys | `cli:setup` `flag:--remove` `slash:/connect` | On the cloud engine a model key is a server secret. A stolen session cookie must not be enough to swap it. | Set it on the server: `fly secrets set OPENROUTER_API_KEY=…` on Fly, `quail setup openrouter` on a computer of your own. `/connect` in the browser says which, for the provider you name. |
| macOS tools: screen control, Apple Reminders and Calendar | `tool:chat:screen` `tool:code:screen` `tool:chat:reminders` | They drive macOS apps. The cloud engine runs on Linux, so the model doesn't get them there. | Use the terminal or the Mac app for them. Todos and notes work in the browser. |
| Drawing pictures on the Mac | `slash:/image` `config:images.local` `config:images.model` `config:images.server` | The model that draws them runs on the Mac, and `/image` in a browser says where to type it. The cloud engine makes pictures through OpenRouter. The three settings say what the Mac starts, so a browser can read them and not change them. A page open on the Mac's own engine may be anyone's, so the hub refuses every `pictures.*` method (protocol 1.35) from any client but Quail.app's own windows, and tells no other of a picture that is drawn. | Ask for a picture in a conversation, and choose the OpenRouter model under Settings, Agent, Image model. |
| The macOS sandbox | `config:sandbox` | It wraps commands in `sandbox-exec`, which is macOS only. The cloud engine is its own container, and every command still asks first. | Nothing to do: the container is the boundary on the server. |
| Reading answers aloud in the terminal | `config:voice.speak` `config:voice.name` `config:voice.rate` | They speak on the machine quail runs on, not on your device, and set how the terminal speaks. | The page speaks on your device: type `/say`, or turn on Settings, Voice, Read answers aloud on this device (kept in that browser), or use Talk mode in a conversation. The server makes the speech with its own voice. Both show only when the server can do speech. |
| Voice input | `config:voice.input` | It records from the Mac's microphone in the terminal. | The composer's mic button records from your device's microphone: tap, speak, tap again or press Enter, and the words land in the box for editing (Esc cancels). The Talk switch beside it makes it hands-free: it listens, sends, reads the answer aloud and listens again. The server writes the words down; the audio goes nowhere else. |
| How the terminal draws quail | `config:theme.accent` `config:theme.accent2` `config:ui.background` `config:ui.fullscreen` `config:ui.links` `config:ui.mouse` `config:ui.preserveScrollback` | They set colours, the alternate screen, hyperlinks, mouse reporting and scrollback for a terminal. The page has its own look: Astryx's neutral greys with quail's purple and pixel quail. | Choose Dark or Light under Settings, Appearance, Theme (kept in that browser). The page scrolls natively. |
| How the terminal signals a finished turn | `config:ui.notifyStyle` | It chooses between the terminal title and the bell. | The browser raises a notification while the tab is hidden, following `ui.notify` and `ui.notifyAfter`, and counts in the tab title the conversations that wait for you, whether or not the page has them open. |
| Printing into the terminal's scrollback | `flag:--inline` | It prints into the terminal's scrollback instead of a fullscreen view. The page draws its own transcript. | Nothing to do: the transcript is the page. |
| Scripts, pipes and exit codes | `flag:--print` `flag:--output-format` | A pipe and an exit code reach a shell, not a page. | Run `quail -p … --output-format stream-json` in a shell. |
| The shell widget | `cli:shell-init` `cli:cmd` `flag:--raw` | They put a `??` widget in your shell's prompt and print a bare command for it. A page does not own your shell. | Set it up with `eval "$(quail shell-init zsh)"` on the Mac. |
| Schedules | `cli:schedule` `slash:/schedule` | launchd, a part of macOS, starts each one. The cloud engine's container has none, and a page open on the Mac's own engine may be anyone's, so it can't make one there either: the hub refuses `schedules.list`, `schedules.add`, `schedules.run` and `schedules.remove` from any client but Quail.app's own windows, and Settings in the browser has no section for them. | Use Settings ▸ Scheduled questions in Quail.app, type `/schedule` there or in the terminal, or run `quail schedule` in a shell on the Mac. `/schedule` in the browser says so. |
| Money | (none: a page of the Quail app, not an inventory id) | Your bank statements stay on your Mac. The hub refuses every `money.*` request from any client but Quail.app's own windows, and `quail web` serves none and keeps no `money.db`. | Use the Money page in Quail.app. |
| Your mail account | `cli:mail` `flag:--send` | It asks for the password of your mail and keeps it on the Mac, where the assistant reads the mail. A server must not hold it, and a stolen session cookie must not be enough to swap it. | Run `quail mail setup` in a terminal on the Mac. |
| The assistant's background work | `cli:keep` | It looks at the calendar, the mail and the messages of the Mac it runs on, and does what is due there. A server has none of them, so `quail web` does no such work. | Leave the Quail app open, or run `quail keep` in a terminal on the Mac. |
| What Quail does by itself | `cli:assistant` `flag:--from-now-on` `flag:--for-good` `flag:--anyone` `flag:--never` | It is done on the Mac it runs on, and allowed there: a server does none of it for you, and a line of text in a page never gives a yes. The browser's Assistant page (`/assistant` opens it) answers a card, stops, undoes, says This was wrong and pauses. For the assistant on the Mac it goes through the doorbell: a yes and an answer are signed with a passkey, each time. To turn something on or let data leave, it needs a passkey check from the last five minutes. It can't give quail a standing yes: the page has no Do it, and from now on, and no Let quail do this by itself. That is done in Quail on the Mac. On quail web the page shows what the Mac posted through the doorbell, below. | Use the Assistant page in Quail on the Mac, type `/assistant` in quail in a terminal there, or run `quail assistant` in a shell on the Mac. |
| Tell me when a mail comes | `slash:/tell-me-when` | Quail watches the mail on the Mac. The server of quail web has neither the mail nor the part of Quail that watches it, so nothing would come of a wish made there. | Type `/tell-me-when` in Quail.app or in quail in a terminal on the Mac. On quail web it says so, and asks no model. |
| The local HTTP API | `cli:serve` | A local API on 127.0.0.1 for scripts on the Mac. | `quail web` is the browser's server. Scripts on the Mac keep using `quail serve`. |
| Working in a git worktree | `flag:--worktree` | Each project on the server is its own clone, so there is no checkout of yours to keep apart from. | Clone the repository again under another name on the Projects page for a second working copy. |
| `!cmd` in the message box | (none: an input rule, not an inventory id) | The terminal runs it in your shell; the Mac app has no `!` handling either. The cloud engine has no way to run a shell line you typed, and sending it to the model as a message would pass it off as one. The page keeps your text and says so. | Ask Quail to run the command: it asks before it does. Or run it in the terminal. |
| Find in the page (⌘F) | (none: a menu item of the Quail app, not an inventory id) | A browser has its own Find, and a page that took ⌘F would hide it. The app's window has none, so there the page draws a bar. | Press ⌘F: the browser's Find searches the page. |

## Replies you haven't seen

A conversation with a new reply is bold with a dot in the browser as in the Mac app, and the mark is the engine's, so a
phone, a laptop and the app agree. A page takes it away by saying that it shows the conversation, and the last turn it
shows of it: the request `sessions.seen`, which any signed-in page may send. It learns of a mark from `unseen` in the
answer to `session.live`, and from `unseen` on the `live` frame after that (protocol 1.30, in `docs/desktop/helper.md`).
A page counts as shown only while the browser says it is visible (not in a background tab, and not on a phone that is
locked) and it holds the whole conversation: one that could not open it, or lost the connection half way, has shown no
reply.

## The doorbell

The assistant acts on the Mac alone. quail web shows its cards to the owner's phone and rings it: the routes are in
`src/web/doorbell.ts`, plain HTTP rather than protocol methods, since no window of the app uses them.

| Route | Who | Does |
|---|---|---|
| `PUT /api/doorbell/cards` | the Mac | The whole list, `{ cards: Posted[] }` (`src/doorbell/types.ts`), in place of the last one. At most 30 cards and 200,000 bytes; more is refused whole with 413, and anything not in the shape quail sends with 400. Answers `{ taken, phones }`, where `phones` lists each phone of a live sign-in that took a push in the last 14 days, as `{ passkey, reached }`: the passkey that sign-in was made with (null when it wasn't recorded), so the Mac counts only phones whose passkey it believes. |
| `GET /api/doorbell/answers?after=<n>` | the Mac | The phone's answers numbered above `n`, at once, or within 25 seconds when one comes, else none: `{ answers: [{ n, at, answer }], next, phones }`. An answer counts as had only once that response was written whole. At most 4 of these are open for one token; a fifth ends the oldest with none. Numbers start at the server's clock, so they go on rising after a restart. |
| `GET /api/doorbell/keys` | the Mac | The owner's passkeys: id, public key (COSE, base64url), the device it was made on and when. The Mac believes a yes from one only after the owner said so there. |
| `GET /api/doorbell/cards` | the phone | The cards whose `until` is still ahead, without `ring`, and `posted`, `heard` and the server's `now`. |
| `POST /api/doorbell/answer` | the phone | A `PhoneAnswer`, for a card on the list that takes it (yes: waiting; reply: question; stop: held; no: waiting, question or told). 200 `The Mac has it.` when a response carrying it reached a Mac within 3 seconds, else 202 `Your Mac is asleep. It does this when it wakes.` An answer no Mac had is never dropped: with 200 of those waiting, a new one gets 503 `Too many answers wait for your Mac. Try again when it is awake.` |
| `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` | the phone | The VAPID key, and the subscription from `window.pushManager` (`{ subscription }`, `{ endpoint }`). A new one is rung once, to know it is reached. |

- **Who asks.** The Mac's routes take only its device token from `quail remote login`, from a program: a request with a
  cookie or an `Origin` is a browser's and refused with 403. The phone's take only a passkey sign-in, a POST only from
  the page's own `Origin`. A cookie, token, `Origin` or body that can't be read is a refusal, given before a body is read.
- **What is kept.** The list and the answers are in the server's memory alone: never in its database, a log or a file.
  A restart empties both, and the Mac sends the list again. The one table is `web_push`: each subscription's endpoint,
  its two keys, the sign-in that made it (a hash), when, and when a push last got through; and the server's VAPID key
  pair. A subscription goes on 404 or 410 from its push service and with its sign-in (signed out, revoked or expired).
- **The push.** RFC 8291 and 8292 with `node:crypto` (`src/web/push.ts`), to `https://*.push.apple.com`,
  `fcm.googleapis.com` or `updates.push.services.mozilla.com` only, never following a redirect. The body is Apple's
  declarative form, `{ "web_push": 8030, "notification": { "title", "body", "navigate": "<origin>/assistant" } }`:
  two lines and the Assistant page, no buttons and nothing of the card. The server rings at a card's `ring` while its
  `until` is ahead, once a card, and at most once in 10 minutes for cards; each nudge rings on its own. A leave nudge
  is named `nudge:leave:<id>`, and says `Time to leave`. A held card says how long until it goes out (`It goes out in 12
  minutes.`), never a clock time, since the server's time zone isn't the owner's. A ring more than 10 minutes past, as
  in a list the Mac sends again after a restart, is not rung.
- **The page.** `/assistant` on quail web draws the cards the Mac posted, whole, and says when the Mac was last heard.
  A yes and a reply are signed with the passkey on that press: a WebAuthn assertion whose challenge is the SHA-256 of
  `signedText(card, say, text)`, passed on to the Mac unjudged. No, Stop, Put away and Pause need the sign-in alone.
- **The Mac checks.** `src/doorbell/mac.ts` acts on a yes or a reply only for a card on the list it put last, with
  that posting's nonce unspent, signed with user verification at the origin of `memory.remote` by a passkey in its own
  `phone_keys`, which only `quail assistant phone` at the Mac fills. It does the card as it posted it, never as the
  server showed it. A Stop acts only on what is still held (a stopped or expired one it only names), so it never becomes an Undo. A list counts as taken only once
  the server answered for the newest one, and `reaches` counts only phones whose passkey the Mac believes.
- **What a server that was taken over can still do** (core 12.6 accepts it): read the cards it holds; show one card
  while the passkey signs another that also waits, since what is signed is the name and the nonce and not the words
  shown; show a reply's question and choices in other words, or have the owner sign other text than they meant to
  type, which the Mac then takes as theirs; list a passkey it made itself while the owner believes the server's list
  at the Mac, which is why each one is asked by its device and date; report phones that don't exist, and drop the owner's No or Stop
  while the phone shows "The Mac has it.", so a hold runs out while the Mac is locked and nobody was rung. It can't make up a card, use a yes twice, or have a Stop, a No
  or a Pause do more than make quail quieter.

## The Projects page

The page's cards ask the engine three things (protocols 1.32 and 1.33, in `docs/desktop/helper.md`), and any signed-in page may.
`projects.glance` reads: for each folder the page lists, git's branch and how many files in it are changed, and the
latest conversations, which `sessions.list` sends the page anyway. git is asked only about folders inside the engine's
roots, where the page may open a conversation, and starts no program that a config names. `projects.pin`
changes only which clone comes first, and `projects.egg` only how its egg looks. The engine's database keeps both, so they show
on every device.

## The model list

The page's model picker (Model on the home page, or the model's name under a conversation's composer) lists the
models the engine can use, filters them and switches to the one picked. That is all it does. A typed `/model` shows
the engine's plain list instead: the same models (with a search box once there are more than twelve), and a
"Connect <provider>…" row for each provider without a key, which only says where the key is set. The terminal's model browser does more: Find on
Hugging Face, downloading a model and a model's details. None of those is in the page, in the browser or in the Mac
app; use `/model` in the terminal, or `quail pull`, for them.
