import chalk from 'chalk';
import type { Config } from '../config';
import { loadEvalHistory, runEval, saveResults, suggestionReport, suggestModels, summarize } from '../eval';
import { listModels } from '../llm/client';
import { remoteModel } from '../llm/providers';
import { theme } from '../ui/theme';
import type { CliArgs } from './args';
import { fail } from './fail';

/** `quail eval [--models a,b] [--suite …]` runs the eval and suggests models; `--suggest` only suggests. */
export async function evalCommand(config: Config, { values }: CliArgs) {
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
  const suites = values.suite?.split(',').map((s) => s.trim());
  console.log(
    chalk.hex(theme.faint)(
      `\n  ${models.length} model(s) · suites: ${suites?.join(', ') ?? 'all'} · tasks run one at a time`,
    ),
  );
  const results = await runEval(config, models, suites, (s) => console.log(s));
  console.log('\n' + summarize(results));
  console.log(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}`));
  suggest();
}
