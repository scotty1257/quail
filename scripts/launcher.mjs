/**
 * The text of dist/quail.js, the launcher that loads the app bundle at `app` (a path relative to the launcher).
 *
 * ESM evaluates a module's static imports before its own code, so NODE_ENV has to be set in a separate module before
 * the app (and with it React) is loaded: React's development build is several times slower to render. That NODE_ENV
 * is for quail's own process only. Passed on, it makes `npm install` skip devDependencies, so the launcher marks it as
 * its own and src/util/childenv.ts leaves it out of the commands quail runs. A NODE_ENV the user set is kept.
 *
 * A deleted working folder is caught here for the same reason: a library the UI imports asks for it as it loads.
 */
export function launcher(app) {
  return `#!/usr/bin/env node
if (process.env.NODE_ENV === undefined) {
  process.env.NODE_ENV = 'production';
  globalThis[Symbol.for('quail.launcherNodeEnv')] = true;
}
try {
  process.cwd();
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
  console.error('✗ The folder you are in has been deleted. Go to another one with cd, then run quail again.');
  process.exit(1);
}
await import(${JSON.stringify(app)});
`;
}
