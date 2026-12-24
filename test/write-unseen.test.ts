import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstUnseenLine } from '../src/agent/seen';
import type { ApprovalAnswer, Session } from '../src/agent/session';
import { expandMentions } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { editFileTool } from '../src/tools/edit';
import { FakeOllama } from './fake-ollama';
import { realTempDir, toolCtx } from './helpers';

const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join('');

describe('write_file over a file that is there', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-unseen-')));
    vi.stubEnv('QUAIL_DB', join(process.env.QUAIL_DATA_DIR!, 't.db'));
    await fake.start();
  });
  afterAll(async () => {
    await fake.close();
    vi.unstubAllEnvs();
  });
  beforeEach(() => fake.reset());

  type Call = [name: string, args: Record<string, unknown>];
  const reply = (...calls: Call[]) => ({
    tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })),
  });

  interface TurnOptions {
    /** The name of the file, data.txt unless a test needs another. */
    file?: string;
    prompt?: (cwd: string) => string;
    setup?: (s: Session, cwd: string) => void;
    approve?: (cwd: string) => ApprovalAnswer;
  }

  /**
   * Runs one turn in which the model gives `replies`. Returns the file afterwards, what each call answered, the calls
   * the owner was asked about and the notices.
   */
  async function turn(text: string, replies: ReturnType<typeof reply>[], o: TurnOptions = {}) {
    const { createSession } = await import('../src/modes');
    const cwd = realTempDir('unseen');
    const file = join(cwd, o.file ?? 'data.txt');
    writeFileSync(file, text);
    const config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, start: false },
      grounding: 'off' as const,
      checkpoints: false,
      context: { default: 32_000 },
      checks: { ...DEFAULTS.checks, auto: 'off' as const, lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small', skills: false });
    s.think = false;
    o.setup?.(s, cwd);
    fake.script = [...replies, { content: 'done' }];
    const asked: string[] = [];
    const notices: string[] = [];
    const approve = async (r: { tool: { name: string } }) => {
      asked.push(r.tool.name);
      return o.approve?.(cwd) ?? 'yes';
    };
    for await (const e of s.run(o.prompt?.(cwd) ?? 'go', { signal: new AbortController().signal, approve }))
      if (e.type === 'notice') notices.push(e.text);
    const sent = fake.requests.at(-1)!.messages;
    const answers = sent.filter((m) => m.role === 'tool').map((m) => m.content);
    return { after: readFileSync(file, 'utf8'), answers, asked, notices };
  }

  const read = (args = {}): Call => ['read_file', { path: 'data.txt', ...args }];
  const write = (content: string): Call => ['write_file', { path: 'data.txt', content }];
  const run = (command: string): Call => ['run_command', { command }];

  it('refuses to replace a long line with the part of it that was shown', async () => {
    const json = `[${'1234567,'.repeat(12_500)}0]`;
    const { after, answers } = await turn(json, [reply(read()), reply(write(json.slice(0, 9000)))]);
    expect(after).toBe(json);
    expect(answers[1]).toBe(
      'data.txt already exists, and you have not been shown all of it, so replacing it would lose the rest. Line 1 is too long to show whole (100,003 characters): change it with edit_file or a command.',
    );
  });

  it('refuses after a read of the first lines, and says where to read on', async () => {
    const { after, answers } = await turn(lines(1, 35), [reply(read({ limit: 8 })), reply(write(lines(1, 8)))]);
    expect(after).toBe(lines(1, 35));
    expect(answers[1]).toContain(
      'Read the rest with read_file (offset 9) first, or change only the parts that need it with edit_file.',
    );
  });

  it('shows a short file it refuses to replace, and then lets the same write through', async () => {
    const first = await turn(lines(1, 3), [reply(write('new\n'))]);
    expect(first.after).toBe(lines(1, 3));
    expect(first.answers[0]).toContain('The whole file is:\n    1  line 1\n    2  line 2\n    3  line 3\n');
    expect((await turn(lines(1, 3), [reply(write('new\n')), reply(write('new\n'))])).after).toBe('new\n');
  });

  it('does not count what the same reply read: the write was written before the model saw it', async () => {
    const both = reply(read(), write('blind\n'));
    expect((await turn(lines(1, 35), [both])).after).toBe(lines(1, 35));
    expect(
      (await turn(lines(1, 35), [reply(read({ limit: 8 })), reply(read({ offset: 9 }), write('b\n'))])).after,
    ).toBe(lines(1, 35));
    expect((await turn(lines(1, 35), [both, reply(write('sighted\n'))])).after).toBe('sighted\n');
  });

  it.each([
    ['a deny rule', 'data.txt', (s: Session) => s.settings.rules.deny.push('read_file(data.txt)')],
    ['an ask rule', 'data.txt', (s: Session) => s.settings.rules.ask.push('read_file(data.txt)')],
    [
      'a rule on a link to it',
      'link.txt',
      (s: Session, cwd: string) => {
        symlinkSync('data.txt', join(cwd, 'link.txt'));
        s.settings.rules.deny.push('read_file(link.txt)');
      },
    ],
    ['the egress guard, which counts reading it', '.env', () => {}],
  ])('does not show a file kept back by %s', async (_by, path, setup) => {
    const { after, answers } = await turn('KEY=hunter2\n', [reply(['write_file', { path, content: 'x\n' }])], {
      file: path === '.env' ? path : undefined,
      setup,
    });
    expect(after).toBe('KEY=hunter2\n');
    expect(answers[0]).toContain('Read it with read_file first, or');
    expect(answers[0]).not.toContain('hunter2');
  });

  it('takes the same write again once the rest was read, and stops one sent over and over', async () => {
    const again = await turn(lines(1, 35), [
      reply(write('x\n')),
      reply(write('x\n')),
      reply(read()),
      reply(write('x\n')),
    ]);
    expect(again.after).toBe('x\n');
    const looping = await turn(lines(1, 35), [reply(write('x\n')), reply(write('x\n')), reply(write('x\n'))]);
    expect(looping.after).toBe(lines(1, 35));
    expect(looping.notices).toContain('Stopped a repeated write_file call');
  });

  it.each([7200, 7900])('gets past lines of %i characters by following each answer', async (length) => {
    const text = [1, 2, 3].map((n) => `const a${n} = [${`{x:${n}},`.repeat(length / 6)}];\n`).join('');
    const alone = (line: number) => reply(read({ offset: line, limit: 1 }));
    const tried = await turn(text, [reply(read()), reply(write('x\n'))]);
    expect(tried.answers[1]).toMatch(/Read line (\d) by itself with read_file \(offset \1, limit 1\) first, or/);
    const done = await turn(text, [alone(1), alone(2), alone(3), reply(write('x\n'))]);
    expect(done.after).toBe('x\n');
  });

  it.each([
    ['in one read', [read()]],
    ['in parts', [read({ limit: 8 }), read({ offset: 9 })]],
    ['from a path:line location', [['read_file', { path: 'data.txt:3' }] as Call]],
    ['through another name for the tool', [['Read', { file_path: './data.txt' }] as Call]],
    ['by a command that prints it', [run('cat -n data.txt')]],
    [
      'by a read and an edit since',
      [read(), ['edit_file', { path: 'data.txt', old_string: '7', new_string: '7b' }] as Call],
    ],
  ])('replaces a file it was shown %s', async (_how, shown) => {
    const { after } = await turn(lines(1, 35), [...shown.map((c) => reply(c)), reply(write('new\n'))]);
    expect(after).toBe('new\n');
  });

  it.each([
    ['a command', [run('seq -f "line %g" 1 35')]],
    ['a command that only names it', [run('ls data.txt; seq -f "line %g" 1 35')]],
    ['another file', [run('cp data.txt copy.txt'), ['read_file', { path: 'copy.txt' }] as Call]],
  ])('does not take the lines of %s for a read of the file', async (_whose, shown) => {
    const { after, answers } = await turn(lines(1, 35), [...shown.map((c) => reply(c)), reply(write('new\n'))]);
    expect(answers.join('\n')).toContain('line 35');
    expect(after).toBe(lines(1, 35));
  });

  it('replaces a file the user attached, one it wrote itself, and an empty one', async () => {
    const prompt = (cwd: string) => expandMentions('rewrite @data.txt', cwd, { allow: [], deny: [], ask: [] }).text;
    expect((await turn(lines(1, 35), [reply(write('new\n'))], { prompt })).after).toBe('new\n');
    expect((await turn('', [reply(write(lines(1, 35))), reply(write('new\n'))])).after).toBe('new\n');
  });

  it.each([
    ['not read', lines(1, 35), 'new\n', 'you have not been shown all of it'],
    ['too long to rewrite', lines(1, 60), 'new\n', "Don't rewrite existing files"],
    ['given a placeholder', '', 'a\n// ... rest of the code\n', 'instead of real code'],
    ['not text', 'a\0b', 'new\n', 'looks like a binary file'],
  ])('refuses a file %s without asking the owner first', async (_why, text, content, said) => {
    const { after, answers, asked } = await turn(text, [reply(write(content))]);
    expect(answers[0]).toContain(said);
    expect(asked).toEqual([]);
    expect(after).toBe(text);
  });

  it('still asks about a write it can make, and checks again after the answer', async () => {
    const seen = [reply(read()), reply(write('new\n'))];
    expect((await turn(lines(1, 3), seen)).asked).toEqual(['write_file']);
    const changed = await turn(lines(1, 3), seen, {
      approve: (cwd) => {
        writeFileSync(join(cwd, 'data.txt'), 'changed while you were asked\n');
        return 'yes';
      },
    });
    expect(changed.after).toBe('changed while you were asked\n');
  });
});

describe('firstUnseenLine', () => {
  it('counts lines that repeat, so three seen of five are not all of them', () => {
    expect(firstUnseenLine('x\nx\nx\nx\nx\n', ['1│x\n2│x\n3│x'])).toBe(4);
    expect(firstUnseenLine('x\nx\nx\n', ['1│x\n2│x', '3│x'])).toBeUndefined();
  });

  it('reads past blank lines and Windows line ends', () => {
    expect(firstUnseenLine('a\r\n\r\nb  \r\n', ['1│a\n2│\n3│b'])).toBeUndefined();
    expect(firstUnseenLine('a\n\nb\n', ['1│a'])).toBe(3);
  });
});

describe('edit_file when old_string is not found', () => {
  const miss = async (text: string, old_string = 'not in "a": 1 here', path = 'data.txt') => {
    const cwd = realTempDir('unseen-edit');
    writeFileSync(join(cwd, path), text);
    const r = await editFileTool.run({ path, old_string, new_string: 'x' }, toolCtx(cwd));
    return { cwd, said: typeof r === 'string' ? r : r.output };
  };

  it('offers write_file for a short file, not for one with few but long lines', async () => {
    expect((await miss('{ "a": 1 }\n')).said).toContain('since the file is short, replace it all with write_file');
    const { said } = await miss(`{ "a": 1, "b": "${'x'.repeat(100_000)}" }\n`);
    expect(said).not.toContain('write_file');
    expect(said.length).toBeLessThan(1000);
  });

  it.each(['data.txt', "the owner's data.txt"])(
    'gives a command that prints the text in a long line of %s',
    async (name) => {
      const keys = Array.from({ length: 1000 }, (_, i) => `"key${i}":${i}`).join();
      const text = `{${keys},"port": 8080,${keys}}\n`;
      const { cwd, said } = await miss(text, '"port":8080', name);
      const command = /run_command: (grep .+)$/m.exec(said)?.[1] ?? '';
      expect(execFileSync('sh', ['-c', command], { cwd, encoding: 'utf8' })).toContain('"port": 8080');
    },
  );

  it('still shows the closest lines when the long line is somewhere else in the file', async () => {
    const { said } = await miss(
      `${lines(1, 40)}const port = 8080;\n${'x'.repeat(9000)}\n${lines(41, 80)}`,
      'const port = 80;',
    );
    expect(said).toContain('The closest text in the file is:');
    expect(said).toContain('   41  const port = 8080;');
  });
});
