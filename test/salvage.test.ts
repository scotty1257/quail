import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { salvageWrite } from '../src/agent/salvage';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { replayedResults } from '../src/interaction/replay';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';
import { stubHome, tempDir } from './helpers';

/** `n` numbered lines, each ending in a newline. */
const lines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${from + i}\n`).join('');

/** The JSON text of `args`, cut just after the first `marker` in it (as a reply that hit its token limit leaves it). */
function cutAfter(args: Record<string, unknown>, marker: string): string {
  const text = JSON.stringify(args);
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`no ${marker} in ${text}`);
  return text.slice(0, at + marker.length);
}

describe('salvageWrite', () => {
  it('keeps a complete path and the content up to its last complete line', () => {
    const raw = cutAfter({ path: 'a.txt', content: lines(30) }, 'line 26');
    expect(salvageWrite(raw)).toEqual({ path: 'a.txt', content: lines(25), lines: 25 });
  });

  it('decodes the JSON escapes', () => {
    const content = `${lines(20)}say "hi"\nback\\slash\ttab\ncafé é\nhalf`;
    // The second é as the \u escape some servers send; the slice cuts the closing quote and brace.
    const raw = JSON.stringify({ path: 'q.txt', content }).replace('café é', 'café \\u00e9').slice(0, -2);
    expect(salvageWrite(raw)).toEqual({
      path: 'q.txt',
      content: `${lines(20)}say "hi"\nback\\slash\ttab\ncafé é\n`,
      lines: 23,
    });
  });

  it('drops an escape the cut went through', () => {
    // Cut between the backslash and the n of line 25's newline: line 25 never ended.
    const raw = cutAfter({ path: 'a.txt', content: lines(30) }, 'line 25\\');
    expect(salvageWrite(raw)).toMatchObject({ content: lines(24), lines: 24 });
  });

  it('drops a \\u escape the cut went through', () => {
    const raw = `${cutAfter({ path: 'a.txt', content: lines(30) }, 'line 22\\n')}caf\\u00`;
    expect(salvageWrite(raw)).toMatchObject({ content: lines(22), lines: 22 });
  });

  it('gives nothing when the path was cut off', () => {
    expect(salvageWrite('{"path":"src/a.t')).toBeUndefined();
    expect(salvageWrite('{"pa')).toBeUndefined();
    expect(salvageWrite('')).toBeUndefined();
  });

  it('gives nothing when the content came first and the path never arrived', () => {
    expect(salvageWrite(cutAfter({ content: lines(30), path: 'a.txt' }, 'line 28'))).toBeUndefined();
  });

  it('takes content that came before the path', () => {
    const raw = `${JSON.stringify({ content: lines(30), path: 'a.txt' }).slice(0, -1)},"app`;
    expect(salvageWrite(raw)).toEqual({ path: 'a.txt', content: lines(30), lines: 30 });
  });

  it('gives nothing for fewer than 20 complete lines', () => {
    expect(salvageWrite(cutAfter({ path: 'a.txt', content: lines(30) }, 'line 20'))).toBeUndefined();
    expect(salvageWrite(cutAfter({ path: 'a.txt', content: lines(30) }, 'line 21'))).toMatchObject({ lines: 20 });
  });

  it('keeps an append that arrived before the content', () => {
    const raw = cutAfter({ path: 'a.txt', append: true, content: lines(30, 101) }, 'line 125');
    expect(salvageWrite(raw)).toEqual({ path: 'a.txt', content: lines(24, 101), lines: 24, append: true });
  });

  it('gives nothing for text that is not a JSON object', () => {
    expect(salvageWrite(`["path","a.txt","content","${lines(30)}`)).toBeUndefined();
    expect(salvageWrite('not json at all')).toBeUndefined();
  });
});

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => llama.close());
beforeEach(() => {
  llama.reset();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});
afterEach(() => vi.unstubAllEnvs());

async function session() {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-salvage-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
  };
  return createSession({ config, mode: 'code', cwd, model: 'fake/m' });
}

async function run(
  s: Awaited<ReturnType<typeof session>>,
  input: string,
  answer: ApprovalAnswer = 'yes',
  asked: ApprovalRequest[] = [],
) {
  const evs: AgentEvent[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return answer;
  };
  for await (const e of s.run(input, { signal: new AbortController().signal, approve })) evs.push(e);
  return evs;
}

const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
type Sent = { messages: { role: string; content: string }[] };
const lastToolResult = () =>
  (llama.requests.at(-1) as Sent).messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '';

/** A reply whose last call is `name`, with its arguments cut off as `raw`. */
const cutReply = (name: string, raw: string) => ({
  tool_calls: [{ function: { name, arguments: {} } }],
  cutArguments: raw,
  doneReason: 'length',
});

const cap = DEFAULTS.watchdog.maxTokens;

describe('a write_file cut off at the token limit', () => {
  it('writes the complete lines that arrived and asks the model to continue', async () => {
    const s = await session();
    llama.script = [
      cutReply('write_file', cutAfter({ path: 'big.txt', content: lines(40) }, 'line 31')),
      { content: 'ok' },
    ];
    const evs = await run(s, 'make big.txt');
    expect(readFileSync(join(s.cwd, 'big.txt'), 'utf8')).toBe(lines(30));
    expect(lastToolResult()).toContain(
      `Your reply hit the ${cap}-token limit. Lines 1–30 of big.txt were written. Continue from line 31 with write_file and append: true.`,
    );
    expect(notices(evs).join('\n')).toMatch(/watchdog\.maxTokens/);
  });

  it('shows the model the salvaged call in its history', async () => {
    const s = await session();
    llama.script = [
      cutReply('write_file', cutAfter({ path: 'big.txt', content: lines(40) }, 'line 31')),
      { content: 'ok' },
    ];
    await run(s, 'make big.txt');
    const assistant = s.conversation.view.messages.find((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect(assistant?.tool_calls?.[0].function.arguments).toEqual({ path: 'big.txt', content: lines(30) });
  });

  it('appends when the cut-off call said append before its content', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'big.txt'), lines(30));
    const raw = cutAfter({ path: 'big.txt', append: true, content: lines(40, 31) }, 'line 61');
    llama.script = [cutReply('write_file', raw), { content: 'ok' }];
    await run(s, 'finish big.txt');
    expect(readFileSync(join(s.cwd, 'big.txt'), 'utf8')).toBe(lines(60));
    expect(lastToolResult()).toContain(`Your reply hit the ${cap}-token limit.`);
    expect(lastToolResult()).toContain('with write_file and append: true');
  });

  it('does not overwrite an existing file when it cannot tell whether the call meant to append', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'big.txt'), lines(30));
    // Schema order puts append after content, so the cut leaves it unknown.
    const raw = cutAfter({ path: 'big.txt', content: lines(40, 31), append: true }, 'line 61');
    llama.script = [cutReply('write_file', raw), { content: 'ok' }];
    const evs = await run(s, 'finish big.txt');
    expect(readFileSync(join(s.cwd, 'big.txt'), 'utf8')).toBe(lines(30));
    expect(lastToolResult()).toContain('This call was cut off');
    expect(lastToolResult()).toContain('append: true');
    expect(notices(evs).join('\n')).toMatch(/watchdog\.maxTokens/);
  });

  it('says the call was cut off when the salvaged write fails', async () => {
    const s = await session();
    const content = `// ... existing code ...\n${lines(40)}`;
    llama.script = [cutReply('write_file', cutAfter({ path: 'big.ts', content }, 'line 31')), { content: 'ok' }];
    await run(s, 'make big.ts');
    expect(existsSync(join(s.cwd, 'big.ts'))).toBe(false);
    expect(lastToolResult()).toContain('placeholder');
    expect(lastToolResult()).toContain(
      `Your reply hit the ${cap}-token limit. Only the first 31 lines of this write_file call arrived.`,
    );
    expect(lastToolResult()).not.toContain('were written');
  });

  it('does not salvage fewer than 20 lines', async () => {
    const s = await session();
    llama.script = [
      cutReply('write_file', cutAfter({ path: 'big.txt', content: lines(40) }, 'line 12')),
      { content: 'ok' },
    ];
    await run(s, 'make big.txt');
    expect(existsSync(join(s.cwd, 'big.txt'))).toBe(false);
    expect(lastToolResult()).toContain('This call was cut off');
  });

  it('keeps the message for a cut-off edit_file', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'old\n');
    const raw = cutAfter({ path: 'a.txt', old_string: 'old', new_string: lines(40) }, 'line 33');
    llama.script = [cutReply('edit_file', raw), { content: 'ok' }];
    await run(s, 'edit a.txt');
    expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('old\n');
    expect(lastToolResult()).toBe(
      `This call was cut off: your reply reached its ${cap}-token limit before the arguments were complete, so it didn't run. Write long content in smaller parts: create the file with the first part, then add the rest with edit_file.`,
    );
    // Reopened, the row says what it said live.
    const { messages } = s.conversation.view;
    const [end] = replayedResults(
      messages,
      messages.findIndex((m) => m.tool_calls?.length),
    );
    expect(end).toEqual({ output: lastToolResult(), isError: true, summary: 'cut off at the token limit' });
  });
});

describe('a salvaged write asks like a plain write', () => {
  it('asks with the same reason for a protected path, and a denied approval writes nothing', async () => {
    const home = tempDir('home');
    stubHome(home);
    const path = join(home, '.gitconfig');

    const plain = await session();
    plain.auto = true;
    const plainAsked: ApprovalRequest[] = [];
    llama.script = [{ tool_calls: [{ function: { name: 'write_file', arguments: { path, content: lines(30) } } }] }];
    await run(plain, 'write it', 'no', plainAsked);
    expect(plainAsked).toHaveLength(1);
    expect(plainAsked[0].reason).toBeTruthy();

    const salvaged = await session();
    salvaged.auto = true;
    const asked: ApprovalRequest[] = [];
    llama.script = [cutReply('write_file', cutAfter({ path, content: lines(40) }, 'line 31')), { content: 'ok' }];
    await run(salvaged, 'write it', 'no', asked);
    expect(asked).toHaveLength(1);
    expect(asked[0].tool.name).toBe('write_file');
    expect(asked[0].reason).toBe(plainAsked[0].reason);
    expect(asked[0].args).toEqual({ path, content: lines(30) });
    expect(existsSync(path)).toBe(false);
  });

  it('asks for a path outside the project, and a declined write with feedback writes nothing', async () => {
    const outside = join(tempDir('outside'), 'notes.txt');
    const s = await session();
    s.auto = true;
    const asked: ApprovalRequest[] = [];
    llama.script = [
      cutReply('write_file', cutAfter({ path: outside, content: lines(40) }, 'line 31')),
      { content: 'ok' },
    ];
    await run(s, 'write it', { feedback: 'not there' }, asked);
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toMatch(/outside the project/);
    expect(existsSync(outside)).toBe(false);
    expect(lastToolResult()).not.toContain('were written');
  });
});
