import type { Config } from '../config';
import { shellInit } from '../shellcmd';
import type { CliArgs } from './args';

/** `quail shell-init [zsh|bash]`: print the `?? <request>` widget; the shell defaults to $SHELL's. */
export function shellInitCommand(_config: Config, { rest }: CliArgs) {
  console.log(shellInit(rest[0] ?? (process.env.SHELL?.endsWith('bash') ? 'bash' : 'zsh')));
}
