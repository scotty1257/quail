# Money

The Money page in the Quail app shows your accounts, spending, budgets, bills and investments. You bring in statements
from your bank as files; quail never signs in to a bank. Your records stay on this Mac, in a file of their own. Only the
symbols you hold or follow and the names you search for go to Yahoo Finance, for prices. The page is in the app only: a browser on
`quail web` doesn't get it.

## Getting started

1. Open **Money** in the sidebar and press **Add an account by hand**, or drop a statement on the page. Your first
   account sets the currency for all of them, and it can't be changed later.
2. Download a statement from your bank as CSV, OFX or QFX. OFX and QFX are read with the fewest questions.
3. Press **Import a statement**, or drop the file anywhere on the page. Several files go in one after another.
4. Check the preview, then press **Import**. Nothing is added before that.

Net worth needs a balance for every account. OFX files usually bring one. After a CSV file, type it: press **Balance**
beside the account. For a card or a loan, type what you owe.

## Importing

The preview says how many transactions are new, how many the account has already, how each column was read and which
lines were left out. quail asks when it can't tell:

- **Which comes first, the day or the month?** when every date in the file could be either.
- Which column holds what, when the header doesn't say.
- **How are purchases written?** when a card's file could mean either. Many cards write them as positive amounts.

It remembers your answers for files with the same header in that account. A file without a header is asked about each
time. Undoing the import forgets the answers, and so does changing the account between one you own and one you owe on.

Statements that overlap are fine: what is already there isn't added again. Two equal purchases on one day both count,
unless you import the same account once as CSV and once as OFX, when they can count as one. Keep to one format for an
account. A column with a running balance isn't read.

"The lines in this file have different lengths" means that a comma inside a text may have moved an amount. Check the
amounts before you import.

**Undo** is beside the result, and later under **Imports** in the Transactions tab, for the latest 20 that can still
change something. It takes out what only that import added, with the categories and notes you gave those transactions,
and puts back the balance it replaced.

**An account of the wrong kind**, such as a card made as Checking: change the kind under **Edit**, undo its import under
**Imports**, then import the file again. Changing the kind alone leaves the old transactions the wrong way round, and
takes out balances you typed.

## The tabs

- **Overview** has 15 widgets. **Edit widgets** moves, resizes, removes and adds them. Every widget but the two lists
  has **Show as table**, and charts work with the arrow keys. A month before your first transaction says that nothing is
  known, and shows no zero.
- **Transactions** can be searched and filtered, and changed one or many at a time. **Always use this category** makes a
  rule for a merchant: for new transactions, and for old ones with no category or only a suggested one. **Export as
  CSV** saves everything the filters find.
- **Budgets** sets a monthly limit for a category, beside what you usually spend: the average of the last three whole
  months. Transactions without a category count in no budget.
- **Investments** values what you hold. Add an account of the kind Investments first, like your broker. Then add what is
  in it: the share or fund, by its ticker symbol or its name, how many you own, and the total you paid for all of them.
  Under the total, quail shows what that makes for one. Check what quail found. Its history starts on the day you add
  a holding. Net worth counts it from that day, and the rise is
  part of the change shown: quail can't tell shares you had already from shares you just paid for. A note under the line
  names an account that joined.
- **A fund without a ticker**, such as one in a workplace plan, is added there too: choose **Fund without a ticker**.
  Give its name, its last balance and the day that is from, and the public fund it follows. Spartan 500 follows FXAIX,
  for example. Then type the total you paid and both yearly fees (expense ratios). Its value is an estimate: the
  balance, moved by what the public fund did since, dividends included, less the difference between the fees. The row
  says so, and what the other fee costs you in a year. An index such as the S&P 500 itself can't be followed, since it
  leaves out dividends. With a new statement, or after you pay in, press **Edit** and type the new balance and total
  paid. The day moves to yesterday; choose another if the balance is older. Days already on the chart stay as they were.

**Suggest categories** asks a model on this Mac, never a hosted one. It sees merchants' names and whether money came in
or went out, never amounts. A suggestion counts in the figures and budgets from the start, and is marked until you
accept or change it.

**Transfers.** Equal and opposite amounts in two of your accounts within four days count as a move between them, neither
in nor out. **Not a transfer** undoes a wrong match. You can take that back right after, not later.

**Refunds and card payments.** Money in on an account you own counts as income until it has another category. On a card
or a loan it counts as nothing until it has one, so a card payment from an account quail doesn't know is not income.
Give a refund its shop's category, and it lowers what you spent there.

**Coming up** lists bills quail expects from what repeats: a merchant paid three times or more at even intervals.
"Usually" is the middle one of the three charges before the latest.

## Asking in a chat

In chat mode, once you have an account: "How much did I spend on food in November?", "What bills are coming up?". quail
works out the figures and the model repeats them. A new chat is needed after you add your first account.

A chat that has read your money records stays on this Mac:

- quail refuses to send it to a hosted model, after `/model` too. A model server at a local address counts as this Mac
  unless it says that it runs the model elsewhere, as Ollama does for its cloud models. quail can't tell when a proxy of
  your own passes requests on.
- Nothing from it goes into automatic memory or into the summaries that sync.
- Saving a todo, note, reminder, event or memory from it, writing a mail, or drawing a picture on this Mac asks first,
  in auto mode too, and shows the whole text: other chats, also on hosted models, can read what you save.
- A web search or another network call asks first, unless you set `askNetworkAfterSecrets = false` under
  `[permissions]`.
- Hosted picture models and `ask_expert` are refused.

What these rules don't cover:

- **Files.** A file written from such a chat follows the usual rules, so in auto mode it is written without asking. A
  later chat in that folder can read it, also on a hosted model.
- **Hooks** you set up get the tools' output, as they always do.
- **A browser** that has the same chat open in `quail web` shows its answers.

## Where it is kept

`~/.local/share/quail/money.db`, readable only by you, and never synced. `QUAIL_MONEY_DB` names another file. The model
has to ask before it reads the file, and sandboxed commands can't.

quail keeps a copy in `~/.local/share/quail/money-backups/`, or beside the file `QUAIL_MONEY_DB` names, before each
import and before an Undo, before an account is removed, and before a change of kind that takes out balances. It keeps
the latest five, and the last one of each of the latest seven days that have one. So what you remove stays in the copies
for a while. The time in a copy's name is in UTC. To go back to one, quit Quail and every `quail` in a terminal, move
`money.db`, `money.db-wal` and `money.db-shm` (those that are there) to another folder, then copy the backup to
`money.db`. What you did after that copy is not in it.

Prices come from Yahoo Finance: it gets the symbols you hold or follow and the names you search for,
never amounts, the day of a balance or what your plan calls a fund.
