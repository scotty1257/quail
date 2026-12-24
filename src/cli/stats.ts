import chalk from 'chalk';
import type { Config } from '../config';
import { theme } from '../style';
import { wholeNumber } from '../util/number';
import type { CliArgs } from './args';
import { fail } from './fail';
import { say } from './print';

/** `quail stats [--days 7]`: cache reuse, prefill, reloads and tool-call failures per model, from telemetry. */
export async function statsCommand(_config: Config, { values }: CliArgs) {
  const { readTelemetry } = await import('../telemetry');
  const { statsByModel, statsReport } = await import('../telemetry/perf');
  const days = values.days === undefined ? 7 : wholeNumber(values.days, 1);
  if (days === undefined) fail(`--days takes a whole number from 1 up (got "${values.days}").`);
  const hex = (h: string) => chalk.hex(h);
  const text = statsReport(statsByModel(readTelemetry({ days })), days, {
    head: (x) => hex(theme.accent).bold(x),
    dim: (x) => hex(theme.faint)(x),
    reuse: (r) => (x) => hex(r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err)(x),
  });
  say(`\n${hex(theme.cream).bold(`  Last ${days} day${days === 1 ? '' : 's'}`)}\n\n${text.replace(/^/gm, '  ')}\n`);
}
