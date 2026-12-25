import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { firstUnseenLine, knownLines } from '../src/agent/seen';
import type { ApprovalAnswer, Session } from '../src/agent/session';
import { expandMentions, shellRunMessages } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { readFileTool } from '../src/tools/fs';
import type { ToolContext, ToolDef } from '../src/tools/registry';
import { shownOutput } from '../src/util/text';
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
    /** The most tokens of a tool's answer, 4,000 unless a test needs more. */
    maxOutputTokens?: number;
    /** The model's next reply after a tool's answer, once `replies` are used up; undefined ends the turn. */
    next?: (answer: string) => ReturnType<typeof reply> | undefined;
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
      tools: { ...DEFAULTS.tools, maxOutputTokens: o.maxOutputTokens ?? DEFAULTS.tools.maxOutputTokens },
      checks: { ...DEFAULTS.checks, auto: 'off' as const, lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small', skills: false });
    s.think = false;
    o.setup?.(s, cwd);
    fake.script = o.next ? [...replies] : [...replies, { content: 'done' }];
    const asked: string[] = [];
    const notices: string[] = [];
    const approve = async (r: { tool: { name: string } }) => {
      asked.push(r.tool.name);
      return o.approve?.(cwd) ?? 'yes';
    };
    for await (const e of s.run(o.prompt?.(cwd) ?? 'go', { signal: new AbortController().signal, approve }))
      if (e.type === 'notice') notices.push(e.text);
      else if (e.type === 'tool_end' && o.next && !fake.script.length)
        fake.script = [o.next(e.result.output) ?? { content: 'done' }];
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

  const edit = (old_string: string, new_string: string): Call => [
    'edit_file',
    { path: 'data.txt', old_string, new_string },
  ];
  const zeros = (n: number) => '0,0\n'.repeat(n);
  /** Takes lines out of data.txt; `sed -i` is spelled differently on macOS and Linux. */
  const cutLines = (range: string) => `sed ${range}d data.txt > cut.txt && mv cut.txt data.txt`;

  it.each([
    ['the lines read', 35, [read({ limit: 16 })]],
    ['the same lines read twice', 35, [read({ limit: 18 }), read({ limit: 18 })]],
    ['a peek and the same lines again', 35, [run('head -n 17 data.txt'), run('head -n 18 data.txt')]],
    ['rows added with edit_file and shown in its answer', 25, [read({ limit: 16 }), edit('t,v', `t,v\n${zeros(12)}`)]],
    [
      'rows that an edit further up moved',
      25,
      [read({ limit: 13 }), edit('t,v', `t,v\n${'1,1\n'.repeat(11)}1,1`), read({ offset: 14, limit: 12 })],
    ],
    ['rows that an edit took out', 55, [read({ limit: 21 }), edit(`t,v\n${zeros(20)}`, 't,v\n')]],
    ['rows from before a command took some out', 50, [read({ limit: 36 }), run(cutLines('2,15'))]],
  ])('refuses to write back %s in a file whose lines repeat, however often it tries', async (_what, length, shown) => {
    const tries = [1, 2, 3].map((n) => reply(write(`t,v\n${zeros(12)}try ${n}\n`)));
    const { after, answers } = await turn(`t,v\n${zeros(length - 1)}`, [...shown.map((c) => reply(c)), ...tries]);
    for (const answer of answers.slice(-3)) expect(answer).toContain('you have not been shown all of it');
    expect(after).not.toContain('try');
  });

  it('counts what an edit in the same reply moved, though its answer was not read yet', async () => {
    const { after } = await turn(`t,v\n${zeros(34)}`, [
      reply(read({ limit: 21 })),
      reply(edit(`t,v\n${zeros(20)}`, 't,v\n'), write('t,v\n')),
    ]);
    expect(after).toBe(`t,v\n${zeros(14)}`);
  });

  it('does not say which lines of a secret file the model has right', async () => {
    const secret = (content: string): Call => ['write_file', { path: '.env', content }];
    // The command doesn't name the file, so all that quail knows is that the model wrote its first line.
    const { answers } = await turn(
      '',
      [reply(secret('A=1\n')), reply(run('echo B=2 | tee -a .en?')), reply(secret('x'))],
      {
        file: '.env',
      },
    );
    expect(answers[2]).toContain('Read it with read_file first, or');
  });

  it('shows a short file it refuses to replace, and then lets the same write through', async () => {
    const first = await turn(lines(1, 3), [reply(write('new\n'))]);
    expect(first.after).toBe(lines(1, 3));
    expect(first.answers[0]).toContain('The whole file is:\n    1  line 1\n    2  line 2\n    3  line 3\n');
    expect((await turn(lines(1, 3), [reply(write('new\n')), reply(write('new\n'))])).after).toBe('new\n');
  });

  it('says so when a file it did not read holds just what it writes, and lets it write something else then', async () => {
    const { after, answers } = await turn(lines(1, 35), [reply(write(lines(1, 35))), reply(write('new\n'))]);
    expect(answers[0]).toContain('data.txt already has exactly this content');
    expect(after).toBe('new\n');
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

  /** Sends the same write until it goes through, reading what each refusal says to read. Returns the calls it took. */
  async function followingEachAnswer(text: string) {
    const answers: string[] = [];
    const { after } = await turn(text, [reply(write('x\n'))], {
      next: (answer) => {
        answers.push(answer);
        if (answer.startsWith('Wrote ') || answers.length > 20) return;
        if (!answer.includes('already exists')) return reply(write('x\n'));
        const part = /with read_file(?: \(offset (\d+)(?:, limit (\d+))?\))? first/.exec(answer);
        return part ? reply(read({ offset: Number(part[1] ?? 1), limit: Number(part[2] ?? 400) })) : undefined;
      },
    });
    return { after, answers };
  }

  it.each([
    [38, 500],
    [38, 700],
    [3, 7900],
  ])('gets past %i lines of %i characters by doing what each answer says', async (count, length) => {
    const { after, answers } = await followingEachAnswer(`${'x'.repeat(length)}\n`.repeat(count));
    expect(after).toBe('x\n');
    expect(answers.length).toBeLessThan(12);
  });

  it('shows every line of a file where a terminal title runs over a line end, and then lets it be replaced', async () => {
    const { after, answers } = await followingEachAnswer(`${lines(1, 30)}\x1b]0;my\nown title\x07\n${lines(33, 38)}`);
    expect(after).toBe('x\n');
    expect(answers).toHaveLength(3);
    expect(answers[1]).toContain('32│own title');
  });

  it.each([
    [
      'that is too big for the context',
      `${'x'.repeat(3900)}\n`.repeat(38),
      'It is too long to show whole (148,238 char',
    ],
    [
      'with a line that is too long further down',
      `a\n${'x'.repeat(20_000)}\n`,
      'Line 2 is too long to show whole (20,000 char',
    ],
    ['with carriage returns inside its lines', 'a\rb\nc\n', 'It has carriage returns inside its lines'],
  ])('offers only an edit for a file %s, which no read will show whole', async (_what, text, said) => {
    const { after, answers } = await followingEachAnswer(text);
    expect(after).toBe(text);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain(said);
    expect(answers[0]).toMatch(/: change it with edit_file or a command\.$/);
  });

  it.each([
    ['in one read', [read()]],
    ['in parts', [read({ limit: 8 }), read({ offset: 9 })]],
    ['from a path:line location', [['read_file', { path: 'data.txt:3' }] as Call]],
    ['through another name for the tool', [['Read', { file_path: './data.txt' }] as Call]],
    ['by a command that prints it', [run('cat -n data.txt')]],
    [
      'by commands that print its parts',
      [run('head -n 8 data.txt'), run("sed -n '9,20p' data.txt"), run('tail -n +21 data.txt')],
    ],
    [
      'by a read and an edit since',
      [read(), ['edit_file', { path: 'data.txt', old_string: '7', new_string: '7b' }] as Call],
    ],
  ])('replaces a file it was shown %s', async (_how, shown) => {
    const { after } = await turn(lines(1, 35), [...shown.map((c) => reply(c)), reply(write('new\n'))]);
    expect(after).toBe('new\n');
  });

  // The parts start on an indented line, on a blank one, and on both.
  const code = `  if (a) {\n${lines(2, 12)}\n\n    b();\n${lines(16, 34)}  }\n`;

  it.each([
    ['cat', ['cat data.txt']],
    ['its parts', ["sed -n '1,12p' data.txt", 'tail -n +13 data.txt']],
    ['cat -n', ['cat -n data.txt']],
  ])(
    'replaces a file it was shown by %s, whichever spaces and blank lines a part starts with',
    async (_how, commands) => {
      expect((await turn(code, [...commands.map((c) => reply(run(c))), reply(write('new\n'))])).after).toBe('new\n');
      // The owner's own `!` runs, as the terminal adds them.
      const setup = (s: Session, cwd: string) => {
        for (const command of commands) {
          const output = shownOutput(execFileSync('sh', ['-c', command], { cwd, encoding: 'utf8' }));
          s.conversation.apply({ kind: 'append', messages: shellRunMessages(command, output, 0) });
        }
      };
      expect((await turn(code, [reply(write('new\n'))], { setup })).after).toBe('new\n');
    },
  );

  it('sends a long file again when a command since may have changed it, and then lets it be replaced', async () => {
    const text = Array.from({ length: 35 }, (_, i) => `${i} ${'abc def '.repeat(38)}\n`).join('');
    const calls = [read(), run('cp data.txt backup-of-data.txt'), write('new\n'), read(), write('new\n')];
    const { after, answers } = await turn(
      text,
      calls.map((c) => reply(c)),
    );
    expect(answers[2]).toContain('Read it with read_file first');
    expect(answers[3]).toContain('34 abc def');
    expect(after).toBe('new\n');
  });

  it.each([
    ['whose answer is cut in the middle', 120, [[read()], [read()]], 12_000],
    ['read twice in one reply', 35, [[read(), read()]], 4000],
  ])('points back to the copy above for a long file %s', async (_which, count, replies, maxOutputTokens) => {
    const text = Array.from({ length: count }, (_, i) => `${i} ${'abc def '.repeat(38)}\n`).join('');
    const { answers } = await turn(
      text,
      replies.map((calls) => reply(...calls)),
      { maxOutputTokens },
    );
    expect(answers[1]).toContain('is unchanged since you last read it');
    expect(answers[1].length).toBeLessThan(300);
  });

  const cutOut = { path: 'data.txt', old_string: `t,v\n${zeros(20)}`, new_string: 't,v\n' };

  it.each<[string, Call, Record<string, unknown>]>([
    ['the text of an edit', edit('t,v', 't,w'), cutOut],
    ['the file of an edit', ['edit_file', { path: 'other.txt', old_string: 'x', new_string: 'y' }], cutOut],
    ['a command', run('cp other.txt more.txt'), { command: cutLines('2,21') }],
  ])('goes by what the owner made of %s before it ran', async (_what, call, change) => {
    const { after } = await turn(
      `t,v\n${zeros(34)}`,
      [read({ limit: 21 }), call, write('t,v\n')].map((c) => reply(c)),
      {
        setup: (_s, cwd) => writeFileSync(join(cwd, 'other.txt'), 'x\n'),
        approve: () => ({ edit: change }),
      },
    );
    expect(after).toBe(`t,v\n${zeros(14)}`);
  });

  it('does not take the end of a long output for the start of the file', async () => {
    const text = `${'x'.repeat(500)}\n`.repeat(39);
    const setup = (s: Session) =>
      s.conversation.apply({ kind: 'append', messages: shellRunMessages('cat data.txt', text.trimEnd(), 0) });
    expect((await turn(text, [reply(write('new\n'))], { setup })).after).toBe(text);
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

  it('does not count lines of an attached file that were left out for the model', async () => {
    const attached = (text: string) => `rewrite it\n\n<file path="data.txt">\n${text}</file>`;
    const cut = `${lines(1, 5)}[… left out …]\n${lines(31, 35)}`;
    const setup = (s: Session) =>
      s.conversation.apply({
        kind: 'append',
        messages: [
          {
            role: 'user',
            kind: 'owner',
            content: attached(lines(1, 35)),
            sentTo: { small: { content: attached(cut) } },
          },
          { role: 'assistant', content: 'ok' },
        ],
      });
    const { after, answers } = await turn(lines(1, 35), [reply(write('new\n'))], { setup });
    expect(after).toBe(lines(1, 35));
    expect(answers[0]).toContain('you have not been shown all of it');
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
        writeFileSync(join(cwd, 'data.txt'), 'my own words\n');
        return 'yes';
      },
    });
    expect(changed.after).toBe('my own words\n');
    expect(changed.answers.join('\n')).not.toContain('my own words');
  });
});

describe('firstUnseenLine', () => {
  const known = (...lines: string[]) => new Map(lines.map((line, k) => [k + 1, line]));

  it('goes by the number of a line, so three known of five that are the same are not all of them', () => {
    expect(firstUnseenLine('x\nx\nx\nx\nx\n', known('x', 'x', 'x'))).toBe(4);
    expect(firstUnseenLine('x\nx\nx\n', known('x', 'x', 'x'))).toBeUndefined();
    expect(firstUnseenLine('y\nx\n', known('x', 'y'))).toBe(1);
  });

  it('reads past blank lines, Windows line ends and spaces at the end of a line', () => {
    expect(firstUnseenLine('a\r\n\r\nb  \r\n', known('a', '', 'b'))).toBeUndefined();
    expect(firstUnseenLine('a\n\nb\n', known('a'))).toBe(3);
  });
});

/** A small repeatable source of random numbers (mulberry32): whole numbers from 0 up to, not including, `n`. */
function randomFrom(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe('a file of few different lines, read, edited, appended to and written at random', () => {
  /** A line of the file as this test follows it: `shown` once the model was given this very line, or wrote it. */
  interface Row {
    text: string;
    shown: boolean;
  }

  /** Runs one conversation. Returns how many writes went through, and any that lost a line the model never saw. */
  async function converse(seed: number) {
    const random = randomFrom(seed);
    const cwd = realTempDir('unseen-random');
    const file = join(cwd, 'data.txt');
    const row = (shown: boolean): Row => ({ text: ['0,0', '0,0', '1,0', '  0,0', ''][random(5)], shown });
    const some = (most: number, shown: boolean) => Array.from({ length: 1 + random(most) }, () => row(shown));
    const textOf = (rows: Row[]) => rows.map((r) => `${r.text}\n`).join('');
    let rows = some(38, false);
    writeFileSync(file, textOf(rows));

    const messages: StoredMessage[] = [];
    const ctx: ToolContext = {
      ...toolCtx(cwd),
      readBlocked: () => false,
      firstUnseenLine: (abs, text) => firstUnseenLine(text, knownLines(abs, messages, cwd, new Map())),
    };
    /** Marks the lines an answer shows by their numbers, which were right when it was given. */
    const markShown = (answer: string, at: Row[]) => {
      for (const [, n] of answer.matchAll(/^ *(\d+)(?:│| {2})/gm))
        if (at[Number(n) - 1]) at[Number(n) - 1].shown = true;
    };
    const lost: string[] = [];
    let written = 0;
    for (let step = 0; step < 14; step++) {
      // Up to three calls in a reply: none of them has seen what the others answered.
      const calls = Array.from({ length: 1 + (random(4) ? 0 : random(3)) }, () => {
        const from = random(rows.length);
        const picked = rows.slice(from, from + 1 + random(12));
        const kind = random(10);
        const path = 'data.txt';
        if (kind < 4) return { tool: readFileTool, args: { path, offset: 1 + from, limit: 1 + random(30) } };
        if (kind < 7)
          return { tool: editFileTool, args: { path, old_string: textOf(picked), new_string: textOf(some(6, true)) } };
        if (kind < 8) return { tool: writeFileTool, args: { path, content: textOf(some(4, true)), append: true } };
        return { tool: writeFileTool, args: { path, content: textOf(some(20, true)) } };
      });
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: calls.map(({ tool, args }) => ({ function: { name: tool.name, arguments: args } })),
      });
      const answered: [string, Row[]][] = [];
      for (const { tool, args } of calls) {
        const before = readFileSync(file, 'utf8');
        const result = await (tool as ToolDef).run(args as never, ctx);
        const answer = typeof result === 'string' ? result : result.output;
        messages.push({ role: 'tool', tool_name: tool.name, content: answer });
        const mine = (text = '') =>
          text
            .split('\n')
            .slice(0, -1)
            .map((line) => ({ text: line, shown: true }));
        const given = args as { content?: string; old_string?: string; new_string?: string };
        if (answer.startsWith('Wrote ')) {
          written++;
          if (rows.some((r) => r.text.trim() && !r.shown)) lost.push(`seed ${seed}, step ${step}: ${before}`);
          rows = mine(given.content);
        } else if (answer.includes('already has exactly')) rows = mine(given.content);
        else if (answer.startsWith('Appended ')) rows = [...rows, ...mine(given.content)];
        else if (answer.startsWith('Edited ')) {
          const old = mine(given.old_string).map((r) => r.text.trim());
          const at = rows.findIndex((_, i) => old.every((line, k) => rows[i + k]?.text.trim() === line));
          const exact = before.indexOf(given.old_string ?? '');
          const first = exact < 0 ? at : before.slice(0, exact).split('\n').length - 1;
          const now = readFileSync(file, 'utf8').split('\n').slice(0, -1);
          const added = now.length - rows.length + old.length;
          const changed = now.slice(first, first + added).map((text) => ({ text, shown: true }));
          rows = [...rows.slice(0, first), ...changed, ...rows.slice(first + old.length)];
        }
        expect(textOf(rows)).toBe(readFileSync(file, 'utf8'));
        answered.push([answer, rows]);
      }
      for (const [answer, at] of answered) markShown(answer, at);
      if (!rows.length) break;
    }
    return { written, lost };
  }

  it('is never replaced while it holds a line the model was not shown', async () => {
    const runs = [];
    for (let seed = 1; seed <= 40; seed++) runs.push(await converse(seed));
    expect(runs.flatMap((r) => r.lost)).toEqual([]);
    // Refusing every write would pass the line above.
    expect(runs.reduce((n, r) => n + r.written, 0)).toBeGreaterThan(20);
  }, 30_000);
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
