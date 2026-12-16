import type { Config } from '../config';
import type { CliArgs } from './args';

/** `quail profile …`: hands the flags it reads to src/cli/profilerun.ts, loaded only when it runs. */
export async function profileCommand(config: Config, { rest, values }: CliArgs) {
  const { profileCommand } = await import('./profilerun');
  return profileCommand(config, rest, {
    model: values.model,
    ctx: values.ctx,
    id: values.id,
    kv: values.kv,
    parallel: values.parallel,
    keepAlive: values['keep-alive'],
    reasoning: values.reasoning,
    noDraft: values['no-draft'],
    url: values.url,
  });
}
