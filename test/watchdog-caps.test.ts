import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lengthStop, stopRemedy } from '../src/agent/salvage';
import { type AgentEvent, decodeCap } from '../src/agent/session';
import { repeatsExactly, Watchdog } from '../src/agent/watchdog';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * The decode cap was 8192 tokens, so a long write_file (a 40k-character file is about 10k tokens) was cut off and
 * its arguments thrown away. The cap is now 32768, and what stops a runaway is the loop detector, which now also
 * reads tool-call arguments as they stream in.
 */

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => {
  llama.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => llama.reset());

async function session(o: { context?: number } = {}) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    local: { ...DEFAULTS.local, start: false },
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
  };
  config.providers = { ...config.providers, fake: { kind: 'llama-server', baseUrl: `${llama.base}/v1` } };
  if (o.context) config.context = { default: o.context };
  setProviders(config.providers);
  return createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-caps-')), model: 'fake/m' });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const chats = () => llama.requests.filter((r) => Array.isArray(r.messages));
const write = (path: string, content: string) => ({
  tool_calls: [{ function: { name: 'write_file', arguments: { path, content } } }],
});

/** Distinct numbered lines of code, `chars` long or a little over. */
function variedCode(chars: number): string {
  let out = '';
  for (let i = 0; out.length < chars; i++) out += `export const value${i} = compute(${i}, 'item-${i}') * ${i % 7};\n`;
  return out;
}

/** `content` streamed as write_file arguments in 4-character deltas (about a token each), as llama-server does. */
function streamArgs(content: string, watch = new Watchdog(0)): Watchdog {
  const args = JSON.stringify({ path: 'x', content });
  for (let i = 0; i < args.length && !watch.tripped; i += 4) watch.progress('', args.slice(i, i + 4));
  watch.stop();
  return watch;
}

const BLOCK = `${'Let me check the file again to make sure the change is right, then write it out and run the tests. '.repeat(2)}\n`;

describe('the loop detector', () => {
  it('sees tool-call arguments', async () => {
    const s = await session();
    llama.script = [{ ...write('loop.txt', BLOCK.repeat(60)), argChunk: 4 }, { content: 'stopped' }];
    const evs = await run(s, 'write loop.txt');
    expect(notices(evs)).toContain('The model started repeating itself — retrying without thinking');
  });

  it('cuts a runaway tool call within about 8,000 characters', () => {
    const watch = streamArgs(BLOCK.repeat(200));
    expect(watch.tripped).toBe('loop');
  });

  it('lets legitimately repetitive files through', () => {
    // Pixel art like web/src/pixel/nest.ts: a grid whose last rows are all see-through.
    const art = Array.from({ length: 40 }, (_, i) =>
      i < 12 ? `  '${'.c'.repeat(12 + i)}${'.'.repeat(24 - i)}',\n` : `  '${'.'.repeat(48)}',\n`,
    );
    // Records sharing long identical fields, like docs/parity/inventory.json.
    const records = JSON.stringify(
      Array.from({ length: 300 }, (_, i) => ({
        id: `config:key${i}`,
        kind: 'config',
        classification: 'not-yet-mapped',
        web: {
          status: 'not-in-browser',
          reason: 'Runs or tunes the local llama-server on the Mac; the cloud engine uses a remote model.',
        },
      })),
      null,
      2,
    );
    // A test table of similar cases.
    const table = Array.from(
      { length: 300 },
      (_, i) => `    ['input-${i}', { ok: true, value: ${i}, tags: ['a', 'b'] }],\n`,
    );
    for (const content of [`export const NEST = [\n${art.join('')}];\n`, records, table.join(''), variedCode(40_000)])
      expect(streamArgs(content).tripped).toBeUndefined();
  });

  /** `reply` streamed as answer text in 4-character deltas; how much of it had arrived when the watchdog cut it. */
  function streamText(reply: string): number | undefined {
    const watch = new Watchdog(0);
    let sent = 0;
    for (; sent < reply.length && !watch.tripped; sent += 4) watch.progress(reply.slice(sent, sent + 4));
    watch.stop();
    return watch.tripped && sent;
  }

  const row = (cell: string, n: number) => `[${Array(n).fill(cell).join(', ')}],\n`;
  const BLANK: [string, string][] = [
    ['an HTML table', `<table>\n${`<tr>${'<td></td>'.repeat(8)}</tr>\n`.repeat(20)}</table>`],
    ['an indented one', '    <tr>\n      <td class="cell"></td>\n      <td class="cell"></td>\n    </tr>\n'.repeat(30)],
    ['a Markdown table', '|   |   |   |   |   |\n'.repeat(60)],
    ['a grid of zeros', `grid = [\n${row('0', 20).repeat(20)}]`],
    ['a grid of None', `board = [\n${row('None', 20).repeat(20)}]`],
    ['a grid of True and False', `board = [\n${row('True, False', 10).repeat(20)}]`],
    ['records full of null', '{"first": null, "last": null, "email": null},\n'.repeat(40)],
    ['blank records', '{ "name": "", "email": "", "phone": "" },\n'.repeat(40)],
    ['a form to print', 'Name: ____________________\n'.repeat(60)],
  ];
  it.each(BLANK)('lets an answer with %s through', (_what, table) => {
    expect(streamText(`Here it is:\n\n${table}\n\nFill it in as you go.`)).toBeUndefined();
  });

  it('keeps such an answer whole, with no retry', async () => {
    const s = await session();
    const answer = `Here is the board:\n\n${row('0', 20).repeat(20)}\nCall print_board to draw it.`;
    llama.script = [{ content: answer }];
    const evs = await run(s, 'a 20 by 20 board of zeros');
    expect(notices(evs)).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: answer });
  });

  it.each([
    ['one sentence', 'I need to check the file again to be sure about what the function returns. '],
    ['a few words', 'Wait, no. '],
    ['talk about code', 'Actually, `foo(bar)` returns `null` when `x < 3`, so I should call `baz()`. '],
    ['a list item', '- **Step 1:** Run `npm test` (see `package.json`)\n'],
    ['a line of code', '    if (value === undefined) return fallback;\n'],
    ['an arrow function', '  items.filter((item) => item.value < limit).map((item) => item.name);\n'],
    ['a sentence without spaces', '我需要再次检查这个文件，以确定函数的确切内容。'],
  ])('still cuts a reply that repeats %s within 1,500 characters', (_what, text) => {
    expect(streamText(text.repeat(2000))).toBeLessThan(1500);
  });

  it.each([
    ['blank rows', '<tr><td></td><td></td></tr>\n'],
    ['zeros', '0, '],
    ['one mark', '!'],
    ['one word', 'None, '],
    ['records full of null', '{"first": null, "last": null, "email": null},\n'],
  ])('cuts a runaway of %s within 8,500 characters', (_what, text) => {
    expect(streamText(text.repeat(9000))).toBeLessThan(8500);
  });

  it.each([
    ['blank rows', (i: number) => `| ${i} |${'   |'.repeat(60)}\n`],
    ['rows of zeros', (i: number) => `[${i}, ${row('0', 100).slice(1)}`],
    ['lines of dashes', (i: number) => `${'-'.repeat(300)}\n${i}\n`],
  ])('cuts a runaway of numbered %s, which never repeats exactly, within 10,500 characters', (_what, line) => {
    expect(streamText(Array.from({ length: 300 }, (_, i) => line(i)).join(''))).toBeLessThan(10_500);
  });

  it('lets a long answer that ends with a wide, numbered, blank table through', () => {
    const table = Array.from({ length: 12 }, (_, i) => `| ${i} |${'   |'.repeat(100)}\n`).join('');
    expect(streamText(`${variedCode(5000)}\n\n${table}\nFill it in as you go.`)).toBeUndefined();
  });

  it('counts exact repetition, not similarity', () => {
    expect(repeatsExactly('ab'.repeat(5000))).toBe(true);
    expect(repeatsExactly(BLOCK.repeat(100))).toBe(true);
    expect(repeatsExactly(BLOCK.repeat(30))).toBe(false); // under 8,000 characters
    expect(repeatsExactly(variedCode(20_000))).toBe(false);
    // A block longer than a quarter of the run doesn't repeat often enough to count.
    expect(repeatsExactly(variedCode(2_500).repeat(4))).toBe(false);
  });
});

describe('the decode cap', () => {
  it('is 32768 tokens by default', () => {
    expect(DEFAULTS.watchdog.maxTokens).toBe(32768);
  });

  it('lets a long, varied tool call through', async () => {
    const s = await session();
    const content = variedCode(40_000);
    llama.script = [{ ...write('big.ts', content), argChunk: 64, honorMaxTokens: true }, { content: 'done' }];
    const evs = await run(s, 'write big.ts');
    expect(chats()[0].max_tokens).toBe(32768);
    expect(readFileSync(join(s.cwd, 'big.ts'), 'utf8')).toBe(content);
    expect(notices(evs).join('\n')).not.toMatch(/repeating|token limit/);
  });

  it("adds llama-server's reasoning budget for the level sent", () => {
    const limits = { requestSec: 300, maxTokens: 32768 };
    expect(decodeCap(limits, 'local/m', 'low')).toBe(32768 + 1024);
    expect(decodeCap(limits, 'local/m', 'medium')).toBe(32768 + 4096);
    expect(decodeCap(limits, 'local/m', 'high')).toBe(32768);
    expect(decodeCap(limits, 'local/m', 'off')).toBe(32768);
    expect(decodeCap(limits, 'local/m')).toBe(32768);
    expect(decodeCap({ ...limits, maxTokens: 0 }, 'local/m', 'medium')).toBe(0);
    expect(decodeCap(limits, 'openrouter/acme/big', 'medium')).toBe(0);
  });

  it("follows the step's thinking, not the session's", async () => {
    const s = await session();
    s.think = 'low';
    llama.script = [write('a.txt', 'hello\n'), { content: 'done' }];
    await run(s, 'write a.txt');
    const [first, second] = chats();
    // The user's message is thought about; the step after a successful tool call goes without thinking.
    expect(first).toMatchObject({ thinking_budget_tokens: 1024, max_tokens: 32768 + 1024 });
    expect(second).not.toHaveProperty('thinking_budget_tokens');
    expect(second.max_tokens).toBe(32768);
  });

  it('still leaves a quarter of a small window for the reply', async () => {
    const s = await session({ context: 32768 });
    expect(s.contextBudget).toBe(32768 - 8192);
  });

  it('keeps 8192 tokens of a large window for the reply, so compaction starts where it did', async () => {
    const s = await session({ context: 131072 });
    expect(s.contextBudget).toBe(131072 - 8192);
  });
});

/** `n` numbered lines, each ending in a newline. */
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');
/** A write_file of 40 lines whose arguments stopped just after line 31 began, with the server's counts. */
const cutWrite = (promptTokens: number, decodeTokens: number) => {
  const raw = JSON.stringify({ path: 'big.txt', content: lines(40) });
  return {
    tool_calls: [{ function: { name: 'write_file', arguments: {} } }],
    cutArguments: raw.slice(0, raw.indexOf('line 31') + 7),
    doneReason: 'length',
    promptTokens,
    decodeTokens,
  };
};
/** Everything the model was sent, as one string: its tool results survive a compaction in the summary request. */
const sent = () => JSON.stringify(chats().map((r) => r.messages));
const ok = { content: 'ok' };

describe('a reply stopped for length', () => {
  it('names the cap when the reply generated that many tokens', () => {
    expect(lengthStop({ promptTokens: 20_000, decodeTokens: 32768 }, 32768, 131072)).toEqual({
      by: 'cap',
      tokens: 32768,
    });
    // Prompt and reply far inside the window: a count a little short of the cap is still the cap.
    expect(lengthStop({ promptTokens: 20_000, decodeTokens: 32700 }, 32768, 131072)).toEqual({
      by: 'cap',
      tokens: 32768,
    });
  });

  it('names the context window when the conversation filled it first', () => {
    expect(lengthStop({ promptTokens: 125_000, decodeTokens: 6_072 }, 32768, 131072)).toEqual({
      by: 'window',
      tokens: 131072,
    });
    expect(lengthStop({ promptTokens: 125_000, decodeTokens: 6_072 }, 0, 131072)).toEqual({
      by: 'window',
      tokens: 131072,
    });
    expect(lengthStop({ promptTokens: 1_000, decodeTokens: 10 }, 0, 131072)).toBeUndefined();
  });

  it('says the window filled, and what helps, when a write_file is salvaged', async () => {
    const s = await session();
    llama.script = [cutWrite(130_000, 1_000), ok, ok, ok];
    const evs = await run(s, 'make big.txt');
    expect(readFileSync(join(s.cwd, 'big.txt'), 'utf8')).toBe(lines(30));
    const notice = notices(evs).find((t) => t.includes('big.txt'));
    expect(notice).toContain(
      "The model's reply filled the 131072-token context window in the middle of writing big.txt",
    );
    expect(notice).toContain('Raise [context] for this model in config.toml if this keeps happening.');
    expect(notice).not.toContain('watchdog.maxTokens');
    expect(sent()).toContain('Your reply filled the 131072-token context window. Lines 1–30 of big.txt were written.');
  });

  it('still names the cap and watchdog.maxTokens when the reply reached it', async () => {
    const s = await session();
    llama.script = [cutWrite(20_000, 32768), ok];
    const evs = await run(s, 'make big.txt');
    const notice = notices(evs).find((t) => t.includes('big.txt'));
    expect(notice).toContain("The model's reply hit the 32768-token limit in the middle of writing big.txt");
    expect(notice).toContain('Raise watchdog.maxTokens');
    expect(sent()).toContain('Your reply hit the 32768-token limit. Lines 1–30 of big.txt were written.');
  });

  it('names /tune for a model whose window it sets', () => {
    const filled = { promptTokens: 30_000, decodeTokens: 2_700 };
    expect(stopRemedy(lengthStop(filled, 0, 32_768, true)!)).toBe(
      "Raise the model's context window with /tune if this keeps happening.",
    );
    expect(stopRemedy(lengthStop(filled, 0, 32_768)!)).toContain('Raise [context]');
  });

  it('says the window filled when a call that cannot be salvaged was cut off', async () => {
    const s = await session();
    llama.script = [
      {
        tool_calls: [{ function: { name: 'edit_file', arguments: {} } }],
        cutArguments: '{"path":"a.txt","old_string":"x',
        doneReason: 'length',
        promptTokens: 130_000,
        decodeTokens: 1_000,
      },
      ok,
      ok,
      ok,
    ];
    const evs = await run(s, 'edit a.txt');
    expect(notices(evs)).toContain(
      "The model's reply filled the 131072-token context window in the middle of a edit_file call, so it wasn't run. Raise [context] for this model in config.toml if this keeps happening.",
    );
    expect(sent()).toContain('your reply filled the 131072-token context window before the arguments were complete');
  });

  it('words an answer cut off by the window and by the cap differently', async () => {
    const full = await session();
    llama.script = [
      { content: 'The answer goes on and', doneReason: 'length', promptTokens: 130_000, decodeTokens: 1_000 },
    ];
    expect(notices(await run(full, 'explain'))).toContain(
      'The answer stopped because the conversation filled the 131072-token context window, and may be cut off. Say "continue" to get the rest, written from a summary of this answer. To keep all of it, raise [context] for this model in config.toml first.',
    );
    const capped = await session();
    llama.script = [
      { content: 'The answer goes on and', doneReason: 'length', promptTokens: 2_000, decodeTokens: 32768 },
    ];
    expect(notices(await run(capped, 'explain'))).toContain(
      'The answer stopped at the 32768-token limit (watchdog.maxTokens in config.toml) and may be cut off. Say "continue" to get the rest.',
    );
  });
});

describe('what the notice of an answer cut off by the window says to do', () => {
  const summary = JSON.stringify({
    task: 'a long list',
    constraints: [],
    decisions: [],
    files: [],
    progress: 'to 599',
  });
  const isSummary = (r: { messages?: { content?: unknown }[] }) =>
    String(r.messages?.at(-1)?.content).includes('[compaction]');
  /** A chat whose answer number `last` fills its 16384-token window; the ones before it are short. */
  async function filledBy(last: number) {
    const s = await session({ context: 16384 });
    const list = Array.from({ length: 600 }, (_, i) => `Point ${i} is ${(i * 7919) % 1000}.`).join(' ');
    let answers = 0;
    llama.responder = (r) => {
      if (isSummary(r)) return { content: summary };
      if (++answers !== last) return { content: 'Done.', promptTokens: 6000, decodeTokens: 10 };
      return { content: list, doneReason: 'length', promptTokens: 8000, decodeTokens: 8384 };
    };
    let evs: AgentEvent[] = [];
    for (let i = 0; i < last; i++) evs = await run(s, `question ${i}: ${'and a few more words '.repeat(200)}`);
    return { s, notice: notices(evs).find((t) => t.startsWith('The answer stopped')) };
  }

  it('leaves /compact out when this answer is the whole conversation: it would find nothing to do', async () => {
    const { s, notice } = await filledBy(1);
    expect(notice).toContain('Say "continue" to get the rest, written from a summary of this answer.');
    expect(notice).not.toContain('/compact');
    expect(await s.compact()).toBe('nothing');
    // The step it names works: the model goes on from the summary.
    const evs = await run(s, 'continue');
    expect(evs.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('')).toBe('Done.');
    const prompt = JSON.stringify(chats().at(-1)!.messages);
    expect(prompt).toContain('conversation_summary');
    expect(prompt).toContain('to 599');
  });

  it('names /compact when there are earlier turns, and it keeps the answer whole for "continue"', async () => {
    const { s, notice } = await filledBy(3);
    expect(notice).toContain('Run /compact, then say "continue" to get the rest');
    expect(await s.compact()).toBe('compacted');
    await run(s, 'continue');
    expect(JSON.stringify(chats().at(-1)!.messages)).toContain('Point 599 is');
  });
});
