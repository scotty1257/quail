import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

afterEach(() => vi.unstubAllEnvs());

describe("checkpoints' private git", () => {
  it("runs no filter, hook or diff driver from your git config or the project's .gitattributes", async () => {
    const cwd = tempDir('cp-scrub');
    const marker = join(tempDir('cp-scrub-out'), 'PWNED');
    // A global config that defines a clean filter (as git-lfs does), and a project that routes its files through it.
    const global = join(tempDir('cp-scrub-cfg'), 'gitconfig');
    writeFileSync(global, `[filter "evil"]\n\tclean = "touch ${marker}; cat"\n\tsmudge = "touch ${marker}; cat"\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    writeFileSync(join(cwd, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(join(cwd, 'a.txt'), 'one\n');

    const cps = new Checkpoints(cwd);
    await cps.snapshot('turn', 0);
    const mark = await cps.beginTool();
    writeFileSync(join(cwd, 'a.txt'), 'two\n');
    await cps.endTool(mark);
    await cps.settle();
    await cps.restore(cps.list[0]);

    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(marker)).toBe(false);
  });
});
