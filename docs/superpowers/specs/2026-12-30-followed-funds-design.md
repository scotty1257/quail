# Funds without a ticker: design

Approved in conversation on 2026-12-30 ("Yes, build it"), with the yearly cost of the fee. Lines marked **(my call)**
were settled while writing and are the author's to change.

## What it is for

A workplace plan holds funds that have no public ticker, like Fidelity's Spartan 500. Each mirrors a public fund
(FXAIX) at another fee. Investments and net worth should stay right between statements without a new balance each time,
and the page should say what the other fee costs.

## What it does

- "Add an investment" has a second choice, "A fund without a ticker": its name, the fund it follows, a balance and its
  day, the total paid, its fee and the followed fund's fee, both in % a year.
- Value: the balance, moved by the followed fund's return **with dividends** since that day, less the difference
  between the two fees for the days passed. The followed fund's own fee is in its price already.
- The row says that it is an estimate, what it follows, the balance's day, and what the fee costs a year more (or less).
- A new statement: edit the balance and its day; the value goes on from there. Paying in is the same edit, with the
  total paid. Contributions are not added by themselves.
- Yahoo gets the followed symbol. It gets no name of the fund, no amount and no balance day, so the return is read from
  a standard range (1mo, 1y, …) and cut here.

## Rules **(my call)**

- A balance is that of the end of its day. The form offers yesterday, since a balance seen by day is from the last close.
- The base is the last close on or before the balance's day, in the market's zone. No such close: a refusal.
- Only a share, an ETF or a fund can be followed. An index leaves out dividends, so it is refused with that reason.
- Fees are 0 to 10 with at most 4 decimals. A fund cheaper than what it follows gains the difference.
- History is not rewritten when a balance is corrected: each stored day keeps what was shown on it.

## What would make it a failure

A figure that looks exact when it is an estimate, a bond fund that loses its dividends, or a fee taken off twice.

## Approaches

| | Trade-off |
|---|---|
| **A balance that follows a fund's return (picked)** | Every statement has a balance; an estimate until the next one |
| Units × a unit price typed by hand | Exact on the day, but wrong again the next day |
| The followed ticker with a ratio of prices | Little to build, but dividends would be lost at each payment |
