import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { EMPTY_TRANSCRIPT, type Frame } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { CUT_CALL_NOTE, INTERRUPTED_NOTE } from '../src/interaction/strip';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

/** An answer cut short, by Esc or by the token limit, while the model wrote a tool call as text (#533). */

const fake = new FakeOllama();
beforeAll(async () => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-cut-db-')), 't.db'));
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(async () => {
  await fake.idle();
  fake.reset();
});

const HALF = '<tool_call>\n{"name": "write_file", "arguments": {"path": "a.txt", "content": "one two';
const EXAMPLE = 'A call looks like this:\n\n```json\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n';
const LIMIT = /^The answer stopped at the \d+-token limit .* Say "continue" to get the rest\.$/;

async function session(checks: Partial<Config['checks']> = {}): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, ...checks },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-cut-')), model: 'small' });
}

/** Runs a turn, stopped once `stopAt` resolves; what it showed, and its notices. */
async function run(s: Session, input: string, stopAt?: Promise<unknown>) {
  const ac = new AbortController();
  void stopAt?.then(() => ac.abort());
  const events: AgentEvent[] = [];
  try {
    for await (const ev of s.run(input, { signal: ac.signal, approve: async () => 'yes' })) events.push(ev);
  } catch (e) {
    if (!ac.signal.aborted) throw e;
  }
  return {
    shown: events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join(''),
    notices: events.flatMap((e) => (e.type === 'notice' ? [e.text] : [])),
  };
}

/** Runs a turn that is stopped once the model has written `text` and goes on writing. */
async function stoppedAfter(s: Session, text: string) {
  const { ToolCallFilter } = await import('../src/llm/toolparse');
  let arrived = '';
  const whole = new Promise<void>((resolve) => {
    const push = ToolCallFilter.prototype.push;
    vi.spyOn(ToolCallFilter.prototype, 'push').mockImplementation(function (
      this: InstanceType<typeof ToolCallFilter>,
      c,
    ) {
      arrived += c;
      if (arrived === text) setTimeout(resolve, 0);
      return push.call(this, c);
    });
  });
  fake.script = [{ first: text, until: new Promise(() => {}) }];
  try {
    return await run(s, 'go', whole);
  } finally {
    vi.restoreAllMocks();
  }
}

const answers = (s: Session) =>
  s.conversation.view.messages.flatMap((m) => (m.role === 'assistant' ? [m.content] : []));

/** The last line of each message that goes to the model when the owner says "continue". */
async function sentNext(s: Session) {
  await run(s, 'continue');
  const sent = fake.requests.at(-1)?.messages.filter((m) => m.role !== 'system') ?? [];
  return sent.map((m) => `${m.role}: ${m.content.split('\n').at(-1)}`);
}

/** What the page shows of the conversation once it is saved and opened again. */
function reopened(s: Session) {
  s.save();
  const messages = store.loadSession(s.id)?.messages ?? [];
  const { blocks } = replayFrames(messages, s.tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT);
  return JSON.stringify(blocks);
}

describe('an answer that the token limit cuts in a call', () => {
  it('keeps the words before it, on screen, saved and in the next request', async () => {
    const s = await session();
    fake.script = [{ content: `I will write it.\n\n${HALF}`, doneReason: 'length' }, { content: 'Done.' }];
    const { shown, notices } = await run(s, 'go');
    expect(shown.trim()).toBe('I will write it.');
    expect(notices).toEqual([expect.stringMatching(LIMIT)]);
    expect(answers(s)).toEqual([`I will write it.\n\n${CUT_CALL_NOTE}`]);
    expect(reopened(s)).toContain('I will write it."');
    expect(reopened(s)).not.toMatch(/tool_call|write_file|\[Cut off/);
    expect(await sentNext(s)).toEqual(['user: go', `assistant: ${CUT_CALL_NOTE}`, 'user: continue']);
  });

  it('says that it stopped when it was nothing but the call, and is not asked for again', async () => {
    const s = await session();
    fake.script = [{ content: HALF, doneReason: 'length' }, { content: 'Done.' }];
    const { shown, notices } = await run(s, 'go');
    expect(shown).toBe('');
    expect(notices).toEqual([expect.stringMatching(LIMIT)]);
    expect(fake.requests.map((r) => r.model)).toEqual(['small']);
    expect(reopened(s)).toContain('Cut off in a tool call');
    // Two messages in the user's role in a row are more than some templates take.
    expect(await sentNext(s)).toEqual(['user: go', `assistant: ${CUT_CALL_NOTE}`, 'user: continue']);
  });

  it('ends the turn, though the words before the call say what the model is about to do', async () => {
    const s = await session({ continueOnAnnounce: true });
    fake.script = [{ content: `Let me write the file.\n\n${HALF}`, doneReason: 'length' }, { content: 'Done.' }];
    expect((await run(s, 'go')).notices).toEqual([expect.stringMatching(LIMIT)]);
    expect(fake.requests).toHaveLength(1);
  });

  it('keeps an example of a call', async () => {
    const s = await session();
    const text = 'It writes `<tool_call>{"name": "read_file"` and then its argu';
    fake.script = [{ content: text, doneReason: 'length' }];
    expect((await run(s, 'go')).shown).toBe(text);
    expect(answers(s)).toEqual([text]);
  });
});

describe('an answer stopped with Esc in a call', () => {
  it('keeps the words before it', async () => {
    const s = await session();
    expect((await stoppedAfter(s, `I will write it.\n\n${HALF}`)).shown.trim()).toBe('I will write it.');
    expect(answers(s)).toEqual([`I will write it.\n\n${INTERRUPTED_NOTE}`]);
  });

  it('says that it was stopped when it was nothing but the call', async () => {
    const s = await session();
    expect((await stoppedAfter(s, HALF)).shown).toBe('');
    expect(answers(s)).toEqual([INTERRUPTED_NOTE]);
  });

  it('keeps an example of a call that had not been shown yet', async () => {
    const s = await session();
    expect((await stoppedAfter(s, EXAMPLE)).shown).toBe(EXAMPLE);
    expect(answers(s)).toEqual([`${EXAMPLE.trim()}\n\n${INTERRUPTED_NOTE}`]);
    expect(reopened(s)).toContain('read_file');
  });
});
