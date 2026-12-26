import { tuneMarkdown, tuneView, untunable } from '../../models/tune';
import type { CommandContext } from './host';

/**
 * /tune: the values of the conversation's model (src/models/tune.ts), in the front end's own panel where it has one,
 * else printed. A hosted model, or one that isn't in the models folder, has none: then it says why.
 */
export async function cmdTune({ host }: CommandContext) {
  const { config, model, mode } = host.session();
  const why = untunable(config, model);
  if (why) return host.notice(why, 'warn');
  if (host.showTune) return host.showTune();
  host.say(tuneMarkdown(await tuneView(config, model, mode)));
}
