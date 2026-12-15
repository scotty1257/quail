import { describe, expect, it } from 'vitest';
import { formatTurnLine, summarizeTurn } from '../src/interaction/turnstats';
import type { RequestMetrics } from '../src/llm/backend';
import { applyFrame, type ConversationState, emptyConversation } from '../web/src/store';

/*
 * The page's store keeps each turn's stats beside its transcript, folded from the same frames, so the line under a
 * finished answer says what the terminal's does. A replay of the hub's buffered frames (a reconnect) brings the stats
 * back; a conversation rebuilt from saved messages carries no request stats, so its older turns have none.
 */

type Frame = Parameters<typeof applyFrame>[1];

const metrics = (over: Partial<RequestMetrics> = {}): RequestMetrics => ({
  backend: 'llama-server',
  promptTokens: 15_000,
  cachedTokens: 13_800,
  cachedEstimated: false,
  evaluatedTokens: 1200,
  prefillMs: 210,
  decodeTokens: 340,
  decodeMs: 3900,
  reasoningTokens: 0,
  loadMs: 0,
  reloaded: false,
  wallMs: 4300,
  ttftMs: 400,
  ...over,
});

const frame = (seq: number, body: Record<string, unknown>, at = 1_000_000 + seq * 1000): Frame =>
  ({ kind: 'event', sessionId: 's', seq, at, ...body }) as unknown as Frame;

const started = (seq: number, turnId: string) =>
  frame(seq, { controller: { kind: 'turn.started', turnId, input: 'hello' } });
const ended = (seq: number, turnId: string, outcome = 'done') =>
  frame(seq, { controller: { kind: 'turn.ended', turnId, outcome } });
const assistant = (seq: number, m: RequestMetrics = metrics()) =>
  frame(seq, {
    event: {
      type: 'assistant',
      message: { role: 'assistant', content: 'hi' },
      stats: { promptTokens: 0, evalTokens: 0, tokensPerSec: 0, seconds: 0, metrics: m, recoveredCalls: 0 },
    },
  });
const statusModel = (seq: number, model: string) =>
  frame(seq, { controller: { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model } });

const fold = (frames: Frame[], from: ConversationState = emptyConversation()) =>
  frames.reduce((s, f) => applyFrame(s, f, 0), from);

/** Two turns: the first makes two requests, the second one. */
const conversation = (): Frame[] => [
  statusModel(1, 'ornith-35b'),
  started(2, 't1'),
  assistant(3),
  assistant(4, metrics({ ttftMs: 300 })),
  ended(5, 't1'),
  started(6, 't2'),
  assistant(7),
];

describe('the turn stats in the store', () => {
  it('starts empty', () => {
    expect(emptyConversation().stats.turns).toEqual({});
    expect(emptyConversation().turnModels).toEqual({});
  });

  it("folds each turn's requests, and closes a turn when it ends", () => {
    const s = fold(conversation());
    expect(s.stats.turns.t1.requests).toHaveLength(2);
    expect(s.stats.turns.t1.outcome).toBe('done');
    expect(s.stats.turns.t1.endedAt).toBe(1_005_000);
    expect(s.stats.turns.t2.requests).toHaveLength(1);
    expect(s.stats.turns.t2.outcome).toBeUndefined();
    expect(s.stats.current).toBe('t2');
    expect(formatTurnLine(summarizeTurn(s.stats.turns.t1))).toContain('680 tokens');
  });

  it('records the model a finished turn used, from the status line when it ended', () => {
    const s = fold([...conversation(), statusModel(8, 'qwen-9b'), ended(9, 't2')]);
    expect(s.turnModels).toEqual({ t1: 'ornith-35b', t2: 'qwen-9b' });
  });

  it('records no model for a turn that made no request, which has no line to lead', () => {
    const s = fold([statusModel(1, 'ornith-35b'), started(2, 't1'), ended(3, 't1')]);
    expect(s.turnModels).toEqual({});
  });

  it('has no request stats for a conversation rebuilt from saved messages, which carry none', () => {
    const rebuilt = fold([started(1, 'saved-1'), ended(2, 'saved-1')]);
    expect(rebuilt.stats.turns['saved-1'].requests).toEqual([]);
  });

  it('ignores a repeated frame after a reconnect', () => {
    const s = fold(conversation());
    expect(applyFrame(s, assistant(4), 0)).toBe(s);
    expect(applyFrame(s, assistant(7), 0).stats.turns.t2.requests).toHaveLength(1);
  });

  it("fills the same way from a replay of the hub's buffered frames, whose numbering starts partway", () => {
    const live = fold(conversation());
    const replay = conversation().map((f) => ({ ...f, seq: f.seq + 40 }));
    const reloaded = fold(replay);
    expect(reloaded.stats).toEqual(live.stats);
    expect(reloaded.turnModels).toEqual(live.turnModels);
  });

  it('starts over on transcript.reset, as the transcript does, and refills from the rebuild', () => {
    const s = fold([...conversation(), frame(8, { controller: { kind: 'transcript.reset' } })]);
    expect(s.stats.turns).toEqual({});
    expect(s.turnModels).toEqual({});
    const rebuilt = fold([started(9, 't1'), assistant(10), ended(11, 't1')], s);
    expect(rebuilt.stats.turns.t1.requests).toHaveLength(1);
    expect(rebuilt.turnModels).toEqual({ t1: 'ornith-35b' });
  });
});
