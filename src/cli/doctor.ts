import chalk from 'chalk';
import type { Config } from '../config';
import { theme } from '../style';

/** `quail doctor`: check the setup and exit 1 if any check failed. Runs on the defaults when the config is broken. */
export async function doctorCommand(config: Config) {
  const { runDoctor, doctorReport } = await import('../doctor');
  const checks = await runDoctor(config, { progress: (line) => console.error(chalk.dim(line)) });
  const color = { ok: theme.ok, warn: theme.warn, fail: theme.err } as const;
  console.log(`\n${doctorReport(checks, (s, t) => chalk.hex(color[s])(t))}\n`);
  if (checks.some((c) => c.status === 'fail')) process.exitCode = 1;
}
