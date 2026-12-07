/** Set by the launcher (scripts/launcher.mjs) when it put NODE_ENV=production in quail's own environment. */
const LAUNCHER_NODE_ENV = Symbol.for('quail.launcherNodeEnv');

/**
 * quail's environment as the commands, hooks and servers it starts should see it, plus `extra`. The launcher sets
 * NODE_ENV=production so quail's own React renders fast. Inherited, that value makes `npm install` skip every
 * devDependency (then `vite: command not found`, which no model can fix from inside), and it changes how test
 * runners and dev servers behave. So it is left out, unless the user set NODE_ENV themselves.
 */
export function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if ((globalThis as Record<symbol, unknown>)[LAUNCHER_NODE_ENV]) delete env.NODE_ENV;
  return { ...env, ...extra };
}
