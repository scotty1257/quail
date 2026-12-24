# Tool Cards Implementation Plan

> **For agentic workers:** run this through CLAUDE.md's workflow: one implementer per task in its own worktree, test
> first, a reviewer before it lands, the lead lands on `main`. Tick the boxes as tasks land.

**Goal:** Eight kinds of tool result stop being a line of plain text: tables (any tool, MCP included), `calculate`,
`fetch_url`, `todos`/`notes`/`memory`, `run_command` output that has a shape, `grep`/`code_nav`, `now` for another
place, and `route`'s steps and climb. Each is drawn in the terminal, quail web and the desktop app.

**Architecture:** One display-only field, `ToolResult.card`, a union on `kind`, walks the engine path once (the way
`weather` does: tool result, stored message, frame, transcript block). `route` extends the existing `map` payload in
the same protocol minor. Drawing is pure: a line builder for the terminal and view-model functions for the page, so
the drawing tasks need only the payload, not the tools.

**Tech stack:** TypeScript, zod, `fetch`, Ink, React 19 with Astryx and plain CSS, KaTeX (already on the page). No new
dependency.

**Spec:** none. The author asked for a plan straight from the idea list (conversation of 2026-12-23), so the design
decisions live in the next section, each marked **(call)**: the planner's choice, open to correction before a task
starts. The file-by-file precedent is the weather card: 8b86b1e9 (data, engine, protocol), d9008554 (terminal),
0b6b0179 (web). docs/superpowers/plans/2026-12-23-finance-cards.md is the sibling plan.

## Decisions (all **call**)

1. **One field, not eight.** `ToolResult.card?: CardDisplay`. The finance plan keeps its own `finance` field; folding
   it into `card` is not part of this plan.
2. **Two placements.** `cardPlacement(card, toolName)` gives `'answer'` or `'detail'`. Answer cards (table from a
   non-shell tool, calc, page, list, clock) are lifted out of the folded tool group, where a weather card goes.
   Detail cards (anything from `run_command`, `grep` or `code_nav`) are drawn only when the tool row is opened, in
   place of its raw text, so a long work turn is not buried in cards. In the terminal a detail card shows only in the
   expanded view, where `result.display` shows today.
3. **Cards of one turn merge.** Consecutive calc cards become one card of lines; all page cards of a turn become one
   "Read 4 pages" card of rows. A research turn with eight fetches gets one card, not eight.
4. **No remote images.** The page's CSP forbids them, so the page card has no favicon or hero picture: site, title,
   description, reading time and date only.
5. **`calculate` stays as it is.** It has no units today, so the card typesets the expression and the result and no
   more. The tool's schema and text do not change.
6. **`now` gains one optional argument, `place`.** Bare `now` keeps its plain row (the time is already in every
   message's `<context>`). With a place it is resolved by the geocoder and Open-Meteo's `timezone`, so the model
   never needs an IANA name. This is the only tool schema that changes, and it must be checked live on Ornith.
7. **Only todos are interactive.** A todo can be ticked and unticked on the page (`todos.set`). Notes and memories
   are read-only cards; the terminal's cards are never interactive.
8. **`run_command` shapes:** `git log` (a table), JSON (a table when it is rows, a tree otherwise) and compiler
   errors (tsc, and the `file:line:col: error: message` family of gcc, clang, swiftc and rustc's short form). Test
   output is left to docs/superpowers/specs/2026-12-21-test-results-design.md, which is not built yet; when both
   match, tests win.
9. **A failed call keeps a `problems` card.** A compile that fails is `isError`, and the runner drops every payload
   from a failed call. `cardSurvivesFailure(card)` is true for `problems` only.
10. **Model text changes in two places only:** `todos` list and `notes` search end with `LIST_CARD_LINE` ("The user
    sees this list on a card: say what matters about it without reading it back."), and `now` with a place says the
    time there. Everything else is display-only.
11. **Elevation for bike and foot routes only,** from Open-Meteo's keyless elevation endpoint, at most 100 samples in
    one request. A failed elevation request leaves the route without a profile and never fails the call.

The author approved the mockup on 2026-12-24 (docs/superpowers/specs/2026-12-23-tool-cards-mockups/index.html), with
four additions:

12. **Show output.** An opened detail card has a quiet "Show output" button that swaps it for the row's plain text,
    with a copy button, and "Show card" to go back. The page only; the terminal keeps decision 2.
13. **Fractions.** `calcTex` sets a division as a fraction, at most two levels deep; the terminal reads it on one line.
14. **Years and ids** in a table have no thousands separators: the label's words include id, year, no, number, port,
    code or zip, or every value is a whole number from 1900 to 2100.
15. **The clock says its age** when a conversation is reopened later, by the weather card's rule.

Settled while building task 1: a table holds at most 100,000 characters in all (`CARD_MAX_TABLE_TEXT`), so a card
always fits a frame; merged calc cards are a view type with `more`; builders skip an item they cannot read and count
it in `more`; JSON nested past 100 levels is refused; `calcTex` lives in `src/interaction/calctex.ts`; columns past 12
are cut without a count.
Settled in review: a page card's `site` is always the final address's hostname, never `og:site_name`, so a page cannot
show another site's name; `CalcCard` has a `more`, and `MatchesCard` a `partial` for a count that stopped early.

## Global constraints

- No new dependency.
- The system prompt and tool schemas stay byte-identical between turns; `card` never reaches a model request
  (`canonicalMessage` leaves it out).
- Every string in a card is untrusted (MCP servers, web pages, command output): it goes through `plainLabel`
  (`src/interaction/plainline.ts`), URLs must be `http:` or `https:`, and the reader and the zod schema refuse
  anything else. `src/engine/protocol/events.ts` and `src/engine/data.ts` fail closed.
- A builder trims to the caps and records what it left out in `more`; it never refuses a payload for being long. A
  reader refuses anything over a cap.
- Tests never touch the network (`vi.stubGlobal('fetch', …)`), the real store (temp HOME from test/setup.ts) or the
  clock (`vi.useFakeTimers` wherever a time is printed).
- User-facing text is sentence case and says what to do next.
- Implementers leave CHANGELOG.md, README.md and PLAN.md to the lead.
- `main` has another session's uncommitted voice work (`version.ts`, `package.json`, the config files, PLAN.md, the
  parity inventory). Land through a temporary index, and apply patches to those working copies instead of checking
  them out. The work is gathered on the branch `tool-cards`, which starts from `finance-cards` because the two change
  the same files; it lands on `main` after that branch does. The protocol minor is the next free one after it.

## Review focus

Each line has its test in the task named.

1. **Hostile or huge card text.** An MCP cell with ANSI escapes, bidi overrides or a newline; a 10,000-row result; a
   200-column one; a 5 MB JSON blob from a command. Labels are cleaned, the builder trims with `more`, and the largest
   card each builder can make stays under `MAX_FRAME_BYTES`. (Tasks 1 and 2)
2. **JSON that almost is a table.** Ragged keys, one row, a nested object in one cell, `"42"` beside `42`, an array of
   strings, an object wrapping one array (`{ "items": [...] }`). Each has one stated answer in `tableFromJson`, and
   "not a table" falls through to the tree or to plain text, never to a half-filled grid. (Task 1)
3. **A failing compile.** `tsc` exits 2 with forty errors: the card survives the failed call, in the live stream and
   in a reopened conversation, while a failed weather or table result still carries nothing. (Tasks 2 and 9)
4. **Highlights on lines that are not ASCII.** rg reports match offsets in bytes; a line with an emoji or CJK text
   before the match, or a line quail cut at 300 characters, must highlight the right letters or none. (Task 10)
5. **A todo that changed under the card.** Ticking one that was deleted since, in a conversation reopened a week
   later, from two windows at once, or twice quickly: the store is the truth, and the row says "This todo is no longer
   on your list." (Task 8)

---

## The payload

```ts
// src/interaction/card.ts (dependency-light: the page imports it)
type Cell = string | number | boolean | null;                  // a string cell is a plain line, at most 200
interface TableCard   { kind: 'table'; title?: string;          // plain line, at most 80
  columns: { label: string; numeric?: true }[];                 // 1–12, labels at most 40
  rows: Cell[][];                                               // 0–200, each as long as `columns`
  more?: number }                                               // rows left out
interface CalcCard    { kind: 'calc'; lines: { expression: string; result: string }[] }   // 1–8, each at most 200
interface PageCard    { kind: 'page'; url: string; site: string; title: string;           // title at most 200
  description?: string;                                         // plain text, at most 300
  words: number; minutes: number; published?: string;           // YYYY-MM-DD
  cut?: true }                                                  // quail read only the start of the page
interface ListCard    { kind: 'list'; of: 'todos' | 'notes' | 'memories';
  items: { id: number; text: string; due?: string; done?: true; created?: number }[];     // 0–50, text at most 500
  changed?: number;                                             // the id an add or done just touched
  more?: number }
interface MatchesCard { kind: 'matches'; query?: string;        // at most 200
  files: { path: string; hits: { line: number; text: string; spans?: [number, number][] }[] }[];  // 1–30 files
  total: number; more?: number }                                // 200 hits in all; text at most 300; spans are UTF-16
interface ProblemsCard { kind: 'problems';
  items: { file: string; line?: number; column?: number; severity: 'error' | 'warning'; message: string;
    code?: string }[];                                          // 1–50, message at most 300
  more?: number }
interface JsonCard    { kind: 'json'; text: string }            // valid JSON, at most 65,536 characters
interface ClockCard   { kind: 'clock'; at: number;              // ms since 1970
  zones: { label: string; timeZone: string }[] }                // 1–3; timeZone passes Intl.DateTimeFormat
type CardDisplay = TableCard | CalcCard | PageCard | ListCard | MatchesCard | ProblemsCard | JsonCard | ClockCard;

// src/interaction/map.ts: three optional additions to MapDisplay
interface MapStep { text: string; distance: number;             // text at most 120
  turn: 'depart' | 'left' | 'right' | 'straight' | 'uturn' | 'roundabout' | 'merge' | 'arrive' }
//   steps?: MapStep[]        0–25
//   profile?: number[]       2–100 elevations in metres, evenly spaced along `route`
//   climb?: number; descent?: number   metres, each >= 0
```

## Tasks

Waves: **A** = 1 and 3 together. **B** = 2. **C** = 4, 6, 7, 9, 10 and 13 together (disjoint files), and 5 once the
mockup is approved. **D** = 8 and 12 together (8 waits for 5's `Transcript.tsx`, 12 for 4's `components.tsx`), then
11 (it edits `src/tools/personal.ts` after 8). **E** = 14.

- [x] **1. The payload.** Create `src/interaction/card.ts`; modify `src/interaction/map.ts`. Tests:
  `test/card-display.test.ts`, additions to `test/map-display.test.ts`.
  - Types exactly as "The payload" above, with the caps as exported constants (`CARD_MAX_ROWS = 200`,
    `CARD_MAX_COLUMNS = 12`, `CARD_MAX_CELL = 200`, `CARD_MAX_ITEMS = 50`, `CARD_MAX_FILES = 30`,
    `CARD_MAX_HITS = 200`, `CARD_MAX_PROBLEMS = 50`, `CARD_MAX_JSON = 65_536`, `CARD_MAX_CALC_LINES = 8`,
    `MAP_MAX_STEPS = 25`, `MAP_MAX_PROFILE = 100`).
  - `readCardDisplay(value: unknown): CardDisplay | undefined`: strict (`onlyKeys`), fails closed, returns a fresh copy.
  - One builder per kind, each trimming to the caps, cleaning with `plainLabel` and ending in the reader:
    `buildTableCard(input: { title?: string; columns: string[]; rows: unknown[][] }): TableCard | undefined` (a column
    is `numeric` when every non-null cell in it is a number), `buildCalcCard`, `buildPageCard`, `buildListCard`,
    `buildMatchesCard`, `buildProblemsCard`, `buildJsonCard(text: string)`, `buildClockCard`.
  - `tableFromJson(value: unknown, title?: string): TableCard | undefined`. The rules: an array of two or more plain
    objects is a table whose columns are the union of keys in first-seen order (a missing key is `null`); an object
    whose only array-valued key holds such an array is that table, titled by the key; a cell that is an object or
    array becomes its JSON text cut to the cell cap; `"42"` stays a string; one row, an array of scalars, or more
    than 12 columns is not a table.
  - `cardPlacement(card: CardDisplay, toolName: string): 'answer' | 'detail'` (decision 2) and
    `cardSurvivesFailure(card: CardDisplay): boolean` (decision 9).
  - `calcTex(expression: string): string` for the terminal and the page: `*` to `\times`, `sqrt(x)` to `\sqrt{x}`,
    `^` to a superscript, `pi` to `\pi`; text it cannot tokenise is returned whole in `\text{}`.
  - `mergeCards(cards: { id: string; card: CardDisplay }[]): { id: string; card: CardDisplay | PagesCard }[]` for
    decision 3, where `interface PagesCard { kind: 'pages'; pages: PageCard[] }` is a view type that never travels:
    adjacent calc cards join (lines past 8 are counted in a `more`), page cards of the list join into one.
  - `readMapDisplay` and `buildMapDisplay` accept the three additions; `profile` without `route` is refused.
  - Tests: each kind round-trips; each cap and rule refused one at a time (201 rows, a row shorter than `columns`, a
    cell with `\x1b[31m`, a `javascript:` URL, a `spans` pair past the text's end, an unknown `timeZone`, an extra
    key); Review focus 1 (builders on 10,000 rows and 200 columns trim and set `more`) and 2 (one case per rule).

- [x] **2. Engine path and protocol.** Modify `src/tools/registry.ts` (`ToolResult.card`, with a doc comment like
  `weather`'s), `src/agent/toolcall.ts` (`ShownBeside`), `src/agent/toolrunner.ts` (copy; on a failed call drop it
  unless `cardSurvivesFailure`), `src/agent/request.ts` (`StoredMessage.card`, `shownCard()`, left out by
  `canonicalMessage`), `src/engine/protocol/events.ts` (`cardDisplaySchema`, a `z.discriminatedUnion('kind', …)` of
  strict objects, in `toolResultSchema`; `steps`, `profile`, `climb` and `descent` in `mapDisplaySchema`),
  `src/engine/protocol/version.ts` (the next minor), `docs/desktop/helper.md` (a section for that minor),
  `src/interaction/blocks.ts` (`Block.card`), `src/interaction/reduce.ts` (`endTool`, same failure rule),
  `src/interaction/replay.ts` (`replayedResults`). Tests: the zod schema added to `test/card-display.test.ts` on the
  same cases as the reader; the pin in `test/desktop-protocol.test.ts`; one valid frame per kind and two invalid ones
  under `test/fixtures/desktop/v1/frames/`; `test/card-session.test.ts` on the pattern of `weather-session.test.ts`.
  - Tests: Review focus 1 (the largest card of each kind is under `MAX_FRAME_BYTES`) and 3 (a failed result keeps a
    `problems` card and loses a `table` one, live and after replay); the card is absent from every model request.
  - Consumes task 1.

- [x] **3. Mockup (asks first).** `docs/superpowers/specs/2026-12-23-tool-cards-mockups/index.html`: every kind, the
  merged calc and pages cards, the route's steps and profile, and an opened tool row holding a detail card; in light
  and dark and at phone width, on Covey's tokens. The author approves the look before task 5 starts. No product code.

- [ ] **4. Terminal.** Create `src/ui/cardlines.ts`; modify `src/ui/markdown.ts` (pull the box drawing out of
  `table()` into an exported `boxTable(header: string[], rows: string[][], numeric: boolean[], width: number): string[]`)
  and `src/ui/components.tsx` (`<ToolCard>` beside `<WeatherCard>` on the normal and the compact row; a detail card
  only when `expanded`, in place of `ToolDisplay`). Test: `test/card-lines.test.ts`.
  - `cardLines(card: CardDisplay, opts: { width: number; plain: boolean; now: number; links: boolean }): CardLine[]`,
    lines of `{ text, tone, href? }` segments like `WeatherLine`, tones `text | muted | faint | accent | warn | error`.
  - Per kind: table = `boxTable` with numbers right-aligned, 10 rows then "… 190 more rows"; calc =
    `latexToUnicode(calcTex(expression))` then `= result` in accent; page = title, then `site · 6 min read · 12 Dec
    2026`, then the description wrapped to two lines; list = `☐`/`☑` rows with `due` in warn when it is past; matches
    = a path line then `  12: text` with the spans in accent; problems = `✗ file:12:5` then the message; json = the
    text pretty-printed and highlighted as a code block, 20 lines then a count; clock = one row a zone, `Tokyo  Thu
    9:41 AM  +14 h`.
  - A path is a file link (`href`) when `links` is on; `plain` uses no box drawing and no glyph without a word.
  - Tests: exact lines at widths 60 and 100 for each kind; no line wider than `width`; `plain` has no `│` or `☐`.
  - Consumes tasks 1 and 2. Produces nothing later tasks call.

- [ ] **5. Page.** Create `web/src/cards.ts` and `web/src/views/CardView.tsx`, `TableCardView.tsx`,
  `CalcCardView.tsx`, `PageCardView.tsx`, `ListCardView.tsx`, `MatchesCardView.tsx`, `ProblemsCardView.tsx`,
  `JsonCardView.tsx`, `ClockCardView.tsx`; modify `web/src/rows.ts` (`CardRow`, `cardRows()`), `web/src/activity.ts`
  (`turnCards()`, which applies `cardPlacement` and `mergeCards`), `web/src/views/Transcript.tsx` (`case 'card'`
  lifted like weather; a detail card inside the opened `ToolLine`), `web/src/app.css`. Tests:
  `test/web-cards.test.ts` and additions to `test/web-rows.test.ts` and `test/web-transcript.test.ts`.
  - `web/src/cards.ts` holds every string the views print, as pure functions: `tableView(card, sort?: { column:
    number; descending: boolean }): TableView` (sorted rows, formatted cells, the first 10 unless opened),
    `pageView`, `listView(card, clock)`, `matchesView`, `problemsView`, `jsonTree(text): JsonNode`,
    `clockView(card, locale)`.
  - Table headers are buttons with `aria-sort`; the tree's nodes are `<details>`; the calc card uses `MathView`
    (`web/src/math.tsx`); a matches or problems path is a button calling `showDiffFile` when `matchDiffPath` finds it
    among this turn's changed files, else plain text.
  - `ListCardView` takes `onTick?: (id: number, done: boolean) => Promise<'ok' | 'gone'>`; without it the boxes are
    drawn but not buttons. Task 8 supplies it.
  - Tests (`renderToStaticMarkup`): each kind; sorting a numeric column orders by number, not text; the merged cards;
    a detail card is absent from the lifted rows and present in the opened tool row; a `http:` page link has
    `rel="noreferrer noopener"`.
  - Consumes tasks 1 and 2 and the approved mockup.

- [x] **6. `calculate`.** Modify `src/tools/calc.ts`: `card: buildCalcCard({ lines })`, one line per `;` part. No
  change to the schema, the description or `output`. Test: `test/calc-card.test.ts` (the card's lines for
  `"sqrt(2); 3^10"`; an invalid expression carries no card).

- [x] **7. `fetch_url`.** Modify `src/tools/web.ts`: `readPage` also returns
  `meta: { description?: string; published?: string; site: string }`, read from the HTML it already has
  (`og:description` then `meta name="description"`; `article:published_time` then `<time datetime>`; `og:site_name`
  then the hostname without `www.`), and `readUrl` adds `card: buildPageCard(…)` with `words` counted from the text
  and `minutes = Math.max(1, Math.round(words / 230))`. `output` and `summary` are unchanged. Test:
  `test/fetch-card.test.ts` against local pages served as `test/fetch-url.test.ts` serves them: each fallback, a page with no meta, a
  plain-text reply (no card), an entity-encoded title, a cut page (`cut: true`).

- [ ] **8. Lists, and ticking a todo.** Modify `src/tools/personal.ts`, `src/store/db.ts`
  (`setTodoDone(id: number, done: boolean): boolean`), `src/engine/protocol/intents.ts`
  (`'todos.set': z.strictObject({ id: z.number().int().positive(), done: z.boolean() })` in the hub's block),
  `src/engine/protocol/results.ts` (`{ todo: { id, text, due?, done } }`), `src/engine/data.ts` (`DATA_METHODS` and
  the case; an unknown id is the `notFound` error), `web/src/views/Transcript.tsx` (passes `onTick` to
  `ListCardView`). Tests: `test/list-cards.test.ts`, additions to `test/desktop-hub.test.ts` and
  `test/web-cards.test.ts`.
  - `todos`: every action answers with the open list after it (`changed` set on add and done; a just-completed todo
    stays on that one card with `done: true`). `notes` and `memory`: the search hits. A delete carries no card.
  - `LIST_CARD_LINE` closes the text of `todos` list and `notes` search when there is at least one item.
  - `onTick` calls `request('todos.set', …)`, ticks at once and rolls back on an error; `notFound` gives `'gone'`, and
    the row then reads "This todo is no longer on your list."
  - Tests: Review focus 5 (a deleted id, a second tick while the first is pending, a card from a replayed
    conversation); `todos.set` with a string id, a negative id or an extra key is refused before the store is touched.
  - Consumes tasks 1, 2 and 5.

- [ ] **9. `run_command` shapes.** Create `src/tools/outputshape.ts`; modify `src/tools/shell.ts` (after the test
  summary is tried and found nothing, `card: outputCard(command, out)`). Test: `test/output-shape.test.ts` (the
  pure detectors) and `test/shell-card.test.ts` (a real command through the tool).
  - `outputCard(command: string, output: string): CardDisplay | undefined`, trying in order:
    `problemsFrom(output)` (tsc's `path(12,5): error TS2345: …` and `path:12:5: error: …` / `warning:`; at least one
    match, and other lines are ignored), `gitLogTable(command, output)` (only when the command runs `git log` and
    every non-empty line is `<7–40 hex> subject`, or the output is whole `commit`/`Author:`/`Date:` records; columns
    Commit, Subject, Author, Date), `jsonCard(output)` (the whole trimmed output parses as JSON and is at most
    262,144 characters: `tableFromJson` first, else `buildJsonCard` when it fits the cap).
  - Output with ANSI colour is stripped before matching. Nothing matched gives no card and today's row.
  - Tests: Review focus 3 (forty tsc errors from a command that exits 2); a log line that merely contains
    `error:` with no `file:line` is not a problem; `git log --oneline | head` works and `git status` gives no card;
    `echo '[1,2,3]'` gives a json card and `echo 42` gives none; a 5 MB JSON output gives none.
  - Consumes tasks 1 and 2.

- [x] **10. `grep` and `code_nav`.** Modify `src/tools/fs.ts` (`rgMatches` also returns each match's `submatches`;
  `searchWithRg` builds a `matches` card from the same filtered, capped matches it prints, so a blocked file is in
  neither) and `src/tools/code.ts` (`definition`, `references` and `implementations` give a `matches` card;
  `diagnostics` gives a `problems` card; `hover` and `outline` are unchanged). Tests: `test/grep-card.test.ts` and
  additions to `test/code.test.ts`.
  - `utf16Spans(text: string, byteSpans: [number, number][]): [number, number][]` in `src/tools/fs.ts`: converts rg's
    byte offsets, and drops a span that starts past the 300-character cut or was lost when `runRg` shrank the line.
  - The plain-text retry, the case retry and `grepFallback` all carry a card (the fallback without spans).
  - Tests: Review focus 4 (`"naïve 日本語 match"`, an emoji before the match, a 2,000-character line); a file under a
    deny rule appears in neither the text nor the card; `total` counts what the cap left out.
  - Consumes tasks 1 and 2.

- [ ] **11. `now` for a place.** Modify `src/tools/personal.ts` (`nowTool`: schema
  `{ place: z.string().optional().describe('City or place to get the time for; leave out for the user\'s own time') }`,
  `risk: (a) => (a.place ? 'network' : 'safe')`), `src/tools/location/weather.ts` (export
  `placeTimeZone(place: Place, signal: AbortSignal): Promise<string>`, a forecast request with `timezone=auto` and no
  variables), `src/clock.ts` (`timeIn(timeZone: string, now?: Date): string` and
  `hoursAhead(timeZone: string, now?: Date): number`). Regenerate `test/fixtures/tool-schemas.json` and
  `tool-treatment.json` (`WRITE_TOOL_FIXTURES=1`) and the parity inventory (`npm run parity`). Test:
  `test/now-place.test.ts`.
  - Text with a place, pinned in the test: `Tokyo, Japan: Thursday, December 24, 2026, 9:41 AM (Asia/Tokyo), 14 hours
    ahead of the user.` Card: the user's zone first, the place second. Bare `now` answers exactly as today, no card.
  - Tests: a half-hour zone (Kolkata, "10.5 hours ahead"), a place behind the user, the same zone ("the same time
    as the user"), a date that differs, a DST boundary on a held clock, a place the geocoder does not find (an error
    naming the place), and the weather tool's own tests untouched.
  - Consumes tasks 1 and 2. Runs after task 8.

- [ ] **12. `route` steps and climb.** Create `src/tools/location/elevation.ts`; modify `src/tools/location/route.ts`,
  `web/src/views/MapView.tsx` and `src/ui/components.tsx` (`MapsLink`). Tests: `test/route-steps.test.ts`,
  additions to `test/web-map.test.ts`.
  - `stepTurn(maneuver: { type: string; modifier?: string }): MapStep['turn']` beside `stepText`; `steps` holds the
    same first 25 the text lists.
  - `routeProfile(route: [number, number][], signal: AbortSignal): Promise<{ profile: number[]; climb: number;
    descent: number } | undefined>`: at most 100 evenly spaced vertices to
    `https://api.open-meteo.com/v1/elevation?latitude=…&longitude=…`; undefined on any failure. Called for `bike` and
    `foot` only. Confirm the 100-coordinate limit against the live endpoint before writing the fixture.
  - Page: under the map, a `<details>` of numbered steps with a turn glyph each, and for a profile an SVG area chart
    with "↑ 240 m  ↓ 180 m" (feet when `imperial()` in `src/tools/location/units.ts` says so). Terminal: one
    line, `↑ 240 m ↓ 180 m`, after the Maps link; the steps stay in the text the model read.
  - Tests: a car route has steps and no profile; the elevation host answering 500 still gives a route; a flat profile
    draws a line and divides by nothing; the saved conversation redraws both.
  - Consumes tasks 1 and 2.

- [x] **13. Tables from MCP tools.** Modify `src/mcp/client.ts` (`callResult`): when the reply is not an error,
  `card: tableFromJson(r.structuredContent)`, else `tableFromJson` of the text when the whole text parses as JSON;
  the title is the tool's name. `output` is unchanged. Test: `test/mcp-table.test.ts`, on the fake server `test/mcp.test.ts`
  uses.
  - Tests: Review focus 1 against a fake server (a cell with an escape sequence, 10,000 rows); text that is prose
    carries no card; an error reply carries none.
  - Consumes tasks 1 and 2.

- [ ] **14. Verify and document (lead).** `npm run check` on `main`. Live against Ornith on llama-server, in the
  terminal, `quail web --origin http://localhost:4318` and the desktop app: "what's 18% of 2,340, and its square
  root?", "read https://… and tell me the gist", "add milk to my todos" then tick it on the page and ask "what's on
  my list?", "what time is it in Tokyo?", "walking route to the library", a work-mode turn that greps, breaks the
  build and runs `git log --oneline`, and one MCP tool that returns rows. Check that Ornith still calls `now` with no
  argument for the plain question, does not read a todo list back, and that `quail bench verify` reports the same
  cache prefix as before. Then README (cards, `now`'s `place`), CHANGELOG under `[Unreleased]`, PLAN.md.
