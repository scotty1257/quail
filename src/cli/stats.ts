import chalk from 'chalk';
import type { Config } from '../config';
import { theme } from '../style';
import type { CliArgs } from './args';

/** `quail stats [--days 7]`: cache reuse, prefill, reloads and tool-call failures per model, from telemetry. */
export async function statsCommand(_config: Config, { values }: CliArgs) {
  const { readTelemetry } = await import('../telemetry');
  const { statsByModel, statsReport } = await import('../telemetry/perf');
  const days = Number(values.days ?? 7) || 7;
  const hex = (h: string) => chalk.hex(h);
  const text = statsReport(statsByModel(readTelemetry({ days })), days, {
    head: (x) => hex(theme.accent).bold(x),
    dim: (x) => hex(theme.faint)(x),
    reuse: (r) => (x) => hex(r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err)(x),
  });
  console.log(
    `\n${hex(theme.cream).bold(`  Last ${days} day${days === 1 ? '' : 's'}`)}\n\n${text.replace(/^/gm, '  ')}\n`,
  );
}
