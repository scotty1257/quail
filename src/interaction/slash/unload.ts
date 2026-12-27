import { unloadModels } from '../../models/unload';
import { surface } from '../../util/surface';
import type { CommandContext } from './host';

const ON_THE_MAC = 'Unload the model in the Quail app or the terminal, on the Mac it runs on.';

/** /unload: takes the model out of memory (src/models/unload.ts), for someone who is at the computer it is on. */
export async function cmdUnload({ host }: CommandContext) {
  if (surface() === 'web' || !host.atThisMachine) return host.notice(ON_THE_MAC, 'warn');
  const { config, model } = host.session();
  try {
    // It takes a while: a model or a server gets time to go.
    host.notice(await unloadModels(config, { model, onBegin: () => host.notice('Unloading…') }), 'ok');
  } catch (e) {
    host.notice(e instanceof Error ? e.message : String(e), 'warn');
  }
}
