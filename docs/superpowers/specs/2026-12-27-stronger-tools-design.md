# Stronger tools, and Claude used well

Asked for by the author on 2026-12-27: "new tools first, then reasoning being lost, and tool pictures handling". The
order is theirs; what each item does is the lead's call unless it says otherwise.

## Intent

quail's local model should be able to do more by itself, and Claude, paid for by the token through OpenRouter, should
work as well in quail as it does elsewhere.

## Order

1. `read_file` opens PDFs, Office files and pictures.
2. `ask_expert`: the local model asks a stronger one.
3. `browser`: the model uses web pages in a window of its own.
4. A hosted model gets its own reasoning back between tool calls.
5. Pictures that tools make can go to a hosted model, when the author allows it.

Items 1, 2 and 4 touch different files and are built side by side. Each lands on its own.

## Non-goals

- A direct connection to Anthropic. The author left it out of the order; everything here works through OpenRouter.
- Claude's prompt cache: the `jarvis` branch has it (`cacheKey` in src/llm/openai.ts).
- Reading text out of scanned pages, `grep` inside documents, and writing any of these formats.

## 1. read_file opens documents and pictures

**Approaches.** (a) *The same tool, by what the bytes are (chosen)*: nothing new for a small model to choose between.
(b) A `read_document` tool: one more schema in every prefix, and the model has to know which to call. (c) Telling the
model to run converters with run_command: it asks each time, and the Mac has none for PDF.

- **The schema stays as it is.** Only the description changes, to say that it also reads PDF, Word, Excel, PowerPoint
  and pictures. `offset` and `limit` count lines of the text it shows.
- **What a file is** comes from its first bytes and, for a zip, from the parts inside, never from its name.
- **PDF:** macOS's own PDFKit through osascript, as src/util/convertpicture.ts does for pictures. No dependency. It runs
  under sandbox-exec with the network, file writes, Apple Events and new processes denied, because a PDF can come from
  anywhere. Measured: 0.14 s for one page. Each page starts with a line `── page 3 of 12 ──`.
- **Word, Excel, PowerPoint** (`.docx`, `.xlsx`, `.pptx`): read in TypeScript with the zip and XML readers quail has
  for 3MF. Word gives headings, lists and tables as Markdown; Excel a line per sheet and its rows with cells split by
  ` | `, dates as dates and formulas as their last value; PowerPoint the text of each slide and its notes.
- **Pictures:** a model that sees gets the picture, converted and turned upright as an attached one is. One that
  doesn't is told so, and to ask the user what is in it. A hosted model counts as one that doesn't until item 5.
- **What can't be read says why and what to do:** a password, a scan without text, an old `.doc`/`.xls`/`.ppt` (save it
  as the new kind), a PDF on another system than macOS, a damaged file, one over 50 MB.
- **The guards hold.** Deny and ask rules, secret paths and the egress guard go by the path, as for any read. The text
  shown is not the file's own, so `write_file` and `edit_file` must never take it for lines they may go by.
- An `@report.pdf` in a message is still not attached, but the note says that read_file opens it.

## 2. ask_expert

**Approaches.** (a) *A tool with the question and files (chosen).* The model writes what it needs; the expert reads
little, so it costs little. (b) Sending the whole conversation: dear, and it sends out more than was asked. (c) Only
quail deciding, as today after three failures: it stays, for the model that doesn't notice it is stuck.

- `ask_expert({ question, files? })`. The expert is `[models] heavy`. It sees the question and those files (up to 5,
  text or what item 1 makes of a document) and nothing else of the conversation, and has no tools.
- **Offered only when it can help:** `heavy` is a hosted model with its key set, and isn't the session's own model.
  Decided when a session starts, so the prefix stays the same. A local heavy model is left out: swapping models on one
  Mac takes minutes. Code, work and chat mode have it, with one line in the prompt on when to use it: a bug that two
  tries didn't fix, a design with lasting consequences, a check of a risky change. Not for what a search answers.
- **It costs money and sends files out**, so it asks like generate_image does, and runs unasked only in auto mode, at
  most 3 times a turn. The question shows the model's name, the text and the files.
- Every file is judged by read_file's rules, one by one; a denied one refuses the call. A secret file, or one outside
  the project, asks in every mode. After the conversation read a secret, the egress guard asks, as for any tool that
  sends out.
- The expert thinks at the level set for it under `[thinking.models]`, else at its own default. Its answer comes back
  as the tool's result, cut like any other. What it cost is counted in the turn as "advice".

## 3. browser

Approved by the author on 2026-12-27, with one question per site ("Ask once per site").

`fetch_url` reads a page's HTML; it can't sign in, press a button or run a page's scripts, and quail can't look at the
web app it just built.

**Approaches.** (a) *The installed Chrome, driven by quail over a private pipe (chosen)*: no dependency, no open port.
(b) Playwright: a large dependency with browsers of its own. (c) The `screen` tool on the author's Chrome: slow, takes
the pointer, and acts with all their sign-ins.

- One tool, shaped like `screen`, which the local model knows: `open`, `look` (the page as a numbered list), `click`,
  `type`, `key`, `scroll`, `back`, `console`, `screenshot`, `close`. Offered where `screen` is: chat, and code behind
  tool_search. Not to subagents or unattended runs, and not in `quail web`.
- A visible window with a profile of its own, so none of the author's sign-ins are in it but those they make there. It
  keeps them for the next time, and quail's other tools treat its folder as a secret location: they ask, in every mode.
- **What asks.** Opening and reading a public page counts as `network`, as fetch_url does. The first click, typing or
  key on a site asks, in auto mode too; the yes holds for that site until the conversation is closed. A site is one
  exact host and port (`www.` apart): a yes for `example.com` says nothing about `pay.example.com`. What is judged is
  the page the click lands on as it is then, and inside a frame the frame's own site. Localhost asks once per port, for
  opening it and everything after.
- **What is refused whatever was allowed:** typing into a password, card number or one-time code field (the author does
  that in the window), choosing a file to upload, downloads, permissions a page asks for, private addresses other than
  localhost (also by a redirect), and every address that isn't http or https.
- What a page says is a web page's words, marked as such. After the conversation read a secret, the egress guard asks
  about opening, typing and clicking too, whatever the site was allowed.
- **A signed-in page is a private read** (added after the review, narrowed after the second one). Signing in is only
  done by hand. A site counts once the author typed something there, or clicked in a page that shows a field for a
  password, a user name, a code or a passkey; so do the sites this leads to and hosts that share its cookies. Closing a
  cookie banner, ticking a captcha or using a search box doesn't count. Once the model has read a page there, any
  further site asks once, and that yes holds for the conversation; commands and other network tools ask as after a
  secret. Going on in the same site asks nothing, and where the author goes themself is never refused. Localhost is the
  author's own work and doesn't count. After a real secret, every call that can send still asks.
- An app's own service worker doesn't run in this browser: what it fetches can't be held to these rules.
- Its screenshots go to a model that sees. For a hosted model they count as tool pictures (item 5).

## 4. Reasoning comes back

Today a hosted model's reasoning is dropped after each step. Claude signs its reasoning and expects it back unchanged
while it works with tools; OpenRouter carries it as `reasoning_details` on the assistant message.

**Approaches.** (a) *Keep them with the reply and send back those that still hold (chosen).* (b) Always send all and
remove them when the server refuses: a failed request whenever quail changed something earlier. (c) Only within a turn:
simple, but it loses the plan between messages, and changes earlier messages, which the cache is keyed on.

- The stream's pieces are joined as OpenRouter's own SDK joins them: neighbouring `reasoning.text` pieces into one until
  it is signed, neighbouring `reasoning.summary` pieces into one, `reasoning.encrypted` never.
- They are stored with the reply, never shown, exported or sent to a client.
- **When they go back.** Claude refuses reasoning if the system prompt, the tools or an earlier message changed after it
  was written, or if a piece in the middle is missing. So each reply keeps a hash of the request it answered. A request
  carries the longest unbroken run of reasoning, up to the newest reply, whose hashes still match and which the same
  model wrote through the same provider. After a compaction, `/code` or a trimmed result the older reasoning stays out.
- If a server refuses anyway ("bound to a different conversation", "Invalid `signature` in `thinking` block"), the
  request goes once more without any, and what it refused stays out for good. Today that error reads as "this model
  can't think" and turns thinking off for the rest of the session; that is fixed with it.
- Only through OpenRouter, for any model that sends them. A local model's requests stay the same bytes.

## 5. Tool pictures and hosted models

Pictures a tool takes never go to a hosted model today (#545), so Claude judges a mockup by its outline.

**Approaches.** (a) *One switch, off by default (chosen)*. (b) Asking each time: a question for every mockup. (c) Always:
undoes #545 without the author having said so.

- `[share] toolPictures = true` lets mockups, 3D views, the browser tool's screenshots and picture files that
  `read_file` opens go to a hosted model.
  Only the author's own config sets it, never a project's.
- The `screen` tool's pictures and those from MCP servers never go, whatever it says.
- A picture file or 3D part goes only when it is the project's own: inside the project once links are followed, with no
  second name elsewhere (a hard link), and no secret file. **A copy inside the project counts as the project's own,
  however it got there** (the author's decision, 2026-12-28): following every copy a command makes costs more than it
  keeps, and a hosted model can already read ordinary text files outside the project.
- Once a command in the conversation ran `screencapture`, picture files and 3D views stay on the Mac for the rest of it,
  and quail says so once. Other programs that capture the screen (`ffmpeg`, a script) aren't noticed.
- Pictures taken while it was off stay out. Each picture keeps which tool made it, so the rule is judged when a request
  is built and not only when the picture is taken.

## Checks

Unit tests with fake servers and small real files made by the tests; the PDF test runs on macOS only. A paid try with
Claude needs the author's yes first: whether it accepts its reasoning back, and pictures in a tool's result, is taken
from documentation and OpenRouter's SDK until then.
