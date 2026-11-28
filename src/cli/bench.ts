import type { Config } from '../config';
import type { CliArgs } from './args';

/** `quail bench …`: hands the flags it reads to src/bench/cli.ts, loaded only when it runs. */
export async function benchCommand(config: Config, { rest, values }: CliArgs) {
  const { benchCommand } = await import('../bench/cli');
  return benchCommand(config, rest, {
    model: values.model,
    out: values.out,
    label: values.label,
    fixtures: values.fixtures,
    reasoning: values.reasoning,
    tasks: values.tasks,
    record: values.record,
    depths: values.depths,
  });
}
