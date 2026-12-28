import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorktree, finishWorktree } from '../../src/git/worktree';

/* A quail that makes a worktree of a project and leaves it, for a test that starts it in a sandbox. */

const worktree = createWorktree(process.argv[2]!, 'inner');
process.stdout.write(readFileSync(join(worktree.path, 'a.txt'), 'utf8'));
console.log(JSON.stringify(finishWorktree(worktree)));
