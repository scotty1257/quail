# The Money page: design

Approved in conversation on 2026-12-29: "yes I want to have widgets, charts, stats, etc." Lines marked **(my call)**
were settled while writing and are the author's to change.

## What it is for

A full personal finance dashboard inside quail: open one page and see what you have, what came in, what went out,
what is coming up and how your investments stand, as widgets, charts and figures. Ask about it in chat. For one person,
with nothing leaving the Mac.

## Goals

- A dashboard of widgets you can add, remove, resize and reorder.
- Statements in from CSV, OFX and QFX files, without duplicates; other balances typed by hand.
- Categories, budgets, repeating bills, net worth over time, investments.
- "What did I spend on food in November?" answered in chat, with quail doing the sums.

## Not in this version

Live bank connections, more than one currency, tax reports, the iPhone app.

## What would make it a failure

- A wrong total. A figure quail can't work out is shown as missing, never guessed.
- Your finances reaching a server, a hosted model or the synced memory.
- A bank login being asked for, a trade being made, or investment advice being given.

## Approaches

| | Trade-off |
|---|---|
| **A page in the app, on its own database (picked)** | Widgets with hover and drill-down, sums in code; the most to build |
| Chat only: a finance tool and cards | Small, but nothing to open and look at |
| An MCP server for an existing finance app | Least code, but another app to run, and its look, not quail's |

## The page

"Money" joins the sidebar after Projects, with its own colour. Four tabs: Overview, Transactions, Budgets, Investments.
Accounts are managed from the Accounts widget. With no accounts, the page is one invitation: drop a statement here, or
add an account.

**Overview.** One row of controls (the month, and Edit widgets), then a grid: 4 columns wide, 2 on a narrow window, 1 at
phone width. Widgets, in their first order:

| Widget | Shows | Form | Columns |
|---|---|---|---|
| Net worth | Total now, change over the range, its history (3M, 6M, 1Y, All) | Large figure over a line | 4 |
| Money in / Money out / Left over / Savings rate | This month, change from last month by the same day, 12 months | Four stat tiles with sparklines | 1 each |
| Cash flow | In and out for 12 months | Bars above and below one zero line | 2 |
| Spending pace | This month's running total against last month's | Two lines, last month's grey | 2 |
| Where it went | Spending by category; a click opens those transactions | Ranked bars, one hue | 2 |
| Budgets | Spent of each limit, and what is left | Meters | 2 |
| Coming up | Bills expected in the next 30 days, price rises marked | List | 2 |
| Day by day | Spending on each day of the month | Calendar heatmap, one hue | 2 |
| Top merchants | The ten you paid most | Ranked bars | 2 |
| Out of the ordinary | Categories furthest from their 3-month average | Bars left and right of zero | 2 |
| Accounts | Each balance, and when it was last known | List | 2 |
| Investments | Value, gain, how it is spread | Figures over one segmented bar | 2 |

Every chart has a hover readout, works from the keyboard and has a "Show as table" switch. Edit widgets gives each one
Move earlier, Move later, a 1, 2 or 4 column width and Remove, beside dragging, and lists the removed ones to add back.
The layout is saved.

Line charts are easy on the eye (asked for on 2026-12-29, after the first mockup): a softer blue, a smooth curve that
never goes above or below its points, a fill that fades out, three faint rules. Net worth is drawn from one point a
month over a year or more, every two weeks over 6 months and weekly over 3, so paydays read as a trend and not as
stairs. Points stand by their dates, and the readout and the table give each point's exact figure.

**Transactions.** Search, account, category and month filters; edit one or many categories; a note; "Always use this
category for Lidl", which makes a rule; Export as CSV.

**Budgets.** A monthly limit for each category, beside its last three months' average. No rollover **(my call)**.

**Investments.** Holdings (symbol, amount, what you paid), valued with the prices quail already fetches. Gain,
allocation, and history from the day a holding is added: quail doesn't make up the past.

## The rules that matter

- **Amounts** are whole cents, never floating point. Share amounts keep up to 8 decimals.
- **The currency** is chosen with the first account. A statement or holding in another is refused, with the reason.
- **Moves between your own accounts** (a card payment, savings) are neither in nor out. quail pairs equal and opposite
  amounts in two accounts within 4 days, and you can undo a pair.
- **A refund** lowers its category's spending; it is not income.
- **Importing** always shows a preview first: which account, how each column was read, how many are new and how many are
  already there. Dates that could be day-first or month-first are asked about, never guessed. The columns are remembered
  by the file's header. An import can be undone whole.
- **Duplicates** are found by the bank's own id in OFX, and otherwise by date, amount, description and how many times that
  same line has occurred, so two equal coffees on one day both stay.
- **Balances** come from the statement or are typed. Between two known balances quail works from the transactions. Before
  the first known one there is no figure.
- **Categories:** your rules first, then the local model for what is left, marked "Suggested" until you accept or change
  it. The model sees merchant names and whether money came in or went out, never amounts.
- **Bills:** a merchant paid three times or more at an even spacing (weekly, every 2 weeks, monthly, quarterly, yearly).
  A price rise is the latest charge being more than 3% over the usual one.

## Privacy

- Everything is in `money.db` in quail's data folder, readable only by you, apart from `quail.db`. It never syncs. It
  counts as a secret file, so quail's file and shell tools ask before reading it.
- Before each import quail keeps a copy, and holds the latest 5 **(my call)**: this is the only copy of what you typed.
- **The page is in the Mac app only (changed from what we discussed).** I had proposed quail web too when it runs on this
  Mac. quail's rule for scheduled questions is that a browser gets nothing, even from a quail web on your own Mac,
  because a stolen sign-in would be enough to read it. Money deserves at least that.
- **Chat:** a read-only `money` tool, in chat mode, once there is an account. It works out the figures and the model
  only repeats them. A conversation that has used it stays on this Mac: quail refuses to send it to a hosted model, also
  after `/model`, a handover to the heavy model or a compaction, and leaves it out of automatic memory and the
  conversation summaries that sync. A web search or other network call after it asks first, as after reading a secret.
  "Remember that…" still works, since you asked.
- The chat's transcript, with the figures in it, is saved on this Mac like any other.
- A file written from such a chat follows the mode's usual rules, so in auto mode it is written unasked, and a later chat
  in that folder can read it, also on a hosted model **(my call)**. The guide says so.
- Looking up prices sends ticker symbols to Yahoo Finance, never amounts.

## Constraints

- No new dependency: charts are quail's own SVG, storage is `node:sqlite`.
- System prompt and tool schemas stay byte-identical within a conversation: whether `money` is offered is settled as it
  starts.
- PLAN.md holds features back between 0.5.0 and 1.0. 0.5.0 isn't cut yet; this lands before it, or as an exception.

## Left to the builder

SQL, chart internals, exact copy, how suggestions are batched.
