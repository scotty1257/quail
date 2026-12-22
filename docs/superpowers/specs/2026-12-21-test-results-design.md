# Test results in the transcript

The author approved the approach and the design in conversation on 2026-12-21 ("Write the spec"). Details marked
"lead's call" were settled while writing this.

## Intent

When quail runs a project's tests, the author should see at a glance whether they passed and, if not, what failed.
Today the row says `exit 0 · 30 lines`, and that is often wrong: the local model pipes nearly every test command
through `tail`, `grep` or `head`, so the exit code is the pipe's.

Measured on the author's saved conversations (2026-12-21), counting commands that ran npm test, npm run check, jest or
vitest:

- 195 runs whose own totals said tests failed came back as `exit 0`, and quail drew them as clean calls.
- 7 of the 195 kept the name of every failing test; 157 kept some and 31 kept none.
- 201 of the test runs were in one turn, and only 9 turns ran such tests. The value is in telling the truth about a
  run, not in how often one happens.

## Goals

- A run whose totals report a failure is drawn as failed, whatever its exit code.
- The latest failing run of a turn shows its failures: the test's name, its error and where it failed.
- When quail has details for only some of the failures, the card says how many are missing.
- The terminal, quail web and the desktop app say the same thing.

## Non-goals

- Compiler and lint errors. They may reuse the failure rows later.
- Runners quail does not already recognise (go test, Swift, ctest, mix).
- Background jobs, `!` shell runs, runs inside a subagent, and the retired SwiftUI app.
- Recovering output a pipe threw away, or a button that runs the tests again.
- Telling the model that a piped run failed. It could help, but it changes the model's behaviour and must be measured
  on its own.

## Anti-goals

- A guess drawn as a fact. Output quail cannot read keeps today's row; it is never called a pass.
- A long fix-and-retest turn buried in cards.
- Any change to what the model reads, or to the cached prefix.

## What the author sees

A failing run:

```
✗ Ran npm test 2>&1 | tail -30                12 failed · 30 passed   4.2 s
  ✗ adds a new todo
    TypeError: Cannot read properties of undefined (reading 'then')
    src/App.js:10
  ✗ renders todo list heading
    TypeError: Cannot read properties of undefined (reading 'then')
    src/App.js:10
  quail found no details for 10 more failures in the command's output.
```

- **Passing:** the row alone, reading `42 passed`. No card.
- **Counts:** `12 failed · 30 passed · 2 skipped`, leaving out zeros. They take the place of `exit 0 · 30 lines`; a
  sandboxed run keeps its `· sandboxed`.
- **The card:** the first 5 failures are shown. "Show 7 more" opens the rest that quail has.
- **Missing failures:** "quail found no details for 10 more failures in the command's output.", or "… for the 12
  failures …" when it has none. The words say what quail found, not what the command did, so they stay true when a
  name was printed in a form quail does not read. Failures dropped by quail's own cap read "7 more failures are not
  shown."
- **A test file that failed to load** has no failing test to count, so it is counted apart:
  `3 failed · 1 file failed · 30 passed`.

**One card per turn.** The latest run quail recognised in the turn decides. If it failed, it has the card; if it
passed, the turn has none. Earlier runs keep their rows with their counts, marked failed where they failed. While a
turn runs, the card moves to the newest run as it finishes.

**Folded steps.** On the page the card is drawn after the activity line or folded run that holds the call, where a
map goes, so it is visible while the steps are closed. A failed run counts as a failure in an activity line's words.
In work, where a failed call keeps a row of its own outside the fold (`foldRun`), a failed test run does too, although
its call's state is `done`.

**Where a failure points.** When quail is sure which file it is (see Paths), the terminal makes it a file link if links
are on, and the page makes it a button that opens the Changes pane if this turn changed that file. Otherwise it is
plain text.

**The terminal** prints finished rows once and cannot take a card back. While a turn runs, a failing run prints its
counts and at most 3 failures, each a name line and a `path:line` with the error, then the missing or remaining
count. Ctrl+O shows all quail has. The one-card rule therefore applies only to the page (lead's call).

## Approaches

1. **Read the output the command printed (chosen).** `run_command` already holds it. A parser turns it into a small
   checked record that rides beside the result, as a map does. It needs no new tool and changes nothing the model
   reads. Cost: a pipe may have cut the details, so the card must say when they are missing.
2. **Rewrite the command to capture everything before the pipe.** Complete results, but quail would run something
   other than what the author approved, inside security-sensitive shell code. Rejected.
3. **A test tool that runs the suite with a JSON reporter.** The cleanest data, but it is one more tool and schema for
   the local model, it needs a reporter per runner, and the model would probably keep using the shell. Rejected.

## Design

### The record

A new module beside `src/interaction/map.ts` holds the type, its limits, a hand-written reader (the page bundles no
zod) and the shared wording. `ToolResult` gains `tests?: TestRun`:

```ts
interface TestRun {
  kind: 'tests';
  passed: number;
  failed: number;
  skipped: number;
  /** Test files that failed with no failing test of their own: they could not load. */
  filesFailed: number;
  /** Distinct failing tests named in the output, before the cap on `failures`. Files are not counted here. */
  found: number;
  failures: {
    name: string;
    /** The entry is a file that could not load, not a test. */
    wholeFile?: true;
    error?: string;
    /** Where it failed, as the runner printed it: `src/App.js:10`. */
    place?: string;
    /** The same file from the conversation's folder, only when quail is sure of it (see Paths). */
    path?: string;
    line?: number;
  }[];
}
```

- A run **failed** when `failed` or `filesFailed` is above 0.
- **No details found:** `failed - found`, never below 0. Files are left out of this sum.
- **Dropped by the cap:** `found` less the tests kept in `failures`. Files that could not load are kept first.
- Limits (lead's call): 50 failures; a name 200 characters, an error 300, a place or path 400; counts are whole
  numbers up to 1,000,000. Text is one plain line, held to `isPlainLine`'s rule and cut as `plainLabel` does.
- The reader fails closed: an unknown key or a value out of range means no record, never a repaired one.

### Reading the output

The parser lives with `src/tools/testoutput.ts` and covers the same runners: vitest, jest, node:test, pytest,
unittest and cargo. `summarizeTestOutput` keeps its behaviour byte for byte, since its text goes to the model. The parser differs
from it in three ways: it reads output of any length, it reads passing runs, and it does not need the report's opening
banner, which `tail` usually cuts.

**Totals**

- They are required: with no totals line from a known runner there is no record. They are read strictly, from the
  runner's own line shape at the start of a line. A count that is not printed is 0.
- Every totals line in the output is added up, whichever runner printed it: cargo prints one per test binary, and
  `npm test --workspaces` one per package. A failure in any of them therefore fails the run; a later pass never hides
  it. A run whose totals the pipe cut away cannot be seen, which is the limit of approach 1.
- Errors count as failures for pytest and unittest, and unittest's unexpected successes do too. unittest's passed
  count is the tests run less failures, errors, skips, expected failures and unexpected successes, never below 0: one
  test with three failing subtests prints `Ran 1 test` and `failures=3`.
- `filesFailed` is the number of files named as failing to load. When no test failed and none is named, it is the
  runner's own count of failed files.
- If failures are named but the totals report none, the output contradicts itself and there is no record.

**Failures**

- A failure needs its name. Its error is the first error line under it, and its place is the first frame outside
  dependencies and the runtime. Either may be missing. Text before the first name is ignored: it belongs to a failure
  whose name was cut off.
- Short lists name failures too, and are often all that `tail` or `grep` keeps: pytest's `FAILED path::test - error`,
  cargo's `failures:` list and vitest's ` × name`. An entry that matches a failure already read in full adds nothing;
  any other is a failure of its own.
- vitest prints several `FAIL` lines above one shared error. Each is a failure with that error, where
  `summarizeTestOutput` keeps them as one block.
- node:test marks suites and tests alike with `✖`, and prints a failing test inline and again under `test at
  file:line`. Only the `test at` entries are read. The place is in that line, and the duration is taken off the name.
- Two failures are the same when the title and the file (or cargo's test binary) are the same. The file comes from
  the title or the runner's heading above it. So two jest files that both say "Test suite failed to run" stay two, and
  so do two binaries' `tests::it_works`. jest repeats its failures under "Summary of all failing tests"; when that
  heading is there, only that section is read. If the output gives no file, both are kept.

**Paths**

A runner prints paths from its own folder, which `cd web && npm test` or a workspace makes different from the
conversation's. `place` always shows what was printed. `path` is set by the engine when the record is made, and only
if all of these hold: an absolute path or `file://` address is inside the conversation's folder, or a relative one
comes from a command that does not change folder or name a package (`cd`, `--prefix`, `-C`, `-w`, `--workspaces` and the
like); it stays inside the folder once resolved; and a file exists there. quail checks that it exists and never opens
it. Without `path`, the place is plain text on every surface.

**Commands that are not test runs**

A command that only reads files (`cat`, `grep`, `sed`, `head`, `tail`, `git` and the like as the first program of
every pipeline) gets no record, so opening an old test log is not drawn as a run. A command quail cannot split into
programs gets none either.

### Where it is attached

- **`run_command`**, foreground only, from the command's whole captured output. A run that timed out or was
  interrupted gets none.
- **The automatic check at the end of a turn** (`runVerify`), from its output. It is usually unpiped and so complete.

`isError`, `summary` and `output` stay as they are. The clients work out the failed mark and the counts from `tests`,
so the agent loop, telemetry, stuck detection and the model see no difference. A non-zero exit still marks the row
failed when every test passed (a coverage threshold, say): the row shows both, `42 passed · exit 1`.

A failed call loses its map, sources and pictures today, in the tool runner and again in the reducer. `tests` must
survive both: a failed run is when it matters.

### Protocol, saving and reopening

- The protocol goes to 1.16, additive: a tool result may carry `tests`, checked by a strict schema that agrees with
  the hand-written reader. The transcript's tool block gains `tests`.
- `StoredMessage` gains `tests`, written with the tool result. `canonicalMessage` never copies it, so requests stay
  the same bytes.
- A reopened conversation shows the counts, the failed mark and the card. Runs saved before this change stay as
  "earlier". The automatic check is not saved as a tool call, so its card does not come back; its failure still shows
  as the notice it shows today.

### The page

A new view draws the card in the transcript's existing style, light and dark, on a phone too. Which run has the card
is decided in the pure row logic (`rows.ts`, `activity.ts`), not in the component. The failed mark is a shape as well
as a colour, the card is labelled "Test results" for a screen reader, and "Show more" is a real button that says
whether it is open.

## Constraints

- `quail bench verify` passes and the cached prefix does not change.
- Test names and errors are untrusted text: drawn as plain text, never as Markdown or HTML. A path from the output is
  only checked for existence inside the conversation's folder, compared with the turn's changed files or made into a
  link; quail does not open or read it.
- No new dependency.

## Tests

- The parser, against the six fixtures in `test/fixtures/testoutput`: whole, through `tail -30`, through a `grep` that
  keeps only totals, and a passing run of each runner.
- The parser on the awkward cases: a failing package followed by a passing one, two runners in one output, cargo with
  two binaries sharing a test name, two jest files that fail to load beside failing tests, vitest tests sharing an
  error, node:test with nested and top-level failures, short lists with no blocks, unittest subtests and unexpected
  successes, and a log read with `cat`.
- Paths: relative, absolute, `file://`, outside the folder, missing, and after `cd`.
- The strict schema and the hand-written reader accept and refuse the same values.
- `tests` survives a failed call in the tool runner and the reducer, and survives save and reopen, and the request
  bytes are the same with and without it.
- Rows: a failing run with exit 0 is marked failed; only the latest run has a card; a later pass removes it; the card
  shows beside a folded activity line; and in work a failed run is not folded away.
- The terminal's text for a failing, a passing and a cut-off run.

## Left to the builders

- Module, component and helper names, and the card's spacing within the existing style.
- How the parser shares code with `summarizeTestOutput`, provided the summary's output does not change.

## Done when

- `npm run check` is green on `main` and the parity inventory is regenerated.
- CHANGELOG.md has a line and README.md describes the card.
- A live run on Ornith, in a project with a failing test, shows the card on the page and the failures in the terminal,
  with the command piped through `tail`.
