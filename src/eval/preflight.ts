import { spawnSync } from 'node:child_process';
import { installedProgram } from '../sandbox';
import type { Task } from './task';

/** What the machine can run, as functions so a test can stub them instead of depending on the real environment. */
export interface Tools {
  hasPython: () => boolean;
  stripsTypes: () => boolean;
}

/**
 * Whether Node runs `.ts` files by stripping their types. Node reports it as `process.features.typescript` where it
 * knows the feature ('strip', 'transform', or false when turned off); older builds don't, so the version decides:
 * type stripping is on by default from 22.18 on the 22 line and from 23.6 on.
 */
export function nodeStripsTypes(version: string, feature: unknown): boolean {
  if (feature !== undefined) return Boolean(feature);
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  if (major === 22) return minor >= 18;
  return major > 23 || (major === 23 && minor >= 6);
}

/** The real machine: `python3 --version` runs, and this Node strips types. */
export const SYSTEM_TOOLS: Tools = {
  hasPython: () => {
    const python = installedProgram('python3');
    if (!python) return false;
    const r = spawnSync(python, ['--version'], { stdio: 'ignore', timeout: 10_000 });
    return !r.error && r.status === 0;
  },
  stripsTypes: () =>
    nodeStripsTypes(process.version, (process.features as { typescript?: unknown } | undefined)?.typescript),
};

const hasFile = (tasks: Task[], ext: string) =>
  tasks.some((t) => Object.keys(t.files ?? {}).some((f) => f.endsWith(ext)));

/**
 * What the selected tasks need that the machine lacks, one plain-English line each naming the fix, so `quail eval`
 * stops before running instead of failing those tasks one by one as if the model had got them wrong.
 */
export function missingTools(tasks: Task[], tools: Tools = SYSTEM_TOOLS): string[] {
  const missing: string[] = [];
  if (hasFile(tasks, '.py') && !tools.hasPython())
    missing.push('The selected Python tasks need python3 on your PATH: install it, or run --suite live');
  if (hasFile(tasks, '.ts') && !tools.stripsTypes())
    missing.push(
      `The selected TypeScript tasks need Node 22.18 or 23.6 or later to run .ts files (this is ${process.version}): upgrade Node, or run --suite live`,
    );
  return missing;
}

/**
 * The Ollama models among `models` that aren't pulled (`local/…` and hosted ones are never checked). `installed` asks
 * Ollama and is only called when some model is an Ollama name, so evals of `local/…` models run without Ollama.
 */
export async function unpulledModels(
  models: string[],
  isRemote: (model: string) => boolean,
  installed: () => Promise<string[]>,
): Promise<string[]> {
  const ollama = models.filter((m) => !isRemote(m));
  if (!ollama.length) return [];
  const names = await installed();
  return ollama.filter((m) => !names.includes(m));
}
