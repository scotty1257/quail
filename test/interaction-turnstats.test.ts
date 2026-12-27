import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Frame } from '../src/interaction/blocks';
import {
  addRequest,
  addSpending,
  cacheTone,
  EMPTY_TURN_STATS,
  EMPTY_TURN_STATS_STATE,
  foldTurnStats,
  formatRequestRows,
  formatTurnLine,
  type RequestStat,
  requestStat,
  type Spending,
  spentRow,
  summarizeTurn,
  type TurnStats,
  turnLineParts,
} from '../src/interaction/turnstats';
import type { RequestMetrics } from '../src/llm/backend';
import { StatsLine } from '../src/ui/components';
import type { EventFrame } from '../web/src/connection';

/** A local llama-server request: 1,200 prompt tokens evaluated, 340 decoded. */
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

const turnOf = (...ms: RequestMetrics[]): TurnStats =>
  ms.reduce((t, m) => addRequest(t, { metrics: m }), EMPTY_TURN_STATS);

const assistant = (seq: number, m: RequestMetrics, at?: number): Frame => ({
  seq,
  ...(at === undefined ? {} : { at }),
  event: {
    type: 'assistant',
    message: { role: 'assistant', content: 'hi' },
    stats: {
      promptTokens: m.promptTokens,
      evalTokens: m.decodeTokens,
      tokensPerSec: 0,
      seconds: 0,
      metrics: m,
      recoveredCalls: 0,
    },
  },
});

describe('requestStat', () => {
  it('keeps the numbers a turn line and a request row need', () => {
    const r = requestStat({ metrics: metrics({ draftAccepted: 72, draftProposed: 100 }) });
    expect(r).toMatchObject({
      ttftMs: 400,
      prefillMs: 210,
      evaluatedTokens: 1200,
      decodeTokens: 340,
      draftAccepted: 72,
    });
  });

  it('drops draft counts that are not numbers (a loose frame from the wire)', () => {
    const r = requestStat({ metrics: { ...metrics(), draftAccepted: 'x' as unknown as number } });
    expect(r.draftAccepted).toBeUndefined();
  });
});

describe('summarizeTurn', () => {
  it('sums decode over decode time across requests, as /perf does', () => {
    const s = summarizeTurn(
      turnOf(metrics({ decodeTokens: 100, decodeMs: 1000 }), metrics({ decodeTokens: 300, decodeMs: 2000 })),
    );
    expect(s.requests).toBe(2);
    expect(s.outputTokens).toBe(400);
    expect(s.decodeTps).toBeCloseTo(133.33, 1);
  });

  it('takes the first request’s time to first token and sums prefill, cache and model time', () => {
    const s = summarizeTurn(
      turnOf(metrics({ ttftMs: 400 }), metrics({ ttftMs: 900, prefillMs: 90, evaluatedTokens: 300, wallMs: 1700 })),
    );
    expect(s.ttftMs).toBe(400);
    expect(s.prefillMs).toBe(300);
    expect(s.prefillTokens).toBe(1500);
    expect(s.prefillTps).toBeCloseTo(5000);
    expect(s.cacheShare).toBeCloseTo(27_600 / 30_000);
    expect(s.modelMs).toBe(6000);
  });

  it('takes wall time from the turn’s start and end, or from the caller', () => {
    const t = { ...turnOf(metrics()), startedAt: 1000, endedAt: 13_300 };
    expect(summarizeTurn(t).wallMs).toBe(12_300);
    expect(summarizeTurn(t, 5000).wallMs).toBe(5000);
    expect(summarizeTurn(turnOf(metrics())).wallMs).toBeUndefined();
  });

  it('leaves out prefill on a hosted backend, where prefill time is only time to first token', () => {
    const s = summarizeTurn(turnOf(metrics({ backend: 'openrouter', prefillMs: 800, ttftMs: 800 })));
    expect(s.prefillMs).toBeUndefined();
    expect(s.prefillTps).toBeUndefined();
    expect(s.ttftMs).toBe(800);
  });

  it('counts model load time and reasoning tokens', () => {
    const s = summarizeTurn(turnOf(metrics({ loadMs: 4800, reloaded: true, reasoningTokens: 120 }), metrics()));
    expect(s.loadMs).toBe(4800);
    expect(s.reasoningTokens).toBe(120);
  });

  it('gives draft acceptance only when drafts were proposed', () => {
    expect(summarizeTurn(turnOf(metrics())).draftAcceptance).toBeUndefined();
    const s = summarizeTurn(
      turnOf(metrics({ draftAccepted: 30, draftProposed: 50 }), metrics({ draftAccepted: 42, draftProposed: 50 })),
    );
    expect(s.draftAcceptance).toBeCloseTo(0.72);
  });

  it('has no cache share when no request reported its cache (a hosted API estimates zero)', () => {
    const hosted = metrics({ cachedEstimated: true, cachedTokens: 0 });
    const s = summarizeTurn(turnOf(hosted, hosted));
    expect(s.cacheShare).toBeUndefined();
    expect(formatTurnLine(s)).not.toContain('cached');
    expect(summarizeTurn(turnOf(hosted, metrics())).cacheShare).toBeCloseTo(13_800 / 30_000);
    expect(summarizeTurn(turnOf(metrics({ cachedEstimated: true }))).cacheShare).toBeCloseTo(0.92);
  });

  it('has no cache share when the server counted no prompt tokens', () => {
    expect(summarizeTurn(turnOf(metrics({ promptTokens: 0, cachedTokens: 0 }))).cacheShare).toBeUndefined();
  });
});

describe('formatTurnLine', () => {
  it('says tokens, speed, model time, first token, prefill and cache share', () => {
    const line = formatTurnLine(
      summarizeTurn(turnOf(metrics({ decodeTokens: 1234, decodeMs: 14_000, wallMs: 14_500 }))),
    );
    expect(line).toBe('1,234 tokens · 88 tok/s · 14.5s · first token 0.4s · prefill 0.2s · ⚡92% cached');
  });

  it('adds the request count when there is more than one, and the total when it differs by a second or more', () => {
    const t = turnOf(metrics(), metrics(), metrics());
    expect(formatTurnLine(summarizeTurn(t, 13_000))).toBe(
      '1,020 tokens · 87 tok/s · 12.9s · first token 0.4s · prefill 0.6s · ⚡92% cached · 3 requests',
    );
    expect(formatTurnLine(summarizeTurn(t, 14_000))).toContain('· 3 requests · 14.0s total');
  });

  it('says when the model was loaded for the turn', () => {
    expect(formatTurnLine(summarizeTurn(turnOf(metrics({ loadMs: 4800, reloaded: true }))))).toContain('· loaded 4.8s');
  });

  it('has no prefill part on a hosted backend', () => {
    const line = formatTurnLine(summarizeTurn(turnOf(metrics({ prefillMs: 800, ttftMs: 800 }))));
    expect(line).toContain('first token 0.8s');
    expect(line).not.toContain('prefill');
  });

  it('gives no line for a turn with no output tokens', () => {
    expect(formatTurnLine(summarizeTurn(EMPTY_TURN_STATS))).toBeUndefined();
    expect(formatTurnLine(summarizeTurn(turnOf(metrics({ decodeTokens: 0 }))))).toBeUndefined();
    expect(turnLineParts(summarizeTurn(EMPTY_TURN_STATS))).toEqual([]);
  });

  it('names its parts, so a surface can colour the cache share', () => {
    const parts = turnLineParts(summarizeTurn(turnOf(metrics())));
    expect(parts.find((p) => p.kind === 'cache')?.text).toBe('⚡92% cached');
  });

  it('shares one rule for how good a cache share is', () => {
    expect(cacheTone(0.92)).toBe('good');
    expect(cacheTone(0.6)).toBe('fair');
    expect(cacheTone(0.2)).toBe('poor');
  });
});

describe('what a turn cost', () => {
  const paid = (costUsd: unknown, over: Partial<RequestMetrics> = {}) =>
    metrics({ backend: 'openai', costUsd: costUsd as number, ...over });
  const line = (...ms: RequestMetrics[]) => formatTurnLine(summarizeTurn(turnOf(...ms))) ?? '';

  it('ends the line with the sum of its requests', () => {
    expect(line(paid(0.0031), paid(0.0011))).toMatch(/ · 2 requests · \$0\.0042$/);
    expect(turnLineParts(summarizeTurn(turnOf(paid(0.128)))).at(-1)).toEqual({ kind: 'cost', text: '$0.13' });
  });

  it('is "at least" when a hosted request did not say, and not for one on a local model', () => {
    const silent = metrics({ backend: 'openai', costUnknown: true });
    expect(line(paid(0.0042), silent)).toMatch(/ · at least \$0\.0042$/);
    expect(line(paid(0.0042), metrics())).toMatch(/ · 2 requests · \$0\.0042$/);
    expect(line(silent)).not.toContain('$');
  });

  it('is left out for a free model and for one that reported none', () => {
    expect(line(paid(0))).not.toContain('$');
    expect(line(metrics())).not.toContain('$');
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '0.0042', null])('takes %j for no cost', (bad) => {
    expect(requestStat({ metrics: paid(bad) })).not.toHaveProperty('costUsd');
    expect(line(paid(bad), paid(0.0042))).toMatch(/ · \$0\.0042$/);
  });

  it('is given for each request in the breakdown', () => {
    const [first, second, third] = formatRequestRows(turnOf(paid(0.0031), metrics(), paid(0)));
    expect(first).toMatch(/ · \$0\.0031$/);
    expect(second).not.toContain('$');
    expect(third).not.toContain('$');
  });

  it('reaches the page through its frames', () => {
    const frames: Frame[] = [
      { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } } as Frame,
      assistant(2, paid(0.0042)),
    ];
    const s = frames.reduce(foldTurnStats, EMPTY_TURN_STATS_STATE);
    expect(summarizeTurn(s.turns.t1).costUsd).toBe(0.0042);
  });
});

describe('what a turn paid for beside its replies', () => {
  const paid = (costUsd: number) => metrics({ backend: 'openai', costUsd });
  const spent = (t: TurnStats, ...more: Spending[]) => more.reduce(addSpending, t);
  const lineOf = (t: TurnStats) => formatTurnLine(summarizeTurn(t)) ?? '';

  it('is in the line, whose tokens and requests stay those of the replies', () => {
    const t = spent(turnOf(paid(0.01)), { on: 'subagents', costUsd: 0.5 }, { on: 'dropped', costUsd: 0.02 });
    expect(lineOf(t)).toMatch(/^340 tokens .* · \$0\.53$/);
    expect(summarizeTurn(t).requests).toBe(1);
    expect(lineOf(spent(turnOf(metrics()), { on: 'advice', costUsd: 0.02 }))).toMatch(/ · \$0\.02$/);
  });

  it('is one last row of the breakdown, which names what there was, in one order', () => {
    const t = spent(
      turnOf(paid(0.01)),
      { on: 'dropped', costUsd: 0.1 },
      { on: 'subagents', costUsd: 0.2 },
      { on: 'summaries', costUsd: 0.05 },
      { on: 'dropped', costUsd: 0.1 },
      { on: 'memory', costUsd: 0.05 },
      { on: 'pictures', costUsd: 0.04 },
      { on: 'search_decision', costUsd: 0.01 },
      { on: 'advice', costUsd: 0.15 },
    );
    expect(formatRequestRows(t)).toEqual([
      expect.stringMatching(/^#1 .* · \$0\.01$/),
      'also $0.70: subagents, advice, web search decision, pictures, memory, summaries, dropped replies',
    ]);
  });

  it('says what of it is unknown, when the line has a cost', () => {
    const unknown: Spending = { on: 'dropped', costUnknown: true };
    expect(spentRow(spent(turnOf(paid(0.01)), unknown))).toBe('also an unknown amount: dropped replies');
    expect(spentRow(spent(turnOf(paid(0.01)), unknown, { on: 'advice', costUsd: 0.02 }))).toBe(
      'also at least $0.02: advice, dropped replies',
    );
    expect(lineOf(spent(turnOf(paid(0.01)), unknown))).toMatch(/ · at least \$0\.01$/);
    expect(spentRow(spent(turnOf(metrics()), unknown))).toBeUndefined();
  });

  it('has no row when it was nothing, or free', () => {
    expect(spentRow(turnOf(paid(0.01)))).toBeUndefined();
    expect(spentRow(spent(turnOf(paid(0.01)), { on: 'subagents', costUsd: 0 }))).toBeUndefined();
  });

  it('reaches the page through its frames, up to the end of the turn and for that turn alone', () => {
    const event = (seq: number, e: object) => ({ seq, event: { type: 'spent', ...e } }) as Frame;
    const started = { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } } as Frame;
    const ended = { seq: 5, controller: { kind: 'turn.ended', turnId: 't1', outcome: 'done' } } as Frame;
    const s = [
      started,
      event(2, { on: 'subagents', costUsd: 0.5 }),
      assistant(3, paid(0.01)),
      event(4, { on: 'dropped', costUsd: '3', costUnknown: 'yes' }),
      ended,
    ].reduce(foldTurnStats, EMPTY_TURN_STATS_STATE);
    expect(summarizeTurn(s.turns.t1)).toMatchObject({ costUsd: 0.51, outcome: 'done' });
    expect(summarizeTurn(s.turns.t1)).not.toHaveProperty('costUnknown');
    expect(foldTurnStats(s, event(6, { on: 'dropped', costUsd: 1 }))).toBe(s);
  });
});

describe('formatRequestRows', () => {
  it('gives each request its own row', () => {
    const rows = formatRequestRows(
      turnOf(
        metrics({ reasoningTokens: 120, loadMs: 4800, reloaded: true, draftAccepted: 72, draftProposed: 100 }),
        metrics({ ttftMs: 250 }),
      ),
    );
    expect(rows).toEqual([
      '#1  first token 0.40s · prefill 1,200 tok in 0.21s (5,714 tok/s) · 340 tok in 3.9s (87 tok/s) · 120 reasoning · loaded 4.8s · drafts 72% accepted',
      '#2  first token 0.25s · prefill 1,200 tok in 0.21s (5,714 tok/s) · 340 tok in 3.9s (87 tok/s)',
    ]);
  });

  it('says so when a request reported no timing at all', () => {
    const [row] = formatRequestRows(turnOf(metrics({ ttftMs: 0, prefillMs: 0, decodeTokens: 0 })));
    expect(row).toBe('#1  no timing reported');
  });

  it('leaves prefill out of a hosted request', () => {
    const [row] = formatRequestRows(turnOf(metrics({ prefillMs: 800, ttftMs: 800 })));
    expect(row).toBe('#1  first token 0.80s · 340 tok in 3.9s (87 tok/s)');
  });
});

describe('foldTurnStats', () => {
  const started = (seq: number, turnId: string, at?: number): Frame => ({
    seq,
    ...(at === undefined ? {} : { at }),
    controller: { kind: 'turn.started', turnId, input: 'go' },
  });
  const ended = (seq: number, turnId: string, outcome: 'done' | 'interrupted' | 'error', at?: number): Frame => ({
    seq,
    ...(at === undefined ? {} : { at }),
    controller: { kind: 'turn.ended', turnId, outcome },
  });
  const fold = (frames: Frame[]) => frames.reduce(foldTurnStats, EMPTY_TURN_STATS_STATE);

  it('collects a turn’s requests between its start and its end', () => {
    const s = fold([
      started(1, 't1', 1000),
      assistant(2, metrics(), 5000),
      { seq: 3, event: { type: 'tool_start', id: 'a', name: 'read', label: 'x' } },
      assistant(4, metrics(), 9000),
      ended(5, 't1', 'done', 13_300),
    ]);
    const t = s.turns.t1;
    expect(t.requests).toHaveLength(2);
    expect(t).toMatchObject({ startedAt: 1000, endedAt: 13_300, outcome: 'done' });
    expect(summarizeTurn(t).wallMs).toBe(12_300);
    expect(s.current).toBeNull();
  });

  it('records when each request ended, from its assistant frame, so the web can place it in the turn', () => {
    const s = fold([started(1, 't1', 1000), assistant(2, metrics(), 5000), assistant(3, metrics())]);
    expect(s.turns.t1.requests.map((r) => r.endedAt)).toEqual([5000, undefined]);
    expect('endedAt' in s.turns.t1.requests[1]).toBe(false);
  });

  it('ignores an end for a turn that is not the open one', () => {
    const s = fold([started(1, 't1'), ended(2, 't1', 'done', 10), started(3, 't2', 20), assistant(4, metrics())]);
    expect(
      fold([
        started(1, 't1'),
        ended(2, 't1', 'done', 10),
        started(3, 't2', 20),
        assistant(4, metrics()),
        ended(5, 't1', 'error', 99),
      ]),
    ).toEqual(s);
    expect(foldTurnStats(s, ended(5, 't1', 'error', 99))).toBe(s);
    expect(foldTurnStats(s, ended(5, 't2', 'done', 30)).turns.t2).toMatchObject({ endedAt: 30, outcome: 'done' });
  });

  it('keeps each turn apart', () => {
    const s = fold([
      started(1, 't1'),
      assistant(2, metrics()),
      ended(3, 't1', 'done'),
      started(4, 't2'),
      assistant(5, metrics()),
    ]);
    expect(s.turns.t1.requests).toHaveLength(1);
    expect(s.turns.t2.requests).toHaveLength(1);
    expect(s.turns.t2.endedAt).toBeUndefined();
    expect(s.current).toBe('t2');
  });

  it('records an interrupted turn with the requests that finished', () => {
    const s = fold([started(1, 't1'), assistant(2, metrics()), ended(3, 't1', 'interrupted')]);
    expect(s.turns.t1.outcome).toBe('interrupted');
    expect(formatTurnLine(summarizeTurn(s.turns.t1))).toBeDefined();
  });

  it('opens a turn with no requests, which gives no line', () => {
    const s = fold([started(1, 't1'), ended(2, 't1', 'error')]);
    expect(s.turns.t1.requests).toEqual([]);
    expect(formatTurnLine(summarizeTurn(s.turns.t1))).toBeUndefined();
  });

  it('starts over on transcript.reset', () => {
    const s = fold([started(1, 't1'), assistant(2, metrics()), { seq: 3, controller: { kind: 'transcript.reset' } }]);
    expect(s).toEqual(EMPTY_TURN_STATS_STATE);
  });

  it('returns the same object for a frame that changes nothing', () => {
    const s = fold([started(1, 't1'), assistant(2, metrics())]);
    const text: Frame = { seq: 3, event: { type: 'text', text: 'x' } };
    expect(foldTurnStats(s, text)).toBe(s);
    expect(foldTurnStats(EMPTY_TURN_STATS_STATE, assistant(1, metrics()))).toBe(EMPTY_TURN_STATS_STATE);
    expect(foldTurnStats(EMPTY_TURN_STATS_STATE, { seq: 1, controller: { kind: 'transcript.reset' } })).toBe(
      EMPTY_TURN_STATS_STATE,
    );
  });

  it('does not change the state it was given', () => {
    const before = fold([started(1, 't1')]);
    const snapshot = structuredClone(before);
    fold([started(1, 't1'), assistant(2, metrics())]);
    foldTurnStats(before, assistant(2, metrics()));
    expect(before).toEqual(snapshot);
  });

  it('takes the frames the web page receives', () => {
    const frame: EventFrame = {
      kind: 'event',
      sessionId: 's',
      seq: 1,
      at: 5,
      controller: { kind: 'turn.started', turnId: 't1', input: 'go' },
    };
    expect(foldTurnStats(EMPTY_TURN_STATS_STATE, frame).turns.t1.startedAt).toBe(5);
  });
});

describe('StatsLine in the terminal', () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const render = (props: Record<string, unknown>) =>
    plain(renderToString(createElement(StatsLine, props as never), { columns: 400 }));
  const req: readonly RequestStat[] = turnOf(metrics(), metrics()).requests;

  it('puts the model in front of the shared line', () => {
    const out = render({ model: 'ornith', stats: { requests: req }, wallMs: 9000 });
    expect(out.trim()).toBe(
      'ornith · 680 tokens · 87 tok/s · 8.6s · first token 0.4s · prefill 0.4s · ⚡92% cached · 2 requests',
    );
  });

  it('ends with what the answer cost, and each expanded row with its request', () => {
    const paid = turnOf(metrics({ costUsd: 0.0031 }), metrics({ costUsd: 0.0011 }));
    const ends = render({ model: 'openrouter/m', stats: paid, expanded: true })
      .trim()
      .split('\n')
      .map((l) => l.trim().split(' · ').at(-1));
    expect(ends).toEqual(['$0.0042', '$0.0031', '$0.0011']);
  });

  it('shows what else the answer paid for under its requests', () => {
    const stats = addSpending(turnOf(metrics()), { on: 'advice', costUsd: 0.02 });
    const lines = render({ model: 'ornith', stats, expanded: true }).trim().split('\n');
    expect(lines[0]).toMatch(/ · \$0\.02$/);
    expect(lines.at(-1)?.trim()).toBe('also $0.02: advice');
  });

  it('adds a row per request when tool output is expanded', () => {
    const out = render({ model: 'ornith', stats: { requests: req }, expanded: true });
    const lines = out.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1].trim().startsWith('#1  first token 0.40s')).toBe(true);
    expect(lines[2].trim().startsWith('#2  first token')).toBe(true);
  });
});
