import { basename } from 'node:path';
import chalk from 'chalk';
import { LIVE_TASKS } from '../bench/tasks';
import type { Config } from '../config';
import {
  compareRuns,
  comparisonReport,
  loadEvalHistory,
  type Metric,
  parseRuns,
  readResultsFile,
  runEval,
  saveResults,
  selectTasks,
  suggestionReport,
  suggestModels,
  summarize,
} from '../eval';
import { missingTools } from '../eval/preflight';
import { SUITE_NAMES, SUITES } from '../eval/suites';
import { listModels } from '../llm/client';
import { remoteModel } from '../llm/providers';
import { theme } from '../style';
import type { CliArgs } from './args';
import { fail } from './fail';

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
  console.log(
    `\n${chalk.hex(theme.accent).bold('  Compare')} ${chalk.hex(theme.faint)(`${names.a} → ${names.b}${what}`)}\n`,
  );
  console.log(`${comparisonReport(compareRuns(a, b, metric as Metric), names)}\n`);
}

/**
 * `quail eval [--models a,b] [--suite …] [--runs K] [--record dir]` runs the eval and suggests models; `--suggest` only suggests;
 * `quail eval compare a.json b.json` compares two saved runs. The CLI picks the tasks (eval's own, bench's live
 * coding tasks for `--suite live`, the diff-scored suites of src/eval/suites.ts) so src/eval.ts needn't import
 * src/bench/tasks.ts or the suites, which import it.
 */
export async function evalCommand(config: Config, { rest, values }: CliArgs) {
  if (rest[0] === 'compare') return compareCommand(rest.slice(1), values.metric);
  const suggest = () => {
    const history = loadEvalHistory();
    if (!history.length)
      return console.log(chalk.hex(theme.faint)('\n  No eval results yet — run quail eval first.\n'));
    const runs = new Set(history.map((r) => r.at)).size;
    console.log(
      `\n${chalk.hex(theme.accent).bold('  Suggested models')} ${chalk.hex(theme.faint)(`(from ${runs} eval run${runs === 1 ? '' : 's'})`)}\n`,
    );
    console.log(
      suggestionReport(
        suggestModels(history, { code: config.models.code, chat: config.models.chat, ask: config.models.ask }),
      ) + '\n',
    );
  };
  if (values.suggest) return suggest();
  const runs = parseRuns(values.runs);
  if (runs === undefined) fail(`--runs takes a whole number from 1 up (got "${values.runs}")`);
  const suites = values.suite?.split(',').map((s) => s.trim());
  const tasks = selectTasks(suites, { live: LIVE_TASKS, ...SUITES });
  if (!tasks.length)
    fail(`No tasks in suite "${values.suite}": use code, assistant, ask, live, ${SUITE_NAMES.join(' or ')}`);
  const needed = missingTools(tasks);
  if (needed.length) fail(needed.join('\n  '));
  let installed;
  try {
    installed = (await listModels(config.host)).map((m) => m.name);
  } catch (e) {
    fail((e as Error).message);
  }
  const models = values.models
    ? values.models
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
    : [...new Set([config.models.ask, config.models.chat, config.models.code])];
  const missing = models.filter((m) => !installed.includes(m) && !remoteModel(m));
  if (missing.length) fail(`Not installed: ${missing.join(', ')}`);
  // Isolated database: evals never touch your real memories or todos.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'quail-evaldb-')), 'eval.db');
  const repeats = runs > 1 ? ` · ${runs} runs each (seeds 0–${runs - 1})` : '';
  console.log(
    chalk.hex(theme.faint)(
      `\n  ${models.length} model(s) · suites: ${suites?.join(', ') ?? 'all'}${repeats} · tasks run one at a time`,
    ),
  );
  if (values.record)
    console.log(chalk.hex(theme.faint)(`  recording each run's transcript and diff to ${values.record}`));
  const results = await runEval(config, models, tasks, (s) => console.log(s), runs, values.record);
  console.log('\n' + summarize(results));
  console.log(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}`));
  suggest();
}
