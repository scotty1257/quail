import chalk from 'chalk';
import type { Config } from '../config';
import { managedLocal, modelsFolderPath } from '../models/llamastart';
import { pullLine, pullModel, routerAfterPull, routerNote } from '../models/pull';
import { signalExitCode } from '../shutdown';
import { theme } from '../style';
import type { CliArgs } from './args';
import { fail } from './fail';
import { redraw, say } from './print';

/** How often the progress line is redrawn: often enough to look live, rarely enough not to flood a slow terminal. */
const REDRAW_MS = 200;

/**
 * `quail pull <owner/repo> [quant] [--vision]`: download a GGUF into the models folder with a live progress
 * line. ctrl+c stops it and keeps the `.part` files, so the same command resumes. Then it makes quail's running
 * llama-server see the model (routerAfterPull). Both steps are injectable for tests.
 */
export async function pullCommand(
  config: Config,
  { rest, values }: CliArgs,
  {
    pull = pullModel,
    afterPull = routerAfterPull,
  }: { pull?: typeof pullModel; afterPull?: typeof routerAfterPull } = {},
): Promise<void> {
  const [repo, quant] = rest;
  if (!repo) fail('Name a Hugging Face repo: quail pull <owner/repo> [quant] [--vision]');
  const folder = modelsFolderPath(config.local);
  const ac = new AbortController();
  // The first ctrl+c stops the download cleanly (closing the part); a second one is someone who means it now.
  const stop = () => (ac.signal.aborted ? process.exit(signalExitCode('SIGINT')) : ac.abort());
  process.on('SIGINT', stop);
  const live = process.stderr.isTTY;
  let drawn = 0;
  const clear = () => live && redraw('');
  try {
    const result = await pull(repo, quant, {
      folder,
      projector: !!values.vision,
      signal: ac.signal,
      onProgress: (p) => {
        const now = Date.now();
        if (!live || (now - drawn < REDRAW_MS && p.done !== p.total)) return;
        drawn = now;
        redraw(`  ${pullLine(p)}`);
      },
    });
    // The download is done: from here ctrl+c should quit at once, not wait on the router check.
    process.off('SIGINT', stop);
    clear();
    const name = `local/${result.id}`;
    say(`${chalk.hex(theme.ok)('✓')} Pulled ${repo} ${result.quant} into ${result.dir}`);
    if (result.projector) say(chalk.hex(theme.faint)(`  with its vision projector ${result.projector}`));
    say(`  It is ${chalk.bold(name)}: switch to it with ${chalk.bold(`/model ${name}`)} in quail`);
    const local = managedLocal(config, name);
    if (!local) return;
    const note = await afterPull(local, result.id).then(
      routerNote,
      (e: Error) => `Couldn't restart llama-server: ${e.message}`,
    );
    if (note) say(chalk.hex(theme.faint)(`  ${note}`));
  } catch (e) {
    clear();
    if (ac.signal.aborted)
      fail(`Stopped. What was downloaded is kept as .part files under ${folder}: run the same command to resume`);
    fail((e as Error).message);
  } finally {
    process.off('SIGINT', stop);
  }
}
