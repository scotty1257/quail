import { gitSnapshot } from '../../src/git/snapshot';
import { readChanges } from '../../src/interaction/changes';

/* A quail that says what git says of a project's changes, for a test that starts it in a sandbox. */

const cwd = process.argv[2]!;
console.log(gitSnapshot(cwd)?.text);
try {
  const history = { checkpoints: async () => [], diffSince: async () => '' };
  const { heading, patch } = await readChanges({ cwd, history }, 'git');
  console.log(`${heading}\n${patch}`);
} catch (e) {
  console.log((e as Error).message);
}
