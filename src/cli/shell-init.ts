import type { Config } from '../config';
import type { CliArgs } from './args';
import { fail } from './fail';
import { shellInit } from './shellcmd';

/** `quail shell-init [zsh|bash]`: print the `?? <request>` widget; the shell defaults to $SHELL's. */
export function shellInitCommand(_config: Config, { rest }: CliArgs) {
  const shell = rest[0] ?? (process.env.SHELL?.endsWith('bash') ? 'bash' : 'zsh');
  if (shell !== 'zsh' && shell !== 'bash')
    fail(`quail has no widget for ${shell}. Run quail shell-init zsh or quail shell-init bash.`);
  console.log(shellInit(shell));
}
