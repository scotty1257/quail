import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { firstUnseenLine } from '../src/agent/seen';
import { expandMentions } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { editFileTool } from '../src/tools/edit';
import { FakeOllama } from './fake-ollama';
import { realTempDir, toolCtx } from './helpers';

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

  const call = (name: string, args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name, arguments: args } }],
  });

  /** Runs one turn in which the model makes `calls`; returns the file afterwards and what each call answered. */
  async function turn(text: string, calls: ReturnType<typeof call>[], prompt = (_cwd: string) => 'go') {
    const { createSession } = await import('../src/modes');
    const cwd = realTempDir('unseen');
    writeFileSync(join(cwd, 'data.txt'), text);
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
    fake.script = [...calls, { content: 'done' }];
    for await (const _ of s.run(prompt(cwd), { signal: new AbortController().signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
    const sent = fake.requests.at(-1)!.messages;
    const answers = sent.filter((m) => m.role === 'tool').map((m) => m.content);
    return { after: readFileSync(join(cwd, 'data.txt'), 'utf8'), answers };
  }

  const read = (args = {}) => call('read_file', { path: 'data.txt', ...args });
  const write = (content: string) => call('write_file', { path: 'data.txt', content });
  const lines = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join('');

  it('refuses to replace a long line with the part of it that was shown', async () => {
    const json = `[${'1234567,'.repeat(12_500)}0]`;
    const { after, answers } = await turn(json, [read(), write(json.slice(0, 9000))]);
    expect(after).toBe(json);
    expect(answers[1]).toBe(
      'data.txt already exists, and you have not been shown all of it, so replacing it would lose the rest. Line 1 is too long to show whole (100,003 characters): change it with edit_file or a command.',
    );
  });

  it('refuses after a read of the first lines, and says where to read on', async () => {
    const { after, answers } = await turn(lines(1, 20), [read({ limit: 8 }), write(lines(1, 8))]);
    expect(after).toBe(lines(1, 20));
    expect(answers[1]).toContain(
      'Read the rest with read_file (offset 9) first, or change only the parts that need it with edit_file.',
    );
  });

  it('refuses when nothing of it was shown', async () => {
    const { after, answers } = await turn(lines(1, 3), [write('new\n')]);
    expect(after).toBe(lines(1, 3));
    expect(answers[0]).toContain('Read it with read_file first, or');
  });

  it.each([
    ['in one read', [read()]],
    ['in parts', [read({ limit: 8 }), read({ offset: 9 })]],
    ['by a command', [call('run_command', { command: 'cat data.txt' })]],
    [
      'by a read and an edit since',
      [read(), call('edit_file', { path: 'data.txt', old_string: '7', new_string: '7b' })],
    ],
  ])('replaces a file it was shown %s', async (_how, shown) => {
    const { after } = await turn(lines(1, 16), [...shown, write('new\n')]);
    expect(after).toBe('new\n');
  });

  it('replaces a file the user attached, one it wrote itself, and an empty one', async () => {
    const attached = (cwd: string) => expandMentions('rewrite @data.txt', cwd, { allow: [], deny: [], ask: [] }).text;
    expect((await turn(lines(1, 5), [write('new\n')], attached)).after).toBe('new\n');
    expect((await turn('', [write('first\nsecond\n'), write('new\n')])).after).toBe('new\n');
  });
});

describe('firstUnseenLine', () => {
  const tool = (content: string): StoredMessage => ({ role: 'tool', content });

  it('counts lines that repeat, so three seen of five are not all of them', () => {
    expect(firstUnseenLine('x\nx\nx\nx\nx\n', [tool('1│x\n2│x\n3│x')])).toBe(4);
    expect(firstUnseenLine('x\nx\nx\n', [tool('1│x\n2│x'), tool('3│x')])).toBeUndefined();
  });

  it('reads past blank lines and Windows line ends', () => {
    expect(firstUnseenLine('a\r\n\r\nb  \r\n', [tool('1│a\n2│\n3│b')])).toBeUndefined();
    expect(firstUnseenLine('a\n\nb\n', [tool('1│a')])).toBe(3);
  });
});

describe('edit_file when old_string is not found', () => {
  const miss = async (text: string) => {
    const cwd = realTempDir('unseen-edit');
    writeFileSync(join(cwd, 'data.txt'), text);
    const r = await editFileTool.run(
      { path: 'data.txt', old_string: 'not in "a": 1 here', new_string: 'x' },
      toolCtx(cwd),
    );
    return typeof r === 'string' ? r : r.output;
  };

  it('offers write_file for a short file, not for one with few but long lines', async () => {
    expect(await miss('{ "a": 1 }\n')).toContain('since the file is short, replace it all with write_file');
    const long = await miss(`{ "a": 1, "b": "${'x'.repeat(100_000)}" }\n`);
    expect(long).not.toContain('write_file');
    expect(long.length).toBeLessThan(1000);
    expect(long).toContain('Find the exact text with grep');
  });
});
