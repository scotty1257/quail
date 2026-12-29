# Money Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a personal finance dashboard in the Mac app, fed by bank statements, that chat can answer questions about.

**Architecture:** `src/money/` holds a private SQLite file and pure functions that turn rows into figures. The engine
serves them as `money.*` requests to the desktop app only, and a read-only chat tool uses the same functions. The page is
geometry and wording in `web/src/money.ts` with thin views on the existing chart code.

**Tech stack:** TypeScript, `node:sqlite`, zod, React with Astryx, SVG, vitest.

**Spec:** docs/superpowers/specs/2026-12-29-money-page-design.md

## Global constraints

- CLAUDE.md's definition of done. The lead writes CHANGELOG.md, README.md, PLAN.md and docs/guide/.
- No new dependency. Amounts are integer cents; dates are `YYYY-MM-DD` text, never a `Date` across a time zone.
- `money.*` is refused to any client that is not the operator. Anything that can't be judged local counts as hosted.
- System prompt and tool schemas are byte-identical within a conversation.
- One axis per chart. Text is in the text colours. Status colours come with an icon and words.
- Chart colours, in this order, checked against quail's surfaces on 2026-12-29: light `#257de0 #f47230 #00b894 #f2a600
  #ee7fac #008a17 #6a4ce2 #ec4647`, dark `#338ced #e76624 #00a888 #d28e05 #e24d8b #0aac23 #9887ef #eb6263`. Four light
  ones are under 3:1, so those marks need a label or the table view.
- Tests use made-up statements and stub `fetch`. No real bank data in fixtures.

## Review focus

1. The same statement twice, or two that overlap: nothing doubles, and two equal purchases on one day both stay (Task 2).
2. A CSV with decimal commas, bracketed negatives, separate debit and credit columns, a preamble above the header,
   Windows-1252 text, or ambiguous dates: read correctly or asked about, never silently wrong (Task 2).
3. A conversation that read money, then `/model` to a hosted one, a failed turn that escalates, a compaction or a
   resume: nothing is sent (Task 6).
4. A first month, an empty month, no income, or a refund larger than the spending: no NaN, no Infinity, no upside-down
   bar (Tasks 3 and 8).
5. Yahoo is down or a symbol is gone: the last price with its date, and the rest of the page stands (Task 4).

## Files

| File | Holds |
|---|---|
| `src/money/db.ts` | Opening money.db, its tables, backups |
| `src/money/types.ts` | Shared types, no imports, so the page can use them |
| `src/money/records.ts` | Reads and writes: accounts, transactions, rules, budgets, holdings, layout |
| `src/money/statement.ts`, `csv.ts`, `ofx.ts` | Text to rows, pure |
| `src/money/import.ts` | Preview, apply, undo |
| `src/money/figures.ts`, `recurring.ts` | Totals, history, pace, bills, pure |
| `src/money/categorise.ts`, `prices.ts` | Rules and the local model; Yahoo prices |
| `src/engine/money.ts` | The `money.*` methods |
| `src/tools/money.ts` | The chat tool |
| `web/src/money.ts`, `web/src/views/Money*.tsx` | The page |

---

### Task 1: The database and its records

**Files:** create `src/money/{types,db,records}.ts`; modify `src/paths.ts`, `src/tools/sensitive.ts`. Test:
`test/money-records.test.ts`, and the existing test of secret locations.

**Produces:**

```ts
// src/paths.ts: QUAIL_MONEY_DB, else money.db in dataDir()
export const moneyDbPath: () => string;
// src/money/types.ts
export type AccountKind = 'checking' | 'savings' | 'card' | 'cash' | 'loan' | 'property' | 'investment';
export interface Account { id: number; name: string; kind: AccountKind; balance?: { cents: number; on: string } }
export interface Transaction {
  id: number; accountId: number; on: string; cents: number;   // negative: money out
  description: string; merchant: string; category?: string; suggested: boolean; note?: string; transferId?: number;
}
export interface Rule { id: number; merchant: string; category: string }
export interface Budget { category: string; cents: number }
export interface Holding { id: number; accountId: number; symbol: string; units: string; costCents: number }
export interface Portfolio {
  cents: number; costCents: number; asOf: number;
  holdings: (Holding & { name: string; price?: number; cents?: number; stale?: true })[];
}
export type WidgetId = 'networth' | 'in' | 'out' | 'left' | 'rate' | 'cashflow' | 'pace' | 'categories' | 'budgets'
  | 'upcoming' | 'calendar' | 'merchants' | 'unusual' | 'accounts' | 'investments';
export interface WidgetPlace { id: WidgetId; columns: 1 | 2 | 4 }
export const CATEGORIES: readonly string[]; // Groceries, Eating out, Housing, Utilities, Transport, Health, Shopping,
// Entertainment, Travel, Subscriptions, Insurance, Fees, Gifts, Education, Income, Other
export const DEFAULT_LAYOUT: readonly WidgetPlace[]; // the spec's table, in its order
// src/money/db.ts
export function getMoneyDb(): DatabaseSync;
export function closeMoneyDb(): void;
export function backUpMoney(): void;   // VACUUM INTO money-backups/, newest 5 kept
export function hasMoney(): boolean;   // an account exists; never creates the file
```

`records.ts` exports `listAccounts`, `saveAccount`, `removeAccount`, `setBalance(accountId, cents, on)`,
`listTransactions(filter: { q?, accountId?, category?, from?, to?, limit, before? })`, `editTransactions(ids, change)`,
`unpairTransfer(id)`, `listRules`, `saveRule`, `removeRule`, `listBudgets`, `setBudget(category, cents | null)`,
`listHoldings`, `saveHolding`, `removeHolding`, `getLayout`, `setLayout`, `getCurrency`, `setCurrency`.

- [ ] Failing tests: each record round-trips; `hasMoney()` is false and creates no file on a fresh folder; the file is
      0600; a sixth backup removes the oldest; `saveRule` recategorises that merchant's suggested and uncategorised rows
      and leaves a category you chose; `setCurrency` is refused once an account exists; `getLayout` drops an unknown
      widget id and falls back to `DEFAULT_LAYOUT` on unreadable JSON.
- [ ] Failing test: `secretPathReason` gives a reason for `money.db`, its `-wal` file and `money-backups/`, and a shell
      line naming `money.db` asks.
- [ ] Build it. Run `npx vitest run test/money-records.test.ts`: PASS. Then `npm run check`.
- [ ] Commit: `feat(money): keep accounts, transactions and budgets in a private file`.

### Task 2: Reading statements

**Files:** create `src/money/{statement,csv,ofx,import}.ts`, `test/fixtures/money/*`. Test: `test/money-csv.test.ts`,
`test/money-ofx.test.ts`, `test/money-import.test.ts`.

**Produces:**

```ts
export interface StatementRow { on: string; cents: number; description: string; bankId?: string }
export interface CsvMapping {
  date: number; description: number[]; dateOrder: 'ymd' | 'dmy' | 'mdy'; decimal: '.' | ',';
  amount: { column: number; flip: boolean } | { debit: number; credit: number };
}
export interface SkippedLine { line: number; why: string }
export type Read =
  | { kind: 'rows'; rows: StatementRow[]; skipped: SkippedLine[]; mapping?: CsvMapping;
      currency?: string; balance?: { cents: number; on: string } }
  | { kind: 'ask'; about: 'dateOrder' | 'columns'; header: string[]; sample: string[][]; guess: Partial<CsvMapping> };
export function readStatement(text: string, mapping?: CsvMapping): Read;
export function parseCents(text: string, decimal: '.' | ','): number | undefined;
export function merchantOf(description: string): string; // "SQ *LIDL 0423 LEEDS 12/11" → "Lidl Leeds"
export interface Preview { fresh: number; known: number; skipped: SkippedLine[]; sample: StatementRow[]; read: Read }
export function previewImport(accountId: number, text: string, mapping?: CsvMapping): Preview;
export function applyImport(accountId: number, text: string, mapping?: CsvMapping): { importId: number; added: number };
export function undoImport(importId: number): { removed: number };
```

- [ ] Failing CSV tests, one fixture each: comma, semicolon and tab files; quotes holding commas and newlines; three
      lines above the header; debit and credit columns; `(12.50)`, `-12.50`, `12.50-`, `1.234,56`, `£1,234.56`;
      `parseCents('1,234', '.')` is 123400; a card file whose purchases are positive sets `flip`. `03/04/2026` alone
      gives `ask` with `dateOrder`; one `25/04/2026` in the file settles it as `dmy`. A line that can't be read is in
      `skipped` with its number, never dropped quietly.
- [ ] Failing OFX tests: the SGML 1.x form without closing tags, the XML 2.x form, `FITID`, `DTPOSTED` with a time zone
      keeps its written date, `LEDGERBAL` becomes the balance, `CURDEF` the currency.
- [ ] Failing import tests: the same file twice adds nothing; two overlapping months add only the new rows; two equal
      coffees on a day both stay, also on re-import; undo removes exactly that import; another currency is refused; a
      mapping is reused for the same header; equal and opposite rows 4 days apart in two accounts pair as a transfer, 5
      days apart don't, and one row pairs once. A failure half way through leaves nothing (one transaction).
- [ ] Build it: the key is `bankId`, else a hash of date, cents, description and which occurrence of that triple it is
      in the file. `applyImport` calls `backUpMoney()` first.
- [ ] Run the three test files: PASS. `npm run check`. Commit: `feat(money): read CSV, OFX and QFX statements`.

### Task 3: The figures

**Files:** create `src/money/{figures,recurring}.ts`. Test: `test/money-figures.test.ts`, `test/money-recurring.test.ts`.

**Produces** (all pure, over arrays, with `today: string` passed in):

```ts
export interface Compared { now: number; before?: number }            // cents; before: last month to the same day
export interface Overview {
  month: string; currency: string;
  netWorth: { on: string; cents: number }[];                          // starts at the first day every account is known
  in: Compared; out: Compared; left: Compared; rate?: { now: number; before?: number }; // rate absent without income
  months: { month: string; in: number; out: number }[];               // 12, oldest first
  pace: { now: number[]; before: number[] };                          // running totals by day
  categories: { category: string; cents: number }[];                  // largest first, net of refunds
  budgets: { category: string; limit: number; spent: number }[];
  upcoming: Bill[]; days: { on: string; cents: number }[];
  merchants: { merchant: string; cents: number }[];                   // 10
  unusual: { category: string; cents: number; usual: number }[];
  accounts: Account[]; uncategorised: number; investments?: Portfolio;
}
export interface Bill { merchant: string; cents: number; on: string; every: 'week' | '2 weeks' | 'month' | 'quarter' | 'year'; roseFrom?: number }
export interface MoneyData {
  currency: string; accounts: Account[]; balances: { accountId: number; cents: number; on: string }[];
  transactions: Transaction[]; budgets: Budget[]; investments?: Portfolio;
}
export function overviewOf(data: MoneyData, month: string, today: string): Overview;
export function balanceOn(accountId: number, data: MoneyData, on: string): number | undefined;
export function findBills(transactions: Transaction[], today: string): Bill[];
```

- [ ] Failing tests: transfers are in neither total; a refund lowers its category; a category refunded past zero shows
      0 in `categories` and still counts in `out`; `balanceOn` works both ways from a known balance and is undefined
      before the first transaction and balance; loans and cards lower net worth; no income gives no `rate`; an empty
      month is zeros; the 31st compares with a 30-day month's last day; days still to come are absent from `pace.now`.
- [ ] Failing bill tests: three charges 28 to 33 days apart are monthly; two are not a bill; a 4% rise sets `roseFrom`
      and a 2% one doesn't; a bill not charged for two periods is gone; Lidl at uneven spacing is no bill.
- [ ] Build, run both files: PASS. `npm run check`. Commit: `feat(money): work out net worth, budgets and bills`.

### Task 4: Categories and prices

**Files:** create `src/money/{categorise,prices}.ts`. Test: `test/money-categorise.test.ts`, `test/money-prices.test.ts`.

**Consumes:** `completeFast` (src/util/llm.ts), `runsHere` (src/llm/providers.ts), `fetchChart` and `resolveSymbol`
(src/tools/finance/).

**Produces:**

```ts
export function suggestCategories(c: Config, signal: AbortSignal): Promise<{ suggested: number } | { refused: string }>;
export function portfolio(signal: AbortSignal): Promise<Portfolio | undefined>;
```

- [ ] Failing tests: a fast model that isn't here is refused before any request, with "Categories are suggested only by
      a model on this Mac. Set models.fast to a local one."; the request holds merchant names and in or out, and no
      amount, date or account; an answer outside `CATEGORIES` is ignored; a category you chose is never replaced.
- [ ] Failing price tests: one request per symbol and none again for 15 minutes; a failed one uses the last stored price
      with `stale`; a holding without any price is left out of the total and marked; another currency is refused when
      the holding is saved; each day's value is stored once, for the net worth line; only symbols are in the URLs.
- [ ] Build (25 merchants a request, `format` with an enum), run: PASS. `npm run check`. Commit:
      `feat(money): suggest categories on this Mac and value holdings`.

### Task 5: The engine's methods

**Files:** create `src/engine/money.ts`; modify `src/engine/data.ts`,
`src/engine/protocol/{intents,frames,results,version}.ts`, `web/src/late.ts`, `web/src/connection.ts`,
`macos/QuailProtocol/Sources/QuailProtocol/Methods.swift`, `docs/web/browser-contract.md`,
`test/fixtures/desktop/v1/frames/valid/`. Test: `test/desktop-money.test.ts`, `test/desktop-protocol.test.ts`.

**Produces** (protocol minor 33):

| Method | Params | Result |
|---|---|---|
| `money.overview` | `month?` | `{ overview: Overview \| null; layout: WidgetPlace[] }`, null without accounts |
| `money.transactions` | the filter of `listTransactions` | `{ rows; total; next? }`, 100 a page |
| `money.edit` | `ids, category?, note?, always?` | `{ changed }`; `always` also saves the rule |
| `money.unpair` | `id` | `{ done }` |
| `money.account.save`, `.remove`, `money.balance` | the record | `{ account }`, `{ removed }` |
| `money.budget`, `money.holding.save`, `.remove` | the record | the record |
| `money.rules`, `money.rule.remove` | none, `id` | `{ rules }` |
| `money.upload` | `upload, part, parts, text` | `{ received }` |
| `money.preview`, `money.import` | `upload, accountId, mapping?` | `Preview`, `{ importId, added }` |
| `money.undo` | `importId` | `{ removed }` |
| `money.suggest` | none | `{ suggested }` or `{ refused }` |
| `money.layout` | `layout` | `{ layout }` |

- [ ] Failing test first: for every method starting `money.`, a client without `operator: true` gets `untrusted` with
      "Money can only be seen and changed in the Quail app on your Mac.", by prefix as `isAboutSchedules` does it.
- [ ] Failing tests: an upload in three parts previews; parts are at most 256 KiB of text and an upload at most 16 MiB,
      with a sentence saying so; uploads are kept in memory for 10 minutes and gone after the import; a lost reply to
      `money.import` asked for again adds nothing (it is in `ONCE_METHODS`); error text holds no row of the statement.
- [ ] Build it, bump the minor, add fixtures and the Swift shapes. Run `npx vitest run test/desktop-money.test.ts
      test/desktop-protocol.test.ts` and `swift test --package-path macos/QuailProtocol`: PASS. `npm run check`.
- [ ] Commit: `feat(engine): serve the Money page to the app alone`.

### Task 6: Asking in chat, and keeping it here

**Files:** create `src/tools/money.ts`; modify `src/modes/index.ts`, `src/agent/session.ts`, `src/store/db.ts`,
`src/memory/capture.ts`, `src/tools/expert.ts`. Test: `test/money-tool.test.ts`, `test/money-stays-here.test.ts`.

**Produces:**

```ts
export const moneyTool: ToolDef; // name 'money', risk 'safe', readsOnly, readTaint: () => 'read your money records'
// args, flat: report: 'spending' | 'income' | 'net_worth' | 'budgets' | 'bills' | 'transactions' | 'investments',
//             from?, to? (YYYY-MM-DD), category?, search?
// Session: true once a money call is in the conversation; saved with it, and never unset by compaction or /undo
readonly holdsMoney: boolean;
```

- [ ] Failing tool tests through a session on `test/fake-ollama.ts`: "food in November" gives the total, the count and
      the category split as text with the currency; an unknown category lists the real ones; at most 40 transactions
      are listed and the rest counted; no account gives no tool; the tool list doesn't change when an account is added
      mid-conversation; ask and code mode and subagents never have it.
- [ ] Failing privacy tests, with a fake hosted server that must receive **no request**: after a money call, `/model` to
      a hosted model and a message; three failures that would escalate to a hosted heavy model; `ask_expert`; a
      compaction and then a hosted model; the same after saving and resuming; a hosted `models.fast` for titles and
      memory. The owner reads "This conversation has your money records in it, so it stays on this Mac. Pick a local
      model, or start a new conversation." `askNetworkAfterSecrets = false` doesn't lift it.
- [ ] Failing memory tests: no episode is stored and no fact is captured automatically from such a conversation; the
      memory tool still saves when asked.
- [ ] Build it: one check where the session makes a request, using `runsHere`, so a new caller is covered too. Run both
      files: PASS. Run `quail bench verify` on the local model: the prefix is stable. `npm run check`.
- [ ] Commit: `feat(money): answer questions about your money, on this Mac only`.

### Task 7: The mockup (approved 2026-12-29)

**Files:** create `docs/superpowers/specs/2026-12-29-money-mockups/index.html`.

- [ ] One self-contained page with made-up figures: the Overview at 1280 and 390 wide in both themes, with every widget;
      an over-budget meter; edit mode; the empty page; the import preview. quail's own colours and type.
- [ ] Show it to the author and wait. Write what they change into the spec.
- [ ] Commit: `docs: the Money page's mockup`.

### Task 8: The page and its charts

**Files:** create `web/src/money.ts`, `web/src/views/{Money,MoneyWidgets,MoneyCharts}.tsx`; modify `web/src/router.ts`,
`sidebar.ts`, `icons.ts`, `actions.ts`, `main.tsx`, `astryx.css`, `app.css`. Test: `test/web-money.test.ts`,
`test/web-money-mounted.test.ts`, and the router, sidebar, actions and stylesheet tests.

**Consumes:** `Overview` and `money.overview`; `LineChart`, `DateAxis` and web/src/chart.ts.

**Produces:**

```ts
// web/src/money.ts, pure
export function money(cents: number, currency: string, o?: { short?: boolean; sign?: boolean }): string;
export function barsAround(values: number[], w: number, h: number): { x: number; y: number; w: number; h: number }[];
export function meter(spent: number, limit: number): { share: number; over: boolean; words: string };
export function calendarCells(days: { on: string; cents: number }[], month: string): { on: string; row: number; column: number; step: 0 | 1 | 2 | 3 | 4 | 5 }[];
export function smoothPath(points: { x: number; y: number }[]): string; // monotone cubic (Fritsch and Carlson)
export function netWorthPoints(all: { on: string; cents: number }[], range: '3M' | '6M' | '1Y' | 'All'): { on: string; cents: number }[];
export function tableOf(id: WidgetId, o: Overview): { head: string[]; rows: string[][] };
export function movedWidget(layout: WidgetPlace[], id: WidgetId, by: -1 | 1): WidgetPlace[];
// route: { page: 'money'; tab?: 'transactions' | 'budgets' | 'investments'; category?: string; month?: string }
```

- [ ] Failing pure tests: `money(-123456, 'GBP')` is `-£1,234.56`; `barsAround` with all zeros, one value, and only
      negatives has no NaN and every bar starts on the zero line; `meter(0, 0)` and spending over the limit; a month
      that starts on a Sunday; `tableOf` for every widget id.
- [ ] Failing line tests: `smoothPath` never leaves the range of two neighbouring points, a flat run stays flat, and one
      or no point gives no NaN; `netWorthPoints` keeps the first and the newest day, and else the last day of each month
      (1Y, All), every 14th day (6M) or 7th (3M), counted back from the newest.
- [ ] Failing mounted tests: no Money entry, route or action in a browser; the empty page's two actions; every widget
      drawn from a full `Overview` and from a first month's; a month change asks again; "Show as table"; a category bar
      opens Transactions filtered; edit mode moves, resizes, removes and adds back by keyboard, says so to a screen
      reader and saves; an engine error leaves a sentence and Try again.
- [ ] Build it. Colours as `--quail-chart-1` to `-8`: In is 1 and Out is 2, ranked bars and the heatmap are one hue
      (blue), over budget is the error colour with an icon and "£12.40 over". Lines are `--quail-chart-line`
      (`#3b78b8` light, `#7fb2e5` dark) at 2.5px over a fading fill, on the rules `--quail-chart-rule` (`#dfe8e8`,
      `#243434`), as in the mockup. Add `--quail-page-money` and measure it as
      the other page colours are.
- [ ] Look at it in the app at 1280 and 390 wide, both themes, on made-up data. `npm run check`. Commit:
      `feat(web): a Money page with widgets, charts and figures`.

### Task 9: Transactions, budgets, investments and importing

**Files:** create `web/src/moneyimport.ts`, `web/src/views/{MoneyTransactions,MoneyBudgets,MoneyInvestments,MoneyImport}.tsx`;
modify `web/src/views/Money.tsx`, `web/src/app.css`. Test: `test/web-moneyimport.test.ts`,
`test/web-money-tabs-mounted.test.ts`.

**Produces:** `decodeStatement(bytes: Uint8Array): string` (UTF-8, else Windows-1252), `uploadParts(text: string):
string[]`, `transactionsCsv(rows: Transaction[]): string`.

- [ ] Failing tests: a Windows-1252 `é` survives; parts never split a surrogate pair; exported text beginning `=`, `+`,
      `-` or `@` in a description is kept from running as a formula in a spreadsheet.
- [ ] Failing mounted tests: dropping a file shows the preview and adds nothing until Import; "Which comes first, the day
      or the month?" with a real date from the file; choosing columns; the result line with Undo; several files at once,
      one after another; edit many categories; "Always use this for Lidl"; Suggested accepted or changed; a budget set
      and cleared; a holding with an unknown symbol keeps what was typed.
- [ ] Build it, look at it in the app as in Task 8. `npm run check`. Commit:
      `feat(web): import statements, set budgets and keep holdings on the Money page`.

### Task 10: Docs and a trial

**Files:** create `docs/guide/money.md`; modify README.md, CHANGELOG.md, PLAN.md, docs/architecture.md,
docs/desktop/app.md, `docs/parity/` (`npm run parity`).

- [ ] Write the guide: getting a statement in, what counts as spending, what stays on the Mac, where the file and its
      backups are, how to delete it all.
- [ ] A trial in an isolated data folder on made-up statements, with the local model: import, categorise, ask three
      questions in chat and check each answer against the page.
- [ ] `npm run check`. Commit: `docs(money): the Money page`.

**Order:** 1, then 2 and 3 together, then 4, 5, 6 with 7 beside them, then 8, 9, 10.
