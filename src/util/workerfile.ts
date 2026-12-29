import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The file of the worker thread `name`: `name.js` beside the bundle that the module at `from` (its import.meta.url) is
 * built into (dist/app.js, dist/desktop-engine.mjs), or `name.ts` beside that module when it runs from source, under
 * vitest. scripts/workers.mjs lists the ones that are built.
 */
export function workerFile(name: string, from: string): URL {
  const built = new URL(`./${name}.js`, from);
  return existsSync(fileURLToPath(built)) ? built : new URL(`./${name}.ts`, from);
}
