# Finance cards: quotes and companies

Approved by the author on 2026-12-23 ("Yes, run with it"), on keyless Yahoo data. The points marked **(call)** are the
builder's choices, not the author's, and are open to correction.

## Intent

A question about money ("how's Nvidia doing?", "price of gold", "Tesla's P/E", "euro to dollar") should get live
numbers and a chart, the way a weather question gets a card. Today the prompts send "prices" to `web_search`, and the
answer is a summary of whatever pages came back.

## Goals, and what would make it a failure

- Two tools cover stocks, ETFs, indices, commodities, currencies and crypto. Ask mode goes from 8 tools to 10 and chat
  from 21 to 23; "few tools per mode" (PLAN.md §1) is why there are two and not six.
- The model never needs a ticker. Ornith should be able to pass "apple" or "gold" as the author said it.
- The same card in the terminal, quail web and the desktop app (which loads the web client).
- No key and no signup.
- A failure, even if it works: the card and the answer disagree; a stale price shown as current; the model giving buy
  or sell advice because the tool text invited it; a new dependency for charts.

## Approaches

1. **Keyless Yahoo for everything (picked).** Checked live on 2026-12-23: `v8/finance/chart` and `v1/finance/search`
   answer with no key; `v10/finance/quoteSummary` answers once a cookie and crumb are fetched. Covers every asset
   class worldwide. Unofficial, so it can break without notice; the errors must say so plainly.
2. **Yahoo for prices, a keyed provider (Finnhub or FMP) for company figures.** Steadier figures, but a key to set in
   the shell, the desktop keychain allowlist and Fly. Kept as the fallback if (1) proves flaky.
3. **An MCP finance server.** Ruled out: MCP results have no display payload, so there would be no card.

## The tools

Both are `risk: 'network'` with `traitsFor({})`, core tier, in ask and chat. Neither is in code or work mode.

**`quote`** `{ symbols: string, range?: string }`

- `symbols`: one to four names or symbols, separated by commas: `"apple"`, `"gold"`, `"NVDA, AMD"`, `"EUR/USD"`.
- `range`: `1d` (default), `5d`, `1mo`, `6mo`, `ytd`, `1y`, `5y`, `max`. The description maps words to values
  ("today" 1d, "this week" 5d, "this year" ytd, "over the last year" 1y), as `weather` does for `days`.
- Two or more symbols make a comparison, drawn as percent change from the start of the range.

**`company`** `{ company: string }`

- What it does, sector, market cap, P/E, forward P/E, EPS, dividend yield, beta, profit margin, revenue growth, the
  52-week range, the next earnings date, and revenue and earnings for up to four years and four quarters.
- A symbol that is not a company (gold, bitcoin, an index) is an error that names `quote`.

**Resolving a name** (`resolveSymbol`, shared), in this order:

1. A built-in table **(call)**: commodities (gold `GC=F`, silver, copper, platinum, palladium, crude oil `CL=F`, Brent,
   natural gas, gasoline, wheat, corn, soybeans, coffee, sugar, cocoa, cotton), the main indices (S&P 500, Dow,
   Nasdaq, Russell 2000, FTSE 100, DAX, Nikkei, VIX) and bitcoin and ethereum.
2. A currency pair: `EUR/USD` or `EURUSD` becomes `EURUSD=X`.
3. Text that already looks like a symbol (`AAPL`, `7203.T`, `^GSPC`) is tried as it is.
4. Yahoo's search; the first result of a known kind wins.

The text the model reads names the symbol that was chosen, so a wrong match is visible and correctable. Nothing found
is an error: `No market symbol found for "…". Try the ticker.`, which adds `(tried GC=F)` when the symbol tried is not
what was typed.

Three rules the build added:

- Text taken as a symbol that Yahoo does not know ("NVIDIA" in capitals) is searched once before failing. A table or
  currency-pair hit is never retried, so "GOLD" cannot become a company with gold in its name.
- `symbols` is split on commas, but a piece that is only a corporate suffix ("Tesla, Inc.") stays with its name. A
  list sent as an array is joined, since a small model may send one.
- One of several symbols failing leaves the others drawn, and the text says which was not found.

**What the model reads.** A few plain lines per symbol: name, symbol, exchange, price and currency, change over the
range, the range's low and high, and the market time. Then one closing line: "The user already sees these figures on a card with a chart. Answer in one or two sentences: give a figure
only if the user asked for it, and do not list the others or describe the card." (`FINANCE_CARD_LINE`; the first
wording, "say what they mean, without repeating them", made Ornith describe the card.) No recommendation wording.
Analyst targets and ratings are left out of both the text and the card **(call)**.

**Prompts.** The ask and chat prompts name the two tools. `webLine` (`src/modes/index.ts`) and grounding
(`src/modes/grounding.ts`) keep "prices" for shop prices and send market prices to `quote`. News stays with
`web_search`.

## Data

One display-only field, `ToolResult.finance`, a union on `kind` **(call: one field, so the engine path is walked
once)**. The model never sees it, so the cached prefix does not change between turns.

```ts
type FinanceRange = '1d' | '5d' | '1mo' | '6mo' | 'ytd' | '1y' | '5y' | 'max';
type AssetKind = 'stock' | 'etf' | 'fund' | 'index' | 'future' | 'currency' | 'crypto';

interface QuoteDisplay {
  kind: 'quote';
  at: number;                      // when it was fetched, ms since 1970
  range: FinanceRange;             // the range that was asked for
  quotes: Quote[];                 // 1–4
}
interface Quote {
  symbol: string;                  // at most 16, [A-Z0-9.^=-]
  name: string;                    // plain one-line label, at most 80 (isPlainLine)
  exchange: string;                // plain line, at most 40
  asset: AssetKind;
  currency: string;                // 3 or 4 letters
  decimals: number;                // 0–6, Yahoo's priceHint; 0 for a share or fund in a currency with no minor unit
  zone?: string;                   // the exchange's IANA time zone, so a daily close is dated by the market's day
  price: number;
  previousClose: number;
  marketTime: number;              // the price's own time, ms
  state: 'open' | 'pre' | 'post' | 'closed';   // from the trading periods at fetch time
  dayLow?: number; dayHigh?: number; yearLow?: number; yearHigh?: number; volume?: number;
  series: { range: FinanceRange; t: number[]; c: number[] }[];   // 0–5; seconds and closes, same length, 2–300 points
}
interface CompanyDisplay {
  kind: 'company';
  at: number;
  symbol: string; name: string; exchange: string; currency: string;
  price: number; previousClose: number;
  sector?: string; industry?: string; country?: string; employees?: number;
  summary?: string;                // plain text, at most 600
  website?: string;                // https only
  facts: { marketCap?: number; pe?: number; forwardPe?: number; eps?: number; dividendYield?: number; beta?: number;
    profitMargin?: number; revenueGrowth?: number; yearLow?: number; yearHigh?: number };
  nextEarnings?: string;           // YYYY-MM-DD
  financialCurrency?: string;
  years: { label: string; revenue: number; earnings: number }[];      // 0–4
  quarters: { label: string; revenue: number; earnings: number }[];   // 0–4
}
```

- One symbol carries the series for `1d`, `1mo`, `1y` and `5y`, plus the asked range when it is another one, so the
  page can switch ranges without a new request. A comparison carries only the asked range (four symbols would be
  twenty requests otherwise).
- Intervals **(call)**: 1d 5m, 5d 30m, 1mo/6mo/ytd/1y 1d, 5y 1wk, max 3mo. Null closes are dropped. A series over 300
  points is thinned evenly, keeping the last point. A range with fewer than two closes (before the open, a listing
  from today) is left out, and the card then shows its numbers without a chart.
- Every number is finite; prices and closes are positive, except for a future, whose price, previous close, bounds
  and closes may be zero or negative (oil in April 2020).
- The change on `1d` reads "today" while the market is open or after hours, and "last session" before the open or
  when it is closed: before the open the price is still yesterday's close.
- The words for ranges, states and moves live in `src/interaction/financewords.ts`, shared by the terminal, the page
  and the model's text, so the card and the answer cannot disagree.
- `readFinanceDisplay` in `src/interaction/finance.ts` reads it strictly and fails closed, and the builders end by
  calling it. The zod schema in `src/engine/protocol/events.ts` applies the same rules; one test holds both to the same
  cases.
- The engine path follows `weather`: `ToolResult`, the toolrunner (dropped on a failed call), `StoredMessage` and a
  `shownFinance` reader, `replayedResults`, the frame schema (the next protocol minor, an optional field), `endTool`
  and the tool `Block`.

**Yahoo** (`src/tools/finance/yahoo.ts`): `getJson` with the abort signal and a 20 s timeout. The cookie and crumb are
kept in memory only, fetched on first need and once more after a 401. Yahoo's crumb endpoint answers quail's own
User-Agent with 429, so this file alone sends a browser-like one. An error names the source and what to try: `Yahoo Finance refused the request (HTTP
429). Wait a minute and ask again.`

## What the author sees

**Web and desktop app.** A card under the tool row and above the answer, lifted out of the folded tool group as the
weather card is. No remote images (the CSP forbids them), so no logos.

- **Quote.** Name, symbol, exchange and state on one line. The price in Literata with its currency; under it the
  change, with ▲ or ▼ as well as colour. A hand-written SVG line chart with a faint fill, a dashed line at the
  previous close on `1d`, and a crosshair on hover or arrow keys that names the date and price. Range tabs (1D, 1M,
  1Y, 5Y, and the asked range) switch the series and the change figure. Below: the day's range, a 52-week range bar
  with a dot for now, and volume. Always an "as of" line with the market time; "closed", "pre-market" or "after
  hours" when it is not open.
- **Comparison.** One line a symbol, in percent change from the start of the range, each labelled at its right end
  and in a legend with its change. No tabs.
- **Company.** Name, symbol and sector; the summary clamped to two lines with "more"; a grid of the facts; bars for
  revenue and earnings with a years and quarters switch; the next earnings date; the website as a link.
- **Screen readers.** The drawing is `aria-hidden`; a `figcaption.sr-only` sentence carries the numbers, as on the
  weather card.
- **Reopened conversations** draw the card from the saved numbers, and the "as of" line shows how old they are.

**Terminal.** Fixed lines from a pure `financeCard(display, { width, plain, light })` in `src/ui/financelines.ts`:

```
Apple Inc. (AAPL) · NasdaqGS · closed                342.43 USD
▲ 0.89 (+0.26%) today          52-wk 243.42 ━━━━━━━●━ 360.83
  ⡠⠤⠒⠉⠑⠢⣀⡠⠔⠊⠉⠒⠤⣀⠤⠒⠊⠉   1Y  +28.4%
```

The chart is braille dots, six rows tall, for the asked range only. A comparison is one row a symbol with its change
and a small bar. A company is the header, the facts in two columns and one bar row a year. The `plain` variant drops
the drawing and says the range in a sentence.

## Left to the builder

File layout under `src/tools/finance/`, the Covey tokens for up and down, the exact chart geometry, the fixture
symbols, and the wording of the approval rows (`toolVerb`, `SESSION_GRANT`, the page's `TOOL_VERBS`).

## Not doing

- News, options, portfolios, watchlists, alerts, or a live-updating price.
- Analyst ratings and price targets.
- A keyed provider, a config key, or a setting. There is nothing to configure.
- A card in the SwiftUI app (`macos/`, being retired).
- Candlesticks, volume bars or technical indicators.
