# Finance Cards Implementation Plan

> **For agentic workers:** run this through CLAUDE.md's workflow: one implementer per task in its own worktree, test
> first, a reviewer before it lands, the lead lands on `main`. Tick the boxes as tasks land.

**Goal:** Money questions get live numbers and a chart: a `quote` tool and a `company` tool, each with a card in the
terminal, quail web and the desktop app.

**Architecture:** Two keyless tools fetch from Yahoo Finance and return text for the model plus a display-only
`finance` payload. The payload follows `weather`'s path (tool result, stored message, frame, transcript block) and is
drawn by a pure line builder in the terminal and by hand-written SVG on the page. The desktop app loads the page.

**Tech stack:** TypeScript, zod, `fetch`, Ink, React 19 with Astryx and plain CSS. No new dependency.

**Spec:** docs/superpowers/specs/2026-12-23-finance-cards-design.md. The weather card's commits are the file-by-file
precedent: 8b86b1e9 (data, engine, protocol), d9008554 (terminal), 0b6b0179 (web).

## Global constraints

- No new dependency. Charts are hand-written (braille in the terminal, SVG on the page).
- The system prompt and tool schemas stay byte-identical between turns; the payload never reaches a model request.
- Tests never touch the network: `vi.stubGlobal('fetch', …)` answers Yahoo's hosts from `test/fixtures/finance/*.json`
  and gives 503 to anything else. `Date.now` is held where a time is printed.
- Every string from Yahoo is untrusted: labels go through `plainLabel`, `website` must be `https:`, and the reader and
  the zod schema refuse anything else (`src/engine/protocol/events.ts` fails closed).
- User-facing text is sentence case and says what to do next. No buy or sell wording anywhere.
- Implementers leave CHANGELOG.md, README.md and PLAN.md to the lead.
- `main` has another session's uncommitted voice work in `version.ts`, `package.json`, the config files, PLAN.md and
  the parity inventory. Land through a temporary index, and apply patches to those working copies instead of
  checking them out. The protocol minor is 1.23 unless that work has taken it by then.

## Review focus

Each line has its test in the task named.

1. **A name that matches the wrong thing.** "gold" must be the future `GC=F`, not Gold.com Inc; "apple" must be
   `AAPL`, not its single-stock future. The table wins over search, search skips kinds it does not know, and the model
   text names the symbol chosen. (Task 2)
2. **Yahoo misbehaving.** An expired crumb (401), a rate limit (429), an HTML page where JSON was expected: one retry
   after a 401, then an error that names Yahoo and what to try, and no card. (Tasks 2 and 4)
3. **One symbol of several fails.** "NVDA, AMD, notathing": the two good ones still draw, and the text says which one
   was not found. All failing is an error. (Task 4)
4. **A series that cannot be charted.** Before the open on `1d`, a listing from today, every close null, or every
   close equal: the card shows its numbers with no chart, or a flat line, and nothing divides by zero. A quote's
   `series` may be empty. (Tasks 1, 5 and 6)
5. **Numbers that are not dollars and cents.** Toyota in yen (0 decimals), EUR/USD (4), bitcoin, a negative oil
   future, a market cap in trillions, a company with a loss (negative earnings bars): each formats by `decimals` and
   by magnitude ("4.98T"), the same in the terminal and on the page. (Tasks 5 and 6)

---

## Tasks

Waves: **A** = 1, 2 and 3 together. **B** = 4. **C** = 5, 6 and 7 together (7 waits for the mockup's approval).
**D** = 8.

- [x] **1. The payload.** Create `src/interaction/finance.ts` (dependency-light: the page imports it). Test:
  `test/finance-display.test.ts`.
  - Types exactly as the spec's Data section: `FinanceRange`, `AssetKind`, `Quote`, `QuoteDisplay`, `CompanyDisplay`,
    and `type FinanceDisplay = QuoteDisplay | CompanyDisplay`. `Quote.series` holds 0 to 5 entries.
  - `FINANCE_RANGES: readonly FinanceRange[]`, `FINANCE_MAX_POINTS = 300`, `FINANCE_MAX_QUOTES = 4`.
  - `readFinanceDisplay(value: unknown): FinanceDisplay | undefined`: strict, fails closed, returns a fresh copy.
  - `buildQuoteDisplay(input: { at: number; range: FinanceRange; quotes: Quote[] }): QuoteDisplay | undefined` and
    `buildCompanyDisplay(input: Omit<CompanyDisplay, 'kind'>): CompanyDisplay | undefined`; both end in the reader.
  - `thinSeries(t: number[], c: (number | null)[]): { t: number[]; c: number[] }`: drops null closes, thins evenly to
    300 and keeps the last point.
  - `rangeChange(q: Quote, range: FinanceRange): { from: number; abs: number; pct: number } | undefined`: from
    `previousClose` on `1d`, else from the series' first close; undefined without a base.
  - `formatPrice(n: number, decimals: number): string` and `formatBig(n: number): string` ("4.98T", "391.04B",
    "-2.1M"), shared by the terminal and the page.
  - Tests: a valid quote and company round-trip; each rule in the spec refused one at a time (5 quotes, `t` and `c`
    of different lengths, 301 points, an `http:` website, a non-finite price, an unknown range, an extra key);
    `thinSeries` on 1,000 points gives 300 ending on the last; `rangeChange` on a flat and an empty series;
    `formatPrice(3565, 0)`, `(1.0689, 4)`, `(-37.63, 2)`.

- [x] **2. Yahoo and symbols.** Create `src/tools/finance/yahoo.ts`, `src/tools/finance/symbols.ts` and trimmed live
  captures in `test/fixtures/finance/` (`chart-aapl-1d.json`, `chart-gcf-1y.json`, `chart-7203t-1y.json`,
  `chart-eurusd-1mo.json`, `search-apple.json`, `search-gold.json`, `summary-aapl.json`). Tests:
  `test/finance-yahoo.test.ts`, `test/finance-symbols.test.ts`.
  - `fetchChart(symbol: string, range: FinanceRange, signal: AbortSignal): Promise<ChartData>` where `ChartData` is
    `{ meta: Omit<Quote, 'series'>; t: number[]; c: number[] }`, already thinned. Intervals: 1d 5m, 5d 30m,
    1mo/6mo/ytd/1y 1d, 5y 1wk, max 3mo. `asset` from `instrumentType`; `state` from `currentTradingPeriod` and the
    fetch time.
  - `searchSymbols(query: string, signal: AbortSignal): Promise<{ symbol: string; asset: AssetKind; name: string }[]>`:
    only kinds in `AssetKind`.
  - `fetchSummary(symbol: string, signal: AbortSignal): Promise<Omit<CompanyDisplay, 'kind' | 'at'>>` from modules
    `price,assetProfile,summaryDetail,defaultKeyStatistics,financialData,calendarEvents,earnings`. It throws
    `NotACompany` (carrying the asset kind) when `price.quoteType` is not `EQUITY`.
  - The crumb: a module-private session `{ cookie, crumb }`, fetched from `https://fc.yahoo.com` then
    `/v1/test/getcrumb` on first need, cleared and refetched once after a 401. Memory only. `resetYahooSession()` is
    exported for tests.
  - Start from `getJson` (`src/tools/location/http.ts`). If the live check shows Yahoo refusing quail's User-Agent,
    this file sends a browser-like one, with a comment saying why.
  - Errors: `Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.`; for a body that is not
    JSON, `Yahoo Finance sent an answer quail could not read. Try again, or use web_search.`
  - `resolveSymbol(text: string, signal: AbortSignal): Promise<string>` in the spec's order: `KNOWN_SYMBOLS` (the
    table, keyed by lower-case name with aliases such as "oil", "crude" and "wti"), `currencyPair(text)`, then
    `/^[A-Z0-9.^=-]{1,16}$/` as typed, then search. Nothing found throws `No market symbol found for "…". Try the
    ticker.` (with `(tried GC=F)` when the symbol tried is not what was typed; see the spec for the rules the build added).
  - Tests: Review focus 1 and 2; "EUR/USD", "eurusd" and "eur usd" all give `EURUSD=X`; `aapl` in lower case goes to
    search, `AAPL` does not; the crumb is fetched once across two summaries and twice after a 401; `state` at four
    held times (before, during, after the session and at the weekend).

- [x] **3. Mockup (asks first).** `docs/superpowers/specs/2026-12-23-finance-cards-mockups/index.html`: the quote,
  comparison and company cards with the fixture numbers, in light and dark and at phone width, using Covey's tokens.
  The author approves the look before task 7 starts. No product code.

- [x] **4. Engine path and protocol.** Modify `src/tools/registry.ts` (`ToolResult.finance`), `src/agent/toolcall.ts`
  (`ShownBeside`), `src/agent/toolrunner.ts` (copy, and drop on a failed call), `src/agent/request.ts`
  (`StoredMessage.finance`, `shownFinance()`, left out by `canonicalMessage`), `src/engine/protocol/events.ts`
  (`financeDisplaySchema`, a `z.strictObject` union on `kind`, in `toolResultSchema`), `src/engine/protocol/version.ts`
  (minor 23), `docs/desktop/helper.md` (a 1.23 section), `src/interaction/blocks.ts` (`Block.finance`),
  `src/interaction/reduce.ts` (`endTool`), `src/interaction/replay.ts` (`replayedResults`). Tests: add the zod schema
  to `test/finance-display.test.ts` on the same cases as the reader; the pin in `test/desktop-protocol.test.ts`; one
  valid and two invalid frames under `test/fixtures/desktop/v1/frames/`; a 4-symbol, 300-point payload stays under
  `MAX_FRAME_BYTES`.
  - Consumes task 1's types and reader.

- [x] **5. The tools and the prompts.** Create `src/tools/finance/quote.ts` (`quoteTool`), `src/tools/finance/company.ts`
  (`companyTool`) and `src/tools/finance.ts` (`export const financeTools = [quoteTool, companyTool]`). Modify
  `src/modes/index.ts` (both tools in ask and chat; the prompt lines at :283 and :305 name them; `webLine` at :271
  keeps "prices" for things you buy and sends market prices to `quote`), `src/modes/grounding.ts` (search=false for
  "a stock, commodity, currency or crypto price, or a company's figures: the quote and company tools answer those"),
  `src/interaction/approvals.ts` (`toolVerb`, `SESSION_GRANT`). Regenerate `test/fixtures/tool-schemas.json` and
  `tool-treatment.json` (`WRITE_TOOL_FIXTURES=1`) and the parity inventory (`npm run parity`). Tests:
  `test/finance-tools.test.ts`, `test/finance-session.test.ts`, and additions to `test/grounding.test.ts` and
  `test/tool-treatment.test.ts`.
  - Schemas, flat: `quote` `{ symbols: z.string(), range: z.enum(FINANCE_RANGES).optional() }` (default `1d`);
    `company` `{ company: z.string() }`. Both `risk: 'network'`, `traits: traitsFor({})`, core tier.
  - `quote` splits `symbols` on commas, keeps the first four, resolves and fetches them together. One symbol fetches
    `1d`, `1mo`, `1y`, `5y` and the asked range; several fetch only the asked range.
  - Model text per symbol, pinned byte for byte in the test:
    `Apple Inc. (AAPL), NasdaqGS: 342.43 USD, up 0.89 (+0.26%) today. Range low 340.38, high 343.11. As of Tue 22 Dec,
    4:00 PM EST, market closed.` Then `FINANCE_CARD_LINE`, the spec's closing sentence.
  - `company` on a non-company: `Gold (GC=F) is a commodity future, not a company. Use quote for its price.`
  - Tests: Review focus 2 and 3; the payload is absent from every model request and present after replay
    (`weather-session.test.ts` is the pattern); a failed call stores no payload; `test/work-mode.test.ts` still passes
    untouched; ask has 10 tools and chat 23.
  - Consumes tasks 1, 2 and 4.

- [x] **6. Terminal.** Create `src/ui/financelines.ts`; modify `src/ui/components.tsx` (`<FinanceCard>` beside
  `<WeatherCard>`, on the normal and the compact row). Test: `test/finance-lines.test.ts`.
  - `brailleChart(values: number[], width: number, rows: number): string[]`: 2×4 dots a cell, the last value in the
    last column; a flat series is a line through the middle; fewer than 2 values gives `[]`.
  - `financeCard(d: FinanceDisplay, opts: { width: number; plain: boolean; light: boolean }): FinanceLine[]`, lines of
    `{ text, tone }` segments like `WeatherLine`, with tones `text | muted | faint | up | down`. Layout as the spec's
    sketch: six chart rows for one symbol; one row a symbol for a comparison; header, facts in two columns and one
    bar row a year for a company. Up and down always carry ▲ or ▼. `plain` has no drawing and one sentence for the
    range.
  - Tests: exact lines at widths 60 and 100 for each kind; Review focus 4 and 5; `plain` has no braille and no bars;
    no line is wider than `width`.
  - Consumes tasks 1 and 4.

- [x] **7. Page.** Create `web/src/finance.ts`, `web/src/views/LineChart.tsx`, `QuoteView.tsx` and `CompanyView.tsx`;
  modify `web/src/rows.ts` (`FinanceRow`, `financeRows()`), `web/src/activity.ts` (`turnFinances()`; `quote` and
  `company` in `TOOL_VERBS` and `DEEDS`), `web/src/views/Transcript.tsx` (`case 'finance'`, lifted out of the folded
  group), `web/src/app.css` and `web/src/astryx.css` (up and down tokens for both themes). Tests:
  `test/web-finance.test.ts` and additions to `test/web-rows.test.ts` and `test/web-transcript.test.ts`.
  - `quoteCard(d: QuoteDisplay, clock: CardClock, range: FinanceRange): QuoteCardView` and
    `companyCard(d: CompanyDisplay, clock: CardClock): CompanyCardView`: every string the views print, including the
    "as of" line and the screen-reader sentence.
  - `linePath(values: number[], w: number, h: number): string` (an SVG path; flat and single-point safe) and
    `nearestIndex(x: number, w: number, count: number): number` for the crosshair.
  - Range tabs are buttons with `aria-pressed`; the chart takes focus and moves the crosshair with the arrow keys; the
    drawing is `aria-hidden` under a `figcaption.sr-only`. The company's bars switch between years and quarters.
  - Tests (`renderToStaticMarkup`): each kind in both themes' classes; switching the range changes the path and the
    change figure; Review focus 4 and 5; a comparison has no tabs; a card fetched yesterday says so.
  - Consumes tasks 1 and 4 and the approved mockup.

- [ ] **8. Verify and document (lead).** `npm run check` on `main`. Live against Ornith on llama-server, in the
  terminal, `quail web --origin http://localhost:4318` and the desktop app: "how's Apple doing?", "price of gold
  this year", "compare Nvidia and AMD over five years", "what's Tesla's P/E?", "euro to dollar", and one made-up
  name. Check that Ornith picks the tools unprompted and does not repeat the card's numbers. Then README (the two
  tools, no key needed, Yahoo is unofficial), CHANGELOG under `[Unreleased]`, PLAN.md.
