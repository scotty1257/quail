import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { activitySummary, callPhase, foldActivity } from '../web/src/activity';
import { FakeOllama } from './fake-ollama';

/**
 * The activity line over what the engine really sends: a chat session on the fake model, its events folded by the
 * shared reducer as a page would hold them, and the same conversation replayed from its saved messages as a
 * reopened one is. Handmade blocks (test/web-activity.test.ts) can miss a shape the engine produces; these cannot.
 */
const fake = new FakeOllama();
beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'activity.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

async function session(mode: Mode) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-activity-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', code: 'small', fast: 'small', heavy: 'small' },
  };
  return createSession({ config, mode, cwd, model: 'small' });
}
const call = (name: string, args: Record<string, unknown> = {}) => ({ function: { name, arguments: args } });

/** Runs the turns and returns the blocks a page holds live, and those of the same conversation reopened. */
async function drive(inputs: string[], stopAfter?: (e: AgentEvent) => boolean, mode: Mode = 'chat') {
  const s = await session(mode);
  let state = EMPTY_TRANSCRIPT;
  let seq = 0;
  const apply = (body: object) => {
    seq += 1;
    state = reduce(state, { seq, ...body } as Frame);
  };
  for (const [i, input] of inputs.entries()) {
    const turnId = `t${i + 1}`;
    apply({ controller: { kind: 'turn.started', turnId, input } });
    const stop = new AbortController();
    for await (const event of s.run(input, { signal: stop.signal, approve: async () => 'yes' })) {
      apply({ event });
      if (stopAfter?.(event)) stop.abort();
    }
    apply({ controller: { kind: 'turn.ended', turnId, outcome: stop.signal.aborted ? 'interrupted' : 'done' } });
  }
  const reopened = replayFrames(s.conversation.view.messages, s.tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT);
  return { live: state.blocks, reopened: reopened.blocks };
}

/** The folded rows in words: a row's kind and the start of its text, and a line's steps and summary. */
const shape = (blocks: Block[]) =>
  foldActivity(blocks).map((row) => {
    if (row.kind !== 'activity') return 'text' in row ? `${row.kind}: ${row.text.slice(0, 24)}` : row.kind;
    const steps = row.steps.map((x) => (x.kind === 'tool' ? x.name : x.kind)).join(',');
    const { text, failed, unrun } = activitySummary(row.steps);
    return `activity[${steps}]: ${[text, failed, unrun].filter(Boolean).join(', ')}`;
  });

describe('a chat turn folded from what the engine sends', () => {
  const PLAN =
    'Here is the full plan for the week.\n\n1. Monday: census.\n2. Tuesday: hedgerows.\n3. Wednesday: report.';

  it('keeps an answer that came with a tool call, when a short closing reply follows', async () => {
    fake.script = [{ content: PLAN, tool_calls: [call('now')] }, { content: 'Noted.' }];
    const { live, reopened } = await drive(['plan my week and note the time']);
    const rows = [
      'user: plan my week and note th',
      'assistant: Here is the full plan fo',
      'activity[now]: Used now',
      'assistant: Noted.',
    ];
    expect(shape(live)).toEqual(rows);
    expect(shape(reopened)).toEqual(rows);
  });

  it('keeps an answer that came with a tool call, when the reply after it was empty', async () => {
    const answer = 'The answer is 42, and here is why: it is the product of six and seven.';
    fake.script = [{ content: answer, tool_calls: [call('now')] }, { content: '' }, { content: '' }];
    const { live, reopened } = await drive(['what is the answer?']);
    expect(shape(live).slice(0, 3)).toEqual([
      'user: what is the answer?',
      'assistant: The answer is 42, and he',
      'activity[now]: Used now',
    ]);
    // The engine says the reply was empty; that notice is the only other row.
    expect(shape(live).slice(3)).toEqual(['notice: small sent an empty repl']);
    expect(shape(reopened).slice(0, 3)).toEqual(shape(live).slice(0, 3));
  });

  it('shows what quail had said when the turn was interrupted during the tool call after it', async () => {
    const aside = 'I found the first half: coveys are up 12%. Let me check the rest.';
    fake.script = [{ content: aside, tool_calls: [call('now')] }, { content: 'The second answer.' }];
    const { live, reopened } = await drive(['census?', 'and then?'], (e) => e.type === 'tool_start');
    expect(shape(live)).toEqual([
      'user: census?',
      'assistant: I found the first half: ',
      'activity[now]: 1 step stopped',
      'user: and then?',
      'assistant: The second answer.',
    ]);
    // Reopened, the engine's interruption marker is a reply of its own; the aside is still shown before it.
    expect(shape(reopened).slice(0, 3)).toEqual(shape(live).slice(0, 3));
    expect(shape(reopened).slice(-2)).toEqual(shape(live).slice(-2));
  });

  it('shows a call quail refused as failed while the turn runs, and the same when reopened (#480)', async () => {
    fake.script = [
      { content: '', tool_calls: [call('calculate', { sum: '6*7' })] },
      { content: '', tool_calls: [call('launch_rocket')] },
      { content: '', tool_calls: [call('calculate', { expression: '6*7' })] },
      { content: 'It is 42.' },
    ];
    const { live, reopened } = await drive(['what is 6*7?']);
    const ends = (blocks: Block[]) =>
      blocks.flatMap((b) => (b.kind === 'tool' && b.state === 'error' ? [[b.name, b.summary, callPhase(b)]] : []));
    const failed = [
      ['calculate', 'bad arguments', 'unrun'],
      ['launch_rocket', 'unknown tool', 'unrun'],
    ];
    expect(ends(live)).toEqual(failed);
    expect(ends(reopened)).toEqual(failed);
    const line = foldActivity(live).find((row) => row.kind === 'activity');
    expect(line?.kind === 'activity' && activitySummary(line.steps)).toMatchObject({ failed: '2 steps failed' });
  });

  it.each([
    ['plan', { steps: ['Count', 'Report'] }],
    ['call_tool', { name: 'plan', arguments: { steps: ['Count', 'Report'] } }],
  ])('has no step for a reply that only planned, with %s (#480)', async (name, args) => {
    fake.script = [{ content: '', tool_calls: [call(name, args)] }, { content: 'Planned.' }];
    const { live } = await drive(['plan it'], undefined, 'code');
    expect(shape(live)).toEqual(['user: plan it', 'plan', 'assistant: Planned.']);
  });

  it('still folds a short aside when the answer follows it', async () => {
    fake.script = [
      { thinking: 'need the time ', tool_calls: [call('now')] },
      { content: 'Let me work it out.', tool_calls: [call('calculate', { expression: '2+2' })] },
      { content: 'It is noon and the sum is 4.' },
    ];
    const { live, reopened } = await drive(['what time and sum?']);
    expect(shape(live)).toEqual([
      'user: what time and sum?',
      'activity[thinking,assistant,now,assistant,calculate]: Used now, used calculate',
      'assistant: It is noon and the sum i',
    ]);
    expect(shape(reopened)).toEqual([
      'user: what time and sum?',
      'activity[now,assistant,calculate]: Used now, used calculate',
      'assistant: It is noon and the sum i',
    ]);
  });
});
