# Funds without a ticker: implementation plan

**Goal:** an investment can be a fund without a ticker, valued by the return of a public fund it follows.

**Architecture:** `yahoo.ts` reads a return with dividends, `src/money` stores and values the fund, the protocol carries
it, and the Investments tab adds and shows it. One new table each for the funds and the returns, so an existing
money.db needs no migration.

**Spec:** docs/superpowers/specs/2026-12-30-followed-funds-design.md

## Global constraints

- CLAUDE.md's rules: test first, plain English in sentence case, comments say why, 120 columns.
- Yahoo gets symbols and a standard range only: never a day, a name of the fund or an amount.
- Money records stay on the Mac; `test/` uses `FakeYahoo`, never the network.

## Review focus

- A dividend between the balance day and now: the value must not drop by it.
- A balance on a weekend or holiday, or on today: base is the last close on or before it; growth 1 when nothing followed.
- Today's row without a close (Yahoo sends null): the last close with a figure counts.
- Yahoo down: the last stored return is used and marked old; a changed balance day with none stored is refused on save.
- A cheaper fund than the one followed: it gains the difference, and the words say "less".

### Task 1: the return, from Yahoo

Files: `src/tools/finance/yahoo.ts`, its existing test file.

`fetchReturn(symbol: string, since: string, signal: AbortSignal): Promise<{ meta: ChartData['meta']; growth: number; until: string } | undefined>`

- Asks for `interval=1d` and the smallest `range` of 1mo, 3mo, 6mo, 1y, 2y, 5y, 10y that covers `since` with 10 days to
  spare. Uses `indicators.adjclose[0].adjclose`, which has dividends and splits in it.
- `growth` is the last adjusted close over the last one on or before `since`; `until` is the day of the last one. Days are
  in the market's zone. `undefined` when no close is on or before `since`. No adjusted closes at all: unreadable.
- Tests: a dividend between (price falls, adjusted doesn't), weekend base, null last row, `since` too early, `since` after
  the last close gives 1, and that the address holds no `period1` and no day.

### Task 2: records and value

Files: `src/money/types.ts`, `db.ts`, `records.ts`, `prices.ts`; `test/money-prices.test.ts`, `test/money-records.test.ts`.

```ts
export interface FollowedFund {
  name: string;
  balanceCents: number;
  /** The day the balance is from, at its end. */
  on: string;
  /** Yearly fees in percent, as text so they stay as typed: its own, and that of what it follows. */
  fee: string;
  followedFee: string;
}
type Holding = { id; accountId; symbol; costCents } & ({ units: string; fund?: undefined } | { units?: undefined; fund: FollowedFund });
```

- Tables `followed_funds (holding_id PRIMARY KEY → holdings ON DELETE CASCADE, …)` and
  `returns (symbol, since, name, currency, growth, until, fetched, PRIMARY KEY (symbol, since))`. `holdings.units` is ''
  for a fund. Changing one kind into the other on save works, and leaves no fund row behind.
- Value: `round(balanceCents × growth × (1 − (fee − followedFee)/100) ^ (days/365))`, days from `on` to `until`, never
  below 0. A pure exported function with its own tests: 50,000.00, growth 1.02, 0.10 and 0.015, 365 days → 50,956.65.
- Freshness, sharing of requests, the minute after a failure, `stale`, `asOf`, today's stored values and the 10 billion
  limit all work as for a ticker. `price` is absent.
- Refusals before Yahoo is asked: empty name or over 100 characters, a balance that is not above zero or too large, a
  day in the future, not a day or over 9 years ago, a fee outside 0 to 10 or with over 4 decimals. After: another
  currency, a kind that isn't stock/etf/fund, no close by that day. Each says what to change.

### Task 3: protocol, engine and chat

Files: `src/engine/protocol/{version,intents,results}.ts`, `src/engine/money.ts`, `src/tools/money.ts`, their tests.

- Minor version 37. `money.holding.save` takes exactly one of `units` and `fund` (strict object). Replies and `named`
  give the fund's own name.
- The chat tool's line says that it is an estimate, what it follows and since when, instead of units.

### Task 4: the Investments tab

Files: `web/src/money.ts`, `web/src/views/MoneyInvestments.tsx`, `test/web-money.test.ts`,
`test/web-money-tabs-mounted.test.ts`.

- The add form starts with a choice "Share or fund with a ticker" / "Fund without a ticker"; editing keeps the kind.
- Fields: "Name of the fund", "Fund it follows" (ticker or name, like FXAIX), "Balance", "As of" (the existing day field,
  yesterday at first), "Total you paid", "Its fee, % a year", "Fee of the fund it follows, % a year", account.
- Row: name; `Follows FXAIX · estimate · <account>`; `Balance from <day> · fee costs about $43 a year more than FXAIX`
  (`less than` when cheaper, nothing about the fee when equal); Paid; value and gain as now.
- `feeCostHelp`-style wording is a pure function in `web/src/money.ts` with tests.
- After saving: "Saved Spartan 500. It follows FXAIX."

### Task 5 (lead): docs

`docs/guide/money.md` (how to add one, what the estimate is, what Yahoo gets), CHANGELOG.md, then review, `npm run check`
and a try in a browser.
