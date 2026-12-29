import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';
import { git, repository, stubGitConfig } from './planted-git';

/**
 * What the owner wrote stays theirs when one of quail's commands moves it to another name: a rewind asks before it
 * deletes it there, and "keep" keeps it (#494). And quail's own files stay quail's through everyday commands, so
 * those bring no question.
 */

// Several turns each, with some ten git commands a turn: past vitest's 5 s limit on a busy Mac.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

/** The option of `cp` that keeps the most of a file's dates. */
const CLONE = process.platform === 'darwin' ? '-c' : '-p';

/** A project folder with `files`, and quail's and the owner's hands on it. */
class Project {
  readonly cwd: string;
  cps: Checkpoints;

  constructor(files: Record<string, string> = {}) {
    this.cwd = tempDir('moved');
    for (const [path, text] of Object.entries({ 'a.txt': 'a0', ...files })) this.write(path, text);
    this.cps = new Checkpoints(this.cwd);
  }

  at = (path: string) => join(this.cwd, path);
  read = (path: string) => (existsSync(this.at(path)) ? readFileSync(this.at(path), 'utf8') : 'MISSING');

  write(path: string, text: string) {
    mkdirSync(dirname(this.at(path)), { recursive: true });
    writeFileSync(this.at(path), text);
  }

  move(from: string, to: string) {
    mkdirSync(dirname(this.at(to)), { recursive: true });
    renameSync(this.at(from), this.at(to));
  }

  /** A git repository in the project, with a.txt and b.txt committed. */
  repository(path: string) {
    mkdirSync(this.at(path), { recursive: true });
    repository(this.at(path));
  }

  /** As `sed -i` changes a file: a new one takes its place. */
  sed(path: string, more = ', edited') {
    writeFileSync(this.at(`${path}~`), this.read(path) + more);
    renameSync(this.at(`${path}~`), this.at(path));
  }

  async turnStarts(label = 'turn'): Promise<Checkpoint> {
    const cp = await this.cps.snapshot(label, this.cps.list.length);
    expect(cp).toBeDefined();
    return cp!;
  }

  /** One tool call of quail's. */
  async quail(run: () => void) {
    const mark = await this.cps.beginTool();
    run();
    await this.cps.endTool(mark);
  }

  /** A turn of quail's with one tool call, from its checkpoint to its end. */
  async turn(run: () => void): Promise<Checkpoint> {
    const cp = await this.turnStarts();
    await this.quail(run);
    await this.cps.settle();
    return cp;
  }

  conflicts = async (cp: Checkpoint) => (await this.cps.planRestore(cp)).conflicts.sort();

  /** Rewind to `cp` as the owner does who answers "keep": what was asked about. */
  async rewindKeeping(cp: Checkpoint): Promise<string[]> {
    const { conflicts } = await this.cps.planRestore(cp);
    await this.cps.restore(cp, { keep: conflicts });
    return conflicts.sort();
  }
}

describe("a rewind asks about the owner's words under the name quail gave them", () => {
  it('a file made during one turn and renamed in the next', async () => {
    const p = new Project();
    const first = await p.turnStarts();
    p.write('notes.md', 'mine');
    await p.quail(() => p.write('a.txt', 'a1'));
    await p.cps.settle();
    const second = await p.turn(() => p.move('notes.md', 'ideas.md'));
    expect(await p.conflicts(second)).toEqual([]); // that checkpoint holds the words, so /retry has nothing to ask
    expect(await p.rewindKeeping(first)).toEqual(['ideas.md']);
    expect(p.read('ideas.md')).toBe('mine');
    expect(p.read('a.txt')).toBe('a0');
  });

  it('an edit of a file the checkpoint holds', async () => {
    const p = new Project({ 'notes.md': 'v1' });
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('notes.md', 'mine');
    await p.turn(() => p.move('notes.md', 'ideas.md'));
    expect(await p.rewindKeeping(first)).toEqual(['ideas.md', 'notes.md']);
    expect(p.read('ideas.md')).toBe('mine');
  });

  it('a file changed after the rename, in the same command or later', async () => {
    for (const later of [false, true]) {
      const p = new Project();
      const first = await p.turn(() => p.write('a.txt', 'a1'));
      p.write('notes.md', 'mine');
      await p.turnStarts();
      await p.quail(() => {
        p.move('notes.md', 'ideas.md');
        if (!later) p.sed('ideas.md');
      });
      if (later) await p.quail(() => p.sed('ideas.md'));
      await p.cps.settle();
      expect(await p.rewindKeeping(first)).toEqual(['ideas.md']);
      expect(p.read('ideas.md')).toBe('mine, edited');
    }
  });

  it('a file renamed again in a later turn, also in a session that was opened again', async () => {
    const p = new Project();
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('notes.md', 'mine');
    await p.turn(() => p.move('notes.md', 'ideas.md'));
    await p.turn(() => p.move('ideas.md', 'docs/plan.md'));
    await p.turn(() => p.write('a.txt', 'a3'));
    expect(await p.conflicts(first)).toEqual(['docs/plan.md']);
    const saved = JSON.parse(JSON.stringify(p.cps.list)) as Checkpoint[];
    p.cps = new Checkpoints(p.cwd);
    await p.cps.resume(saved);
    expect(await p.conflicts(p.cps.list[0])).toContain('docs/plan.md');
  });

  it('a file quail copied in one turn and deleted in another', async () => {
    const p = new Project();
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('notes.md', 'mine');
    await p.turn(() => p.write('ideas.md', 'mine'));
    await p.turn(() => rmSync(p.at('notes.md')));
    expect(await p.rewindKeeping(first)).toEqual(['ideas.md']);
    expect(p.read('ideas.md')).toBe('mine');
  });

  it('a file that took the place of one the checkpoint holds', async () => {
    const p = new Project({ 'ideas.md': 'v1' });
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('notes.md', 'mine');
    await p.turn(() => p.move('notes.md', 'ideas.md'));
    expect(await p.rewindKeeping(first)).toEqual(['ideas.md']);
    expect(p.read('ideas.md')).toBe('mine');
  });

  it('a file whose old name the owner used again, or used and freed', async () => {
    for (const freed of [false, true]) {
      const p = new Project({ 'notes.md': 'v1' });
      const first = await p.turn(() => p.move('notes.md', 'ideas.md'));
      p.write('notes.md', 'new');
      if (freed) {
        await p.turn(() => p.write('a.txt', 'a1'));
        rmSync(p.at('notes.md'));
      }
      expect(await p.rewindKeeping(first)).toEqual(['ideas.md', 'notes.md']);
      expect(p.read('ideas.md')).toBe('v1');
      expect(p.read('notes.md')).toBe(freed ? 'MISSING' : 'new');
    }
  });

  it('a file made, renamed and changed within one turn', async () => {
    const p = new Project();
    const first = await p.turnStarts();
    p.write('notes.md', 'mine');
    await p.quail(() => {
      p.move('notes.md', 'ideas.md');
      p.sed('ideas.md');
    });
    await p.cps.settle();
    expect(await p.rewindKeeping(first)).toEqual(['ideas.md']);
    expect(p.read('ideas.md')).toBe('mine, edited');
  });

  it("but not about quail's own files beside it", async () => {
    const p = new Project({ 'old.ts': 'old', 'empty.txt': '' });
    const first = await p.turn(() => p.write('made.ts', 'made by quail'));
    p.write('notes.md', 'mine');
    p.write('mine.txt', '');
    await p.turn(() => {
      p.move('notes.md', 'ideas.md');
      p.move('made.ts', 'lib/made.ts');
      p.move('old.ts', 'lib/old.ts');
      p.write('new.ts', 'new');
      p.write('none.ts', ''); // as empty as the owner's file, and nobody's words
    });
    expect(await p.conflicts(first)).toEqual(['ideas.md', 'mine.txt']);
  });
});

describe('a turn whose checkpoint failed', () => {
  /** Make git run number `n` of the next snapshot fail; answers whether it made that many. */
  async function snapshotFailingAt(p: Project, n: number): Promise<{ cp?: Checkpoint; failed: boolean }> {
    const runner = p.cps as unknown as { git: (...args: unknown[]) => Promise<{ stdout: string }> };
    const git = runner.git.bind(p.cps);
    let runs = 0;
    const spy = vi.spyOn(runner, 'git').mockImplementation(async (...args) => {
      if (++runs === n) throw new Error('timed out');
      return git(...args);
    });
    const cp = await p.cps.snapshot('failing', p.cps.list.length);
    spy.mockRestore();
    return { cp, failed: runs >= n };
  }

  it('leaves what the owner made in it theirs, and what quail made quail’s', async () => {
    const p = new Project();
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('before.md', 'mine');
    expect((await snapshotFailingAt(p, 1)).cp).toBeUndefined();
    p.write('during.md', 'mine');
    await p.quail(() => {
      p.write('a.txt', 'a2');
      p.write('made.md', 'made by quail');
    });
    p.write('after.md', 'mine');
    await p.cps.settle();
    await p.turn(() => p.write('a.txt', 'a3'));
    expect(await p.rewindKeeping(first)).toEqual(['after.md', 'before.md', 'during.md']);
    expect(readdirSync(p.cwd).sort()).toEqual(['a.txt', 'after.md', 'before.md', 'during.md']);
    expect(p.read('a.txt')).toBe('a0');
  });

  it('whichever git command failed', async () => {
    let failed = true;
    for (let n = 1; failed; n++) {
      const p = new Project();
      const first = await p.turn(() => p.write('a.txt', 'a1'));
      const snapshot = await snapshotFailingAt(p, n);
      failed = snapshot.failed;
      p.write('mine.md', 'mine');
      await p.quail(() => p.write('a.txt', 'a2'));
      await p.cps.settle();
      expect(await p.conflicts(first), `git run ${n}`).toEqual(['mine.md']);
    }
  });

  it('and with no record of the turn before either, everything made in it', async () => {
    const p = new Project();
    await p.turn(() => p.write('a.txt', 'a1'));
    const saved = JSON.parse(JSON.stringify(p.cps.list)) as Checkpoint[];
    p.cps = new Checkpoints(p.cwd);
    await p.cps.resume(saved);
    await snapshotFailingAt(p, 1);
    p.write('mine.md', 'mine');
    await p.quail(() => p.write('a.txt', 'a2'));
    await p.cps.settle();
    expect(await p.conflicts(p.cps.list[0])).toContain('mine.md');
  });
});

describe('a rewind asks about an ignored file that quail moved into view and changed in one command', () => {
  const ignored = { '.gitignore': 'notes/\n*.local\n' };

  it('with its whole folder', async () => {
    const p = new Project({ ...ignored, 'notes/d.md': 'mine', 'notes/deep/e.md': 'mine' });
    const first = await p.turn(() => {
      p.move('notes', 'docs');
      p.sed('docs/d.md');
      p.sed('docs/deep/e.md');
      p.write('made.md', 'made by quail');
    });
    expect(await p.rewindKeeping(first)).toEqual(['docs/d.md', 'docs/deep/e.md']);
    expect(p.read('docs/d.md')).toBe('mine, edited');
    expect(p.read('docs/deep/e.md')).toBe('mine, edited');
  });

  it('also when the command made the folder again', async () => {
    const p = new Project({ ...ignored, 'notes/d.md': 'mine' });
    const first = await p.turn(() => {
      p.move('notes', 'docs');
      p.sed('docs/d.md');
      p.write('notes/index.md', 'made by quail');
    });
    expect(await p.conflicts(first)).toEqual(['docs/d.md']);
  });

  it('alone, under its name or another', async () => {
    for (const [from, to] of [
      ['notes/d.md', 'docs/d.md'],
      ['notes/d.md', 'plan.md'],
      ['cfg.local', 'config.json'],
    ]) {
      const p = new Project({ ...ignored, 'notes/d.md': 'mine', 'notes/other.md': 'mine', 'cfg.local': 'mine' });
      const first = await p.turnStarts();
      await p.quail(() => p.write('a.txt', 'a1'));
      await p.quail(() => {
        p.move(from, to);
        p.sed(to);
      });
      await p.cps.settle();
      expect(await p.rewindKeeping(first), `${from} to ${to}`).toEqual([to]);
      expect(p.read(to)).toBe('mine, edited');
    }
  });

  it('one the owner made while the turn ran', async () => {
    const p = new Project({ ...ignored, 'notes/other.md': 'mine' });
    const first = await p.turnStarts();
    p.write('notes/new.md', 'mine');
    await p.quail(() => {
      p.move('notes/new.md', 'new.md');
      p.sed('new.md');
    });
    await p.cps.settle();
    expect(await p.conflicts(first)).toEqual(['new.md']);
  });
});

describe('a rewind asks about an ignored file that quail took away in more than one step', () => {
  it('changed first, and moved into view by a later command or in a later turn', async () => {
    for (const later of [false, true]) {
      const p = new Project({ '.gitignore': 'notes/\n', 'notes/plan.md': 'mine' });
      const first = await p.turnStarts();
      await p.quail(() => p.sed('notes/plan.md'));
      if (later) {
        await p.cps.settle();
        await p.turnStarts();
      }
      await p.quail(() => p.move('notes/plan.md', 'docs/plan.md'));
      await p.cps.settle();
      expect(await p.rewindKeeping(first), later ? 'later turn' : 'same turn').toEqual(['docs/plan.md']);
      expect(p.read('docs/plan.md')).toBe('mine, edited');
    }
  });

  it('copied out first, as it was or changed, and deleted later', async () => {
    for (const text of ['mine', '# Plan\nmine']) {
      const p = new Project({ '.gitignore': 'notes/\n', 'notes/plan.md': 'mine', 'notes/other.md': 'mine too' });
      const first = await p.turnStarts();
      await p.quail(() => p.write('docs/plan.md', text));
      await p.quail(() => p.write('docs/made.md', 'made by quail'));
      await p.quail(() => rmSync(p.at('notes/plan.md')));
      await p.cps.settle();
      expect(await p.rewindKeeping(first)).toEqual(['docs/plan.md']);
      expect(p.read('docs/plan.md')).toBe(text);
    }
  });

  it('moved over a file in view', async () => {
    const p = new Project({ '.gitignore': '*.local.json\n', 'config.local.json': 'mine', 'config.json': 'base' });
    const first = await p.turn(() => p.move('config.local.json', 'config.json'));
    expect(await p.rewindKeeping(first)).toEqual(['config.json']);
    expect(p.read('config.json')).toBe('mine');
  });
});

// The checkpoints hold such a repository by its commit alone.
describe('a rewind asks about a file that quail took out of a git repository in the project', () => {
  const WAYS: [name: string, calls: ((p: Project) => void)[]][] = [
    [
      'moved and changed in one command',
      [
        (p) => {
          p.move('lib/draft.md', 'draft.md');
          p.sed('draft.md');
        },
      ],
    ],
    [
      'changed first, and moved by a later command',
      [(p) => p.sed('lib/draft.md'), (p) => p.move('lib/draft.md', 'draft.md')],
    ],
    [
      'copied first, and deleted later',
      [(p) => p.write('draft.md', `# Draft\n${p.read('lib/draft.md')}`), (p) => rmSync(p.at('lib/draft.md'))],
    ],
  ];

  it.each(WAYS)('%s', async (_, calls) => {
    // Its HEAD may go after the checkpoint, as when the owner makes it anew: nothing takes its files in until the next.
    for (const isBroken of [false, true]) {
      const p = new Project();
      const first = await p.turn(() => {});
      p.repository('lib');
      p.write('lib/draft.md', 'three hours of mine');
      await p.turnStarts();
      if (isBroken) rmSync(p.at('lib/.git/HEAD'));
      for (const call of calls) await p.quail(() => call(p));
      await p.cps.settle();
      expect(await p.rewindKeeping(first), isBroken ? 'broken' : 'whole').toContain('draft.md');
      expect(p.read('draft.md')).toContain('three hours of mine');
    }
  });

  it('and put into a file that the checkpoint holds', async () => {
    const p = new Project({ 'README.md': 'About this project' });
    p.repository('lib');
    p.write('lib/draft.md', 'three hours of mine');
    const first = await p.turnStarts();
    await p.quail(() => {
      p.write('README.md', `About this project\n${p.read('lib/draft.md')}`);
      rmSync(p.at('lib/draft.md'));
    });
    await p.cps.settle();
    expect(await p.rewindKeeping(first)).toEqual(['README.md']);
  });

  // quail looks at a limited number of files before a call, and a repository can have any number.
  it('and as before about an ignored one beside a large repository', async () => {
    const p = new Project({ '.gitignore': 'notes/\n', 'notes/deep/plan.md': 'mine' });
    p.repository('lib');
    for (let i = 0; i < 2100; i++) writeFileSync(p.at(`lib/f${i}`), '');
    const first = await p.turn(() => {
      p.move('notes/deep/plan.md', 'plan.md');
      p.sed('plan.md');
    });
    expect(await p.conflicts(first)).toEqual(['plan.md']);
  });
});

describe('a rewind asks before it puts a file back where the owner filled one in that quail ignored', () => {
  /** Quail sets the project's `.env` aside, ignores the name and, in `made`, writes a new one there. */
  async function envIgnored(made: boolean) {
    const p = new Project({ '.env': 'KEY=' });
    const first = await p.turnStarts();
    await p.quail(() => {
      p.move('.env', '.env.example');
      p.write('.gitignore', '.env\n');
    });
    if (made) await p.quail(() => p.write('.env', 'KEY=made by quail'));
    return { p, first };
  }

  it('and quail then edited', async () => {
    const { p, first } = await envIgnored(false);
    await p.cps.settle();
    p.write('.env', 'KEY=mine');
    await p.turn(() => p.sed('.env'));
    expect(await p.rewindKeeping(first)).toEqual(['.env', '.env.example']);
    expect(p.read('.env')).toBe('KEY=mine, edited');
  });

  it('with a date from before quail made it, as a copy from a backup has', async () => {
    const { p, first } = await envIgnored(true);
    p.write('.env', 'KEY=mine');
    utimesSync(p.at('.env'), 1e9, 1e9);
    await p.quail(() => p.write('a.txt', 'a1'));
    await p.cps.settle();
    expect(await p.rewindKeeping(first)).toEqual(['.env', '.env.example']);
    expect(p.read('.env')).toBe('KEY=mine');
  });
});

describe('everyday work brings no question', () => {
  /** Each thing quail does here as a turn of its own, asked about neither at its end (/retry) nor by a later rewind. */
  const turns: [string, ((p: Project) => void)[]][] = [
    ['a copy that keeps its dates', [(p) => execFileSync('cp', ['-p', p.at('made.css'), p.at('copy.css')])]],
    ['a copy made by a script', [(p) => copyFileSync(p.at('made.css'), p.at('site.css'))]],
    [
      'a copy with the dates of an older file, under a name it freed and ignored',
      [
        (p) => {
          rmSync(p.at('icon.svg'));
          appendFileSync(p.at('.gitignore'), 'icon.svg\n');
        },
        // The Mac's clone keeps both dates, so its last change is later than its creation, and older than the call.
        (p) => execFileSync('cp', [CLONE, p.at('logo.svg'), p.at('icon.svg')]),
      ],
    ],
    [
      'a file made in an ignored folder in one command and moved out in the next',
      [(p) => p.write('tmp/gen.ts', 'gen'), (p) => p.move('tmp/gen.ts', 'gen.ts')],
    ],
    [
      'the same, changed as it is moved',
      [
        (p) => p.write('tmp/gen2.ts', 'gen'),
        (p) => {
          p.move('tmp/gen2.ts', 'gen2.ts');
          p.sed('gen2.ts');
        },
      ],
    ],
    [
      'a new file renamed and added to in one command',
      [
        (p) => p.write('one.ts', 'one'),
        (p) => {
          p.move('one.ts', 'two.ts');
          appendFileSync(p.at('two.ts'), ' // moved');
        },
      ],
    ],
    [
      'files unpacked from an archive made a moment ago',
      [
        (p) => {
          p.write('vendor/v.js', 'v');
          // An archive keeps whole seconds.
          const then = Math.floor(Date.now() / 1000) - 1;
          utimesSync(p.at('vendor/v.js'), then, then);
        },
      ],
    ],
    [
      'generated files that are deleted, ignored and generated again',
      [
        (p) => {
          rmSync(p.at('generated'), { recursive: true });
          appendFileSync(p.at('.gitignore'), 'generated/\n');
        },
        (p) => p.write('generated/api.ts', 'v2'),
        (p) => p.write('generated/api.ts', 'v3'),
      ],
    ],
    ['a file renamed and changed in one command', [(p) => p.move('old.ts', 'new.ts'), (p) => p.sed('new.ts')]],
    ['a file changed in place', [(p) => appendFileSync(p.at('new.ts'), ' // more')]],
    ['a file moved over another', [(p) => p.move('new.ts', 'logo.svg')]],
    [
      'a build that clears its ignored folder, with files from an earlier session in it',
      [
        (p) => {
          rmSync(p.at('reports'), { recursive: true });
          p.write('reports/run-2/log.json', 'run 2');
          p.write('summary.json', 'run 2');
        },
      ],
    ],
  ];

  it('at the end of each turn, or when rewinding past all of them', async () => {
    const p = new Project({
      '.gitignore': 'tmp/\nreports/\n',
      'reports/run-1/log.json': 'run 1',
      'generated/api.ts': 'v1',
      'old.ts': 'old',
      'logo.svg': 'logo',
      'icon.svg': 'icon',
      '.env.local': 'mine',
    });
    appendFileSync(p.at('logo.svg'), ', changed');
    await p.turn(() => p.write('made.css', 'made by quail'));
    for (const [name, calls] of turns) {
      const cp = await p.turnStarts(name);
      for (const call of calls) await p.quail(() => call(p));
      await p.cps.settle();
      expect(await p.conflicts(cp), name).toEqual([]);
    }
    for (const cp of p.cps.list) expect(await p.conflicts(cp), `back to before ${cp.label}`).toEqual([]);
  });

  it('nor does work in a git repository in the project', async () => {
    const p = new Project();
    p.repository('lib');
    const rest = 'const parts = split(input);\nfor (const part of parts) handle(part, options);\n';
    p.write('lib/api.ts', `import { read } from "node:fs";\n${rest}return result;\n`);
    git(p.at('lib'), 'add', '.');
    git(p.at('lib'), 'commit', '-q', '-m', 'api');
    const turns: [name: string, run: () => void][] = [
      // Code has lines that are in many a file.
      ['a new file', () => p.write('made.ts', 'import { read } from "node:fs";\nreturn result;\n')],
      ['lines taken out of a file there', () => p.write('lib/api.ts', rest)],
      ['a file changed there', () => p.sed('lib/a.txt')],
      ['a file made there and moved out', () => p.write('lib/gen.ts', 'gen')],
      ['the same', () => p.move('lib/gen.ts', 'gen.ts')],
      ['a commit there', () => git(p.at('lib'), 'commit', '-q', '-a', '-m', 'by quail')],
      ['another branch there', () => git(p.at('lib'), 'checkout', '-q', '-b', 'next', 'HEAD~1')],
      ['a new file in a folder', () => p.write('src/made.ts', 'made by quail')],
    ];
    for (const [name, run] of turns) {
      const cp = await p.turn(run);
      expect(await p.conflicts(cp), name).toEqual([]);
    }
    for (const cp of p.cps.list) expect(await p.conflicts(cp)).toEqual([]);
  });

  // Its `.git` is a file, and none of the owner's.
  it('nor does a file that quail makes as it turns a submodule into a plain folder', async () => {
    const p = new Project();
    p.repository('lib');
    renameSync(p.at('lib/.git'), join(tempDir('moved-git'), 'lib.git'));
    git(p.cwd, 'init', '-q', '--separate-git-dir', join(tempDir('moved-git'), 'sub.git'), 'lib');
    git(p.at('lib'), 'add', '.');
    git(p.at('lib'), 'commit', '-q', '-m', 'first');
    const cp = await p.turn(() => {
      rmSync(p.at('lib/.git'));
      p.write('made.ts', 'made by quail');
    });
    expect(await p.conflicts(cp)).toEqual([]);
  });

  it('but an edit of the owner’s in a file quail generated does', async () => {
    for (const edit of ['in place', 'by a new file']) {
      const p = new Project({ 'generated/api.ts': 'v1' });
      const cp = await p.turnStarts();
      await p.quail(() => {
        rmSync(p.at('generated'), { recursive: true });
        p.write('.gitignore', 'generated/\n');
      });
      await p.quail(() => p.write('generated/api.ts', 'v2'));
      if (edit === 'in place') p.write('generated/api.ts', 'mine');
      else p.sed('generated/api.ts');
      await p.cps.settle();
      expect(await p.conflicts(cp), edit).toEqual(['generated/api.ts']);
    }
  });

  it('and so does one in a file quail made in an ignored folder, added to and then moved out', async () => {
    const p = new Project({ '.gitignore': 'tmp/\n', 'tmp/other.md': 'mine' });
    const cp = await p.turnStarts();
    await p.quail(() => p.write('tmp/x.md', 'made by quail'));
    p.write('tmp/x.md', 'mine');
    await p.quail(() => appendFileSync(p.at('tmp/x.md'), ', added to'));
    await p.quail(() => p.move('tmp/x.md', 'x.md'));
    await p.cps.settle();
    expect(await p.conflicts(cp)).toEqual(['x.md']);
  });

  it('and so does what the owner saves in an ignored folder between two calls of a subagent', async () => {
    const p = new Project({ '.gitignore': 'tmp/\n' });
    const cp = await p.turnStarts();
    const task = await p.cps.beginTool();
    await p.quail(() => p.write('tmp/x.md', 'made by quail'));
    p.write('tmp/mine.md', 'mine');
    await p.quail(() => p.write('a.txt', 'a1'));
    await p.cps.endTool(task);
    await p.quail(() => {
      p.move('tmp/x.md', 'x.md');
      p.move('tmp/mine.md', 'mine.md');
    });
    await p.cps.settle();
    expect(await p.conflicts(cp)).toEqual(['mine.md']);
  });
});

// The words are the owner's, so quail's record of the turn says that it can't tell whose the file is, not that it is gone.
describe("a rewind asks about a file with the owner's words that quail took from another", () => {
  const WORDS = 'the first thing to do\nthe second thing to do\nthe third thing to do\n';
  const PLACES: [where: string, make: (p: Project) => void][] = [
    ['a git repository in the project', (p) => p.repository('lib')],
    ['an ignored folder', (p) => p.write('.gitignore', 'lib/\n')],
  ];

  /** A turn before the owner copied lib/todo.txt out of `make`'s folder, and the start of the one after that. */
  async function project(make: (p: Project) => void) {
    const p = new Project();
    make(p);
    p.write('lib/todo.txt', WORDS);
    const first = await p.turn(() => p.write('a.txt', 'a1'));
    p.write('docs/todo.txt', WORDS);
    const second = await p.turnStarts();
    await p.quail(() => p.write('lib/todo.txt', 'done\n'));
    return { p, first, second };
  }

  it.each(PLACES)('and which the owner then deleted (%s)', async (_, make) => {
    for (const later of [false, true]) {
      const { p, second } = await project(make);
      await p.cps.settle();
      rmSync(p.at('docs/todo.txt'));
      if (later) await p.turn(() => p.write('a.txt', 'a2'));
      expect(await p.rewindKeeping(second)).toEqual(['docs/todo.txt']);
      expect(p.read('docs/todo.txt')).toBe('MISSING');
    }
  });

  it.each(PLACES)('but not when quail deleted it and the checkpoint has it (%s)', async (_, make) => {
    const { p, second } = await project(make);
    await p.quail(() => rmSync(p.at('docs/todo.txt')));
    await p.cps.settle();
    expect(await p.rewindKeeping(second)).toEqual([]);
    expect(p.read('docs/todo.txt')).toBe(WORDS);
  });

  it.each(PLACES)('and when quail deleted it and the checkpoint is from before it (%s)', async (_, make) => {
    const { p, first } = await project(make);
    await p.quail(() => rmSync(p.at('docs/todo.txt')));
    await p.cps.settle();
    expect(await p.rewindKeeping(first)).toEqual(['docs/todo.txt']);
    expect(p.read('docs/todo.txt')).toBe(WORDS);
  });
});
