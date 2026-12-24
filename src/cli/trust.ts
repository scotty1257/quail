import type { Config } from '../config';

/** `quail trust`: trust the current project's settings, commands and language servers, and say what that covers. */
export async function trustCommand(config: Config) {
  const { trustProject, trustedSummary } = await import('../settings');
  const cwd = process.cwd();
  console.log(trustedSummary(trustProject(cwd), cwd, { config }));
}
