import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { RequestStat, TurnStats } from '../src/interaction/turnstats';
import { declinedTurns, placeRow, requestSegments, statsView, timeline } from '../web/src/turnfoot';

/*
 * What a finished turn's stats card shows, asked of the pure view: the pill in the answer's row, the bar (or the
 * waterfall for a turn of several requests) that says where the time went, its legend and the metric cells.
 */

const request = (over: Partial<RequestStat> = {}): RequestStat => ({
  backend: 'llama-server',
  ttftMs: 13_230,
  prefillMs: 4610,
  promptTokens: 5723,
  cachedTokens: 0,
  cachedEstimated: false,
  evaluatedTokens: 5723,
  decodeTokens: 182,
  decodeMs: 2800,
  reasoningTokens: 0,
  loadMs: 0,
  reloaded: false,
  wallMs: 16_030,
  draftAccepted: 39,
  draftProposed: 100,
  ...over,
});

/** A hosted API: no prefill of its own (it is filled with time to first token) and no word on its cache. */
const hosted = (over: Partial<RequestStat> = {}): RequestStat =>
  request({
    backend: 'openrouter',
    ttftMs: 900,
    prefillMs: 900,
    promptTokens: 3000,
    evaluatedTokens: 3000,
    cachedEstimated: true,
    decodeTokens: 400,
    decodeMs: 4000,
    wallMs: 4900,
    draftAccepted: undefined,
    draftProposed: undefined,
    ...over,
  });

const turn = (requests: RequestStat[], over: Partial<TurnStats> = {}): TurnStats => ({
  requests,
  outcome: 'done',
  ...over,
});

const texts = <T extends { text: string }>(parts: readonly T[] | undefined) => parts?.map((p) => p.text);
const cell = (view: ReturnType<typeof statsView>, key: string) => view?.metrics.find((m) => m.key === key);

describe('the stats of a one-request turn on llama-server', () => {
  const view = statsView(turn([request()]), 'local/ornith-35b-gguf');

  it('shows the speed and the whole time in the pill, then the toned cache share', () => {
    expect(texts(view?.pill)).toEqual(['65 tok/s', '16.0 s', '0% cached']);
    expect(view?.pill.at(-1)?.tone).toBe('poor');
    expect(view?.pill.some((p) => p.text.includes('⚡'))).toBe(false);
  });

  it('titles the card by where the time went and names the model by its full id', () => {
    expect(view?.title).toBe('Where the 16.0 s went');
    expect(view?.model).toEqual({ id: 'local/ornith-35b-gguf', name: 'Ornith 35B' });
  });

  it('splits the time into waiting, prefill and writing, in order, so the wait before prefill shows', () => {
    const [row] = view?.timeline.rows ?? [];
    expect(view?.timeline.rows).toHaveLength(1);
    expect(row.segments).toEqual([
      { kind: 'wait', ms: 8620 },
      { kind: 'prefill', ms: 4610 },
      { kind: 'write', ms: 2800 },
    ]);
    expect(view?.legend.map((l) => `${l.label} ${l.time}`)).toEqual([
      'Waiting 8.6 s',
      'Prefill 4.6 s',
      'Writing 2.8 s',
    ]);
  });

  it('fills the metric cells it has numbers for', () => {
    expect(view?.metrics.map((m) => [m.label, m.value, m.sub])).toEqual([
      ['First token', '13.2 s', '8.6 s waiting'],
      ['Prefill', '5,723 tok', '1,241 tok/s'],
      ['Output', '182 tok', '65 tok/s · drafts 39%'],
      ['Cache', '0%', undefined],
    ]);
    expect(cell(view, 'cache')?.tone).toBe('poor');
  });

  it('puts loading first and counts reasoning and the time in tools when there are some', () => {
    const loaded = statsView(turn([request({ loadMs: 3100, reasoningTokens: 40 })], { startedAt: 0, endedAt: 21_000 }));
    expect(loaded?.timeline.rows[0].segments.map((s) => [s.kind, s.ms])).toEqual([
      ['load', 3100],
      ['wait', 5520],
      ['prefill', 4610],
      ['write', 2800],
    ]);
    expect(cell(loaded, 'output')?.sub).toBe('65 tok/s · drafts 39% · 40 reasoning');
    expect(cell(loaded, 'load')?.value).toBe('3.1 s');
    expect(cell(loaded, 'total')).toMatchObject({ value: '21.0 s', sub: '5.0 s in tools' });
    expect(texts(loaded?.pill)?.[1]).toBe('21.0 s');
    expect(loaded?.legend[0]).toMatchObject({ kind: 'load', label: 'Loading', time: '3.1 s' });
  });

  it('leaves out a segment too short to see, and the waiting note under a short first token', () => {
    const quick = statsView(turn([request({ ttftMs: 700, prefillMs: 680, wallMs: 3500 })]));
    expect(quick?.timeline.rows[0].segments.map((s) => s.kind)).toEqual(['prefill', 'write']);
    expect(cell(quick, 'ttft')).toEqual({ key: 'ttft', label: 'First token', value: '0.7 s' });
  });

  it('has nothing for a turn with no output', () => {
    expect(statsView(turn([request({ decodeTokens: 0 })]))).toBeUndefined();
  });
});

describe('the stats of a hosted turn', () => {
  const view = statsView(turn([hosted()]), 'openrouter/qwen/qwen3-coder');

  it('counts the whole wait for the first token as waiting, with no prefill it never measured', () => {
    expect(view?.timeline.rows[0].segments).toEqual([
      { kind: 'wait', ms: 900 },
      { kind: 'write', ms: 4000 },
    ]);
    expect(cell(view, 'prefill')).toBeUndefined();
  });

  it('says nothing of a cache it never reported', () => {
    expect(texts(view?.pill)).toEqual(['100 tok/s', '4.9 s']);
    expect(cell(view, 'cache')).toBeUndefined();
  });
});

describe('what a hosted turn cost', () => {
  it('ends the pill, and has a cell in the card', () => {
    const view = statsView(turn([hosted({ costUsd: 0.0042 })]));
    expect(texts(view?.pill)).toEqual(['100 tok/s', '4.9 s', '$0.0042']);
    expect(view?.metrics.at(-1)).toEqual({ key: 'cost', label: 'Cost', value: '$0.0042' });
    expect(view?.timeline.rows[0].cost).toBe('$0.0042');
  });

  it('is summed over the requests, each row of the waterfall with its own', () => {
    const view = statsView(turn([hosted({ costUsd: 0.0031 }), hosted({ costUnknown: true }), hosted({ costUsd: 0 })]));
    expect(texts(view?.pill)?.at(-1)).toBe('at least $0.0031');
    expect(view?.timeline.rows.map((r) => r.cost)).toEqual(['$0.0031', undefined, undefined]);
  });

  it('counts what the turn paid for beside its requests, which the card says apart', () => {
    const spent = [{ on: 'subagents', costUsd: 0.5 } as const, { on: 'dropped', costUsd: 0.1 } as const];
    const view = statsView({ ...turn([hosted({ costUsd: 0.01 })]), spent });
    expect(texts(view?.pill)?.at(-1)).toBe('$0.61');
    expect(cell(view, 'cost')?.value).toBe('$0.61');
    expect(view?.timeline.rows.map((r) => r.cost)).toEqual(['$0.01']);
    expect(view?.spent).toBe('Also $0.60: subagents, dropped replies');
    expect(statsView(turn([hosted({ costUsd: 0.01 })]))).not.toHaveProperty('spent');
  });

  it('is not said when nothing was reported, or for a free model', () => {
    for (const requests of [[hosted()], [hosted({ costUsd: 0 })], [request()]]) {
      const view = statsView(turn(requests));
      expect(view?.pill.map((p) => p.kind)).not.toContain('cost');
      expect(cell(view, 'cost')).toBeUndefined();
    }
  });
});

describe("the stats of a conversation's first turn", () => {
  it('mutes the cache share and drops it from the pill, as there was nothing before to reuse', () => {
    const first = statsView(turn([request()]), undefined, { first: true });
    expect(texts(first?.pill)).toEqual(['65 tok/s', '16.0 s']);
    expect(cell(first, 'cache')).toEqual({ key: 'cache', label: 'Cache', value: '0%', sub: 'first turn' });
  });

  it('gives a later turn the dot in its tone', () => {
    const later = statsView(turn([request({ cachedTokens: 5200 })]));
    expect(later?.pill.at(-1)).toEqual({ kind: 'cache', text: '91% cached', tone: 'good' });
    expect(cell(later, 'cache')).toMatchObject({ value: '91%', tone: 'good' });
  });
});

describe('the waterfall of a turn of several requests', () => {
  const three = (ends: (number | undefined)[]) =>
    turn(
      [
        hosted({ wallMs: 4000, ttftMs: 1000, prefillMs: 1000, decodeMs: 3000, endedAt: ends[0] }),
        hosted({ wallMs: 5000, ttftMs: 1000, prefillMs: 1000, decodeMs: 4000, endedAt: ends[1] }),
        hosted({ wallMs: 6000, ttftMs: 1000, prefillMs: 1000, decodeMs: 5000, endedAt: ends[2] }),
      ],
      { startedAt: 10_000, endedAt: 30_000 },
    );

  it('places each request at its real offset, with the tool time before it', () => {
    const t = timeline(three([14_000, 22_000, 29_500]));
    expect(t.spanMs).toBe(20_000);
    expect(t.rows.map((r) => [r.label, r.startMs, r.ms, r.gapMs, r.duration])).toEqual([
      ['Request 1', 0, 4000, 0, '4.0 s'],
      ['Request 2', 7000, 5000, 3000, '5.0 s'],
      ['Request 3', 13_500, 6000, 1500, '6.0 s'],
    ]);
    expect(placeRow(t.rows[1], t.spanMs)).toEqual({ bar: { left: 35, width: 25 }, gap: { left: 20, width: 15 } });
    expect(placeRow(t.rows[0], t.spanMs)).toEqual({ bar: { left: 0, width: 20 } });
  });

  it('titles, totals and keys the turn', () => {
    const view = statsView(three([14_000, 22_000, 29_500]));
    expect(view?.title).toBe('Where the 20.0 s went · 3 requests');
    expect(cell(view, 'total')).toMatchObject({ value: '20.0 s', sub: '5.0 s in tools' });
    // The gaps' key names them but carries no time: the total cell's "in tools" is that number, and two different
    // ones (gaps between requests against all time outside the model) side by side read as a mistake.
    expect(view?.legend.map((l) => [l.label, l.time].filter(Boolean).join(' '))).toEqual([
      'Waiting 3.0 s',
      'Writing 12.0 s',
      'Tools and approvals',
    ]);
  });

  it('lays the requests back to back when a time is missing', () => {
    const t = timeline(three([14_000, undefined, 29_500]));
    expect(t.rows.map((r) => [r.startMs, r.gapMs])).toEqual([
      [0, 0],
      [4000, 0],
      [9000, 0],
    ]);
    const unstarted = timeline({ ...three([14_000, 22_000, 29_500]), startedAt: undefined, endedAt: undefined });
    // Without the turn's start, the first request's start stands in for it.
    expect(unstarted.rows.map((r) => r.startMs)).toEqual([0, 7000, 13_500]);
    expect(unstarted.spanMs).toBe(19_500);
  });

  it('keeps every bar inside its track', () => {
    // A request that claims to have started before the turn, and one that ends after it.
    const t = timeline(three([12_000, 22_000, 40_000]));
    for (const row of t.rows) {
      const { bar, gap } = placeRow(row, t.spanMs);
      for (const b of [bar, gap ?? bar]) {
        expect(b.left).toBeGreaterThanOrEqual(0);
        expect(b.width).toBeGreaterThanOrEqual(0);
        expect(b.left + b.width).toBeLessThanOrEqual(100);
      }
    }
    expect(t.rows[0].startMs).toBe(0);
  });

  it('gives one request its own segments, in the colours of the one-request bar', () => {
    expect(requestSegments(request({ loadMs: 3100 })).map((s) => s.kind)).toEqual(['load', 'wait', 'prefill', 'write']);
  });
});

describe('the turns that ended on a decline', () => {
  type Approval = Extract<Block, { kind: 'approval' }>;

  const approval = (turnId: string, answer: string): Approval => ({
    id: `${turnId}:1`,
    kind: 'approval',
    turnId,
    decisionId: `d-${turnId}`,
    tool: 'run_command',
    label: 'npm test',
    risk: 'exec',
    choices: ['yes', 'feedback', 'no'],
    answer,
  });

  /** A question from ask_user, whose skip is the answer 'no' and whose typed answer is 'feedback'. */
  const question = (turnId: string, answer: string): Approval => ({
    ...approval(turnId, answer),
    tool: 'ask_user',
    label: 'Which backend?',
    risk: 'safe',
    question: { text: 'Which backend?', options: ['SQLite', 'Postgres'] },
    choices: ['pick', 'feedback', 'no'],
  });

  it('never count a question: a skip or the owner’s own words declines nothing, and the turn keeps its stats', () => {
    expect(declinedTurns([question('t1', 'no')]).size).toBe(0);
    expect(declinedTurns([question('t2', 'feedback')]).size).toBe(0);
    expect(declinedTurns([question('t3', 'pick'), question('t4', 'expired')]).size).toBe(0);
  });

  it('still count an approval declined with a plain no or with a note', () => {
    const blocks = [approval('t1', 'no'), question('t2', 'no'), approval('t3', 'feedback'), approval('t4', 'yes')];
    expect([...declinedTurns(blocks)]).toEqual(['t1', 't3']);
  });
});
