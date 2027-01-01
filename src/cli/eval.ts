import { basename } from 'node:path';
import chalk from 'chalk';
import { LIVE_TASKS } from '../bench/tasks';
import type { Config } from '../config';
import {
  compareRuns,
  comparisonReport,
  loadEvalHistory,
  type Metric,
  namedTasks,
  readResultsFile,
  runEval,
  saveResults,
  selectTasks,
  suggestionReport,
  suggestModels,
  summarize,
  type TaskResult,
} from '../eval';
import { missingTools, unpulledModels } from '../eval/preflight';
import { SUITE_NAMES, SUITES } from '../eval/suites';
import { listModels } from '../llm/client';
import { isHosted, isRemote } from '../llm/providers';
import { theme } from '../style';
import { wholeNumber } from '../util/number';
import type { CliArgs } from './args';
import { fail } from './fail';
import { say } from './print';

/** Every name `--suite` takes: eval's own suites, the live coding tasks, and the diff-scored suites. */
const EVAL_SUITES = ['code', 'assistant', 'ask', 'live', ...SUITE_NAMES, 'initiative'];

/** `quail eval compare [--metric clean] <a.json> <b.json>`: did b's task success (or clean pass@1) move beyond noise? */
function compareCommand(files: string[], metric = 'pass') {
  if (files.length !== 2) fail('Usage: quail eval compare <a.json> <b.json> (two saved eval files)');
  if (metric !== 'pass' && metric !== 'clean') fail(`--metric takes pass or clean (got "${metric}")`);
  let a, b;
  try {
    [a, b] = files.map(readResultsFile);
  } catch (e) {
    fail((e as Error).message);
  }
  const names = { a: basename(files[0]), b: basename(files[1]) };
  const what = metric === 'clean' ? ' · clean pass@1' : '';
  say(`\n${chalk.hex(theme.accent).bold('  Compare')} ${chalk.hex(theme.faint)(`${names.a} → ${names.b}${what}`)}\n`);
  say(`${comparisonReport(compareRuns(a, b, metric as Metric), names)}\n`);
}

/** The models `--models` names; undefined when it isn't given. */
function modelsNamed(typed: string | undefined): string[] | undefined {
  if (typed === undefined) return undefined;
  const models = typed
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (!models.length) fail(`--models takes model names separated by commas (got "${typed}")`);
  return models;
}

async function needInstalled(config: Config, models: string[]) {
  const missing = await unpulledModels(models, isRemote, async () =>
    (await listModels(config.host)).map((m) => m.name),
  ).catch((e: Error) => fail(e.message));
  if (missing.length) fail(`Not installed: ${missing.join(', ')}`);
}

/** Isolated database: evals never touch your real memories, todos or mail. */
async function openScratchDb() {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'quail-evaldb-')), 'eval.db');
}

/**
 * `quail eval --suite initiative`: how well a model sorts mail and reads wishes. Apart from the other suites, since it
 * has no tasks for an agent: the mails go to the model together, as the assistant sends them, and at temperature 0, so
 * picking some of them or running them again would measure something else.
 */
async function initiativeCommand(config: Config, suites: string[], values: CliArgs['values']) {
  if (suites.length > 1) fail('The suite initiative runs by itself: leave out the other suites.');
  if (values.tasks !== undefined || values.runs !== undefined)
    fail('The suite initiative runs all its mails once, as the assistant sorts them: leave out --tasks and --runs.');
  const { initiativeReport } = await import('../eval/initiativescore');
  const { modelsFor, recordRun, resultsOf, runInitiative } = await import('../eval/initiative');
  const named = modelsNamed(values.models);
  const picks = named ? named.map((m) => modelsFor(config, m)) : [modelsFor(config)];
  const all = [...new Set(picks.flatMap(({ sorts, reads }) => [sorts, reads]))];
  const hosted = named ? undefined : all.find(isHosted);
  if (hosted)
    fail(`${hosted} doesn't run on this Mac. To have it measured, name it: quail eval --suite initiative --models …`);
  await needInstalled(config, all);
  await openScratchDb();
  const results: TaskResult[] = [];
  for (const models of picks) {
    const { sorts, reads } = models;
    const who = sorts === reads ? sorts : `${sorts} sorts mail, ${reads} reads sentences`;
    say(`\n  ${chalk.hex(theme.accent).bold(who)}`);
    const run = await runInitiative(config, models, (line) => say(chalk.hex(theme.faint)(line))).catch((e: Error) =>
      fail(e.message),
    );
    say(`\n${initiativeReport(run)}`);
    if (values.record) say(chalk.hex(theme.faint)(`\n  every answer: ${recordRun(values.record, run)}`));
    results.push(...resultsOf(run));
  }
  say(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}`));
}

/**
 * `quail eval [--models a,b] [--suite …] [--tasks a,b] [--runs K] [--record dir]` runs the eval and suggests models;
 * `--suggest` only suggests; `quail eval compare a.json b.json` compares two saved runs. A run takes the model for
 * minutes to hours, so everything typed is checked before it starts. The CLI picks the tasks (eval's own, bench's live
 * coding tasks for `--suite live`, the diff-scored suites of src/eval/suites.ts) so src/eval.ts needn't import
 * src/bench/tasks.ts or the suites, which import it.
 */
export async function evalCommand(config: Config, { rest, values }: CliArgs) {
  if (rest[0] === 'compare') return compareCommand(rest.slice(1), values.metric);
  const suggest = () => {
    const history = loadEvalHistory();
    if (!history.length) return say(chalk.hex(theme.faint)('\n  No eval results yet — run quail eval first.\n'));
    const runs = new Set(history.map((r) => r.at)).size;
    say(
      `\n${chalk.hex(theme.accent).bold('  Suggested models')} ${chalk.hex(theme.faint)(`(from ${runs} eval run${runs === 1 ? '' : 's'})`)}\n`,
    );
    say(
      suggestionReport(
        suggestModels(history, { code: config.models.code, chat: config.models.chat, ask: config.models.ask }),
      ) + '\n',
    );
  };
  if (rest.length) fail(`quail eval doesn't read "${rest.join(' ')}": pick tasks with --suite or --tasks.`);
  if (values.suggest) {
    if (Object.keys(values).length > 1) fail('--suggest only reads past runs: leave out the other options.');
    return suggest();
  }
  const runs = values.runs === undefined ? 1 : wholeNumber(values.runs, 1);
  if (runs === undefined) fail(`--runs takes a whole number from 1 up (got "${values.runs}")`);
  const suites = values.suite?.split(',').map((s) => s.trim());
  const noSuite = suites?.find((s) => !EVAL_SUITES.includes(s));
  if (noSuite !== undefined) fail(`No suite "${noSuite}": use ${EVAL_SUITES.join(', ')}`);
  if (suites?.includes('initiative')) return initiativeCommand(config, suites, values);
  const inSuites = selectTasks(suites, { live: LIVE_TASKS, ...SUITES });
  const { tasks, unknown } = namedTasks(inSuites, values.tasks);
  if (unknown.length) {
    const where = suites ? `--suite ${suites.join(',')}` : 'the default suites (--suite picks others)';
    fail(`No task "${unknown.join('", "')}" in ${where}. It has ${inSuites.map((t) => t.id).join(', ')}`);
  }
  const needed = missingTools(tasks);
  if (needed.length) fail(needed.join('\n  '));
  const models = modelsNamed(values.models) ?? [
    ...new Set([config.models.ask, config.models.chat, config.models.code]),
  ];
  await needInstalled(config, models);
  await openScratchDb();
  const repeats = runs > 1 ? ` · ${runs} runs each (seeds 0–${runs - 1})` : '';
  say(
    chalk.hex(theme.faint)(
      `\n  ${models.length} model(s) · suites: ${suites?.join(', ') ?? 'all'}${repeats} · tasks run one at a time`,
    ),
  );
  if (values.record) say(chalk.hex(theme.faint)(`  recording each run's transcript and diff to ${values.record}`));
  const results = await runEval(config, models, tasks, say, runs, values.record);
  say('\n' + summarize(results));
  say(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}`));
  suggest();
}
