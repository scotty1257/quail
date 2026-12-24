import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { listProjectFiles } from '../src/repo/project';
import { FakeOllama } from './fake-ollama';
import { realTempDir, tempDir } from './helpers';

/**
 * A project below a folder whose .gitignore names it, or names everything, as a home folder kept in git does. Git
 * lists none of its files, so the model was told the folder is empty and got no repo map (#517).
 */
const fake = new FakeOllama();
beforeAll(async () => {
  const data = tempDir('ignored-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  await fake.close();
  vi.unstubAllEnvs();
});
beforeEach(() => fake.reset());

function write(cwd: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
}

const open = (cwd: string) =>
  createSession({
    config: {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, start: false },
      grounding: 'off',
      checkpoints: false,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
    },
    mode: 'code',
    cwd,
    model: 'small',
    skills: false,
  });

async function send(s: ReturnType<typeof open>, text: string) {
  for await (const _ of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' })) {
    // The events don't matter here.
  }
}

/** Everything the model was sent with the last request. */
const lastRequest = () =>
  fake.requests
    .at(-1)!
    .messages.map((m) => m.content)
    .join('\n\n');

describe("a folder that a parent folder's .gitignore covers", () => {
  /** A project in a git repository whose .gitignore holds `ignored`. */
  function inRepo(ignored: string, files: Record<string, string>): string {
    const top = realTempDir('left-out-repo');
    execFileSync('git', ['init', '-q'], { cwd: top });
    write(top, { '.gitignore': ignored });
    const cwd = join(top, 'proj');
    mkdirSync(cwd);
    write(cwd, files);
    return cwd;
  }
  const FILES = { 'src/app.js': 'export function startApp() {}\n', 'node_modules/x/index.js': 'module.exports = 1;\n' };

  it.each([
    ['the folder', 'proj/\n'],
    ['everything', '*\n'],
    ['each file in it', '*.js\n'],
  ])('is still listed and mapped, and the model is told, when it names %s', async (_, ignored) => {
    const cwd = inRepo(ignored, FILES);
    expect(listProjectFiles(cwd)?.paths).toContain('src/app.js');
    const s = open(cwd);
    await send(s, 'first');
    const sent = lastRequest();
    expect(sent).toMatch(
      /## Files\n\(git ignores this folder's files, so git status and git diff don't show changes to them\)\n[^#]*src\/app\.js/,
    );
    expect(sent).toMatch(/## Repo map[^\n]*\n[^#]*startApp/);
    expect(sent).not.toContain('node_modules/x');
    // The list is told once, and a later message names only what changed.
    writeFileSync(join(cwd, 'src', 'new.js'), 'export function more() {}\n');
    await send(s, 'second');
    expect(fake.requests.at(-1)!.messages.at(-1)!.content).toContain('Files changed this session:\n+ src/new.js');
    expect(lastRequest().split('(git ignores')).toHaveLength(2);
  });

  it('is listed too when the .gitignore names a folder further up than the project', () => {
    const app = join(inRepo('proj/\n', { 'app/src/app.js': 'x\n' }), 'app');
    expect(listProjectFiles(app)).toMatchObject({ paths: ['src', 'src/app.js'], ignored: true });
  });

  it('an empty folder is empty, and a repository of its own keeps its own .gitignore', () => {
    const empty = inRepo('*.log\n', {});
    expect(listProjectFiles(empty)).toMatchObject({ paths: [] });
    expect(listProjectFiles(empty)?.ignored).toBeUndefined();

    const own = realTempDir('left-out-own');
    execFileSync('git', ['init', '-q'], { cwd: own });
    write(own, { '.gitignore': '*\n', 'secret.txt': 'x' });
    expect(listProjectFiles(own)?.paths).toEqual([]);
  });

  it('leaves the list of a folder git does not ignore as git gives it', () => {
    const cwd = inRepo('*.log\n', { 'a.ts': 'x\n', 'debug.log': 'x\n' });
    expect(listProjectFiles(cwd)?.paths).toEqual(['a.ts']);
    expect(listProjectFiles(cwd)?.ignored).toBeUndefined();
  });
});
