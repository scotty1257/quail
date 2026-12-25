import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { undoLast } from '../src/tools/edit';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/** What becomes of a change the owner allows after they saved the same file while its question was open (#540). */
const fake = new FakeOllama();
beforeAll(async () => {
  const data = realTempDir('saved-asked-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let project: string;
let file: string;
beforeEach(() => {
  fake.reset();
  const home = realTempDir('saved-asked-home');
  stubHome(home);
  project = join(home, 'proj');
  file = join(project, 'a.txt');
  mkdirSync(project);
  writeFileSync(file, 'one\ntwo\nthree\n');
});
afterEach(() => vi.restoreAllMocks());

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const READ = call('read_file', { path: 'a.txt' });
const EDIT = call('edit_file', { path: 'a.txt', old_string: 'two', new_string: 'TWO' });
const WRITE = call('write_file', { path: 'a.txt', content: 'by quail\n' });
const now = () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
const save = (text: string) => () => writeFileSync(file, text);

async function session(over: Partial<Config> = {}): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
    ...over,
  };
  return createSession({ config, mode: 'code', cwd: project, model: 'small' });
}

/** Runs `script`, doing `meanwhile` while the question is open: how often it asked, and what the two were told. */
async function turn(script: Reply[], meanwhile: () => void, answer: ApprovalAnswer = 'yes', s?: Session) {
  const on = s ?? (await session());
  fake.script = [...script, { content: 'done' }];
  let asked = 0;
  const notices: string[] = [];
  const approve = async () => {
    asked++;
    meanwhile();
    return answer;
  };
  for await (const ev of on.run('go', { signal: new AbortController().signal, approve, interactive: true }))
    if (ev.type === 'notice') notices.push(ev.text);
  const told = String(on.conversation.view.messages.findLast((m) => m.role === 'tool')?.content);
  return { asked, told, notices: notices.join('\n'), undo: () => undoLast(on.id) };
}

describe('a file saved while the question about it is open', () => {
  it.each([
    ['write_file', [READ, WRITE], save('mine\n'), 'mine\n'],
    [
      'write_file that adds to it',
      [call('write_file', { path: 'a.txt', content: 'x\n', append: true })],
      save('mine\n'),
      'mine\n',
    ],
    ['write_file of a file deleted since', [READ, WRITE], () => unlinkSync(file), undefined],
    ['edit_file whose words are gone', [EDIT], save('one\nzwei\n'), 'one\nzwei\n'],
    ['edit_file of a line changed since', [EDIT], save('one\ntwo and more\n'), 'one\ntwo and more\n'],
    ['edit_file of a file deleted since', [EDIT], () => unlinkSync(file), undefined],
  ])('%s leaves it as it was saved, and tells the model and the owner why', async (_, script, meanwhile, left) => {
    const { asked, told, notices, undo } = await turn(script, meanwhile);
    expect(asked).toBe(1);
    expect(now()).toBe(left);
    expect(told).toContain('a.txt');
    expect(told).toContain('while the user was asked');
    expect(told).toMatch(left === undefined ? /gone/ : /Read it again/);
    expect(notices).toMatch(/^Nothing was written: a\.txt .* while quail was asking you\. The model was told/m);
    expect(await undo()).toBeUndefined();
  });

  it('is named on one line, as its name is written', async () => {
    const name = '❤️ a\u202Eb\nc.txt';
    file = join(project, name);
    for (const meanwhile of [save('mine\n'), () => unlinkSync(file)]) {
      save('one\n')();
      const { notices } = await turn([call('write_file', { path: name, content: 'x\n', append: true })], meanwhile);
      expect(notices).toMatch(/^Nothing was written: ❤️ a\\u202eb\\nc\.txt (changed|was deleted) while/);
    }
  });

  it('write_file does not replace a file made while it asked to create one', async () => {
    unlinkSync(file);
    const { told } = await turn([WRITE], save('mine\n'));
    expect(now()).toBe('mine\n');
    expect(told).toContain('Read it again');
  });

  it.each([
    ['write_file', [READ, WRITE]],
    ['edit_file', [EDIT]],
  ])('%s counts a link that leads to another file by then', async (_, script) => {
    const [first, second] = [join(project, 'first.txt'), join(project, 'second.txt')];
    renameSync(file, first);
    symlinkSync(first, file);
    writeFileSync(second, 'two\nmine\n');
    const { told, notices } = await turn(script, () => {
      unlinkSync(file);
      symlinkSync(second, file);
    });
    expect([readFileSync(first, 'utf8'), now()]).toEqual(['one\ntwo\nthree\n', 'two\nmine\n']);
    expect(told).toContain('while the user was asked');
    expect(notices).toContain('Nothing was written: a.txt changed while quail was asking you.');
  });

  it('counts a save that puts a file in the place of the link it was asked about', async () => {
    const first = join(project, 'first.txt');
    renameSync(file, first);
    symlinkSync(first, file);
    await turn([READ, WRITE], () => {
      writeFileSync(join(project, 'new'), 'mine\n');
      renameSync(join(project, 'new'), file);
    });
    expect([readFileSync(first, 'utf8'), now()]).toEqual(['one\ntwo\nthree\n', 'mine\n']);
  });

  it('a file saved again with the same bytes is no change', async () => {
    const { notices } = await turn([READ, WRITE], save('one\ntwo\nthree\n'));
    expect(now()).toBe('by quail\n');
    expect(notices).not.toContain('Nothing was written');
  });

  it('edit_file still makes the change it showed when another part was saved', async () => {
    const { notices } = await turn([EDIT], save('zero\none\ntwo\nthree and a bit\n'));
    expect(now()).toBe('zero\none\nTWO\nthree and a bit\n');
    expect(notices).not.toContain('Nothing was written');
  });

  it('counts for a call the owner changed as they allowed it too', async () => {
    await turn([READ, WRITE], save('mine\n'), { edit: { content: 'as I want it\n' } });
    expect(now()).toBe('mine\n');
    save('one\ntwo\nthree\n')();
    await turn([READ, WRITE], () => {}, { edit: { content: 'as I want it\n' } });
    expect(now()).toBe('as I want it\n');
    save('one\ntwo\nthree\n')();
    await turn([EDIT], () => {}, { edit: { new_string: 'zwei' } });
    expect(now()).toBe('one\nzwei\nthree\n');
  });

  it('"always" answers for the calls after it, which ask nothing', async () => {
    const s = await session();
    const { asked } = await turn(
      [READ, WRITE, READ, call('write_file', { path: 'a.txt', content: 'x\n' })],
      () => {},
      'always',
      s,
    );
    expect([asked, now()]).toEqual([1, 'x\n']);
  });
});
