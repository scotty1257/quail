import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerName, DecisionBroker } from '../src/engine/broker';

const DEADLINE = 1000;

afterEach(() => {
  vi.useRealTimers();
});

/** Answers with ticks that no question takes, whatever it offered. */
const BAD_PICKS: unknown[] = [
  { picks: { options: [] } },
  { picks: { options: [], words: 'bigger fonts' } },
  { picks: { options: [1, 1] } },
  { picks: { options: [2, 1, 2] } },
  { picks: { options: [0] } },
  { picks: { options: [1, -1] } },
  { picks: { options: [1.5] } },
  { picks: { options: ['1'] } },
  { picks: { options: [1, '2'] } },
  { picks: { options: [Number.NaN] } },
  { picks: { options: [2 ** 53] } },
  { picks: { options: [null] } },
  { picks: { options: [[1]] } },
  { picks: { options: new Array(1) } },
  { picks: { options: 1 } },
  { picks: { options: '1' } },
  { picks: { options: { 0: 1, length: 1 } } },
  { picks: { options: null } },
  { picks: { words: 'bigger fonts' } },
  { picks: { options: [1], words: 7 } },
  { picks: { options: [1], words: null } },
  { picks: { options: [1], words: ['x'] } },
  { picks: { options: [1], extra: true } },
  { picks: { options: [1], words: 'x', pick: 1 } },
  { picks: {} },
  { picks: [1] },
  { picks: 1 },
  { picks: null },
  { picks: new Map([['options', [1]]]) },
  { picks: { options: [1] }, words: 'x' },
  { picks: { options: [1] }, pick: 1 },
  { picks: { options: [1] }, feedback: 'x' },
];

describe('answerName', () => {
  it('names the plain answers by themselves', () => {
    for (const name of ['yes', 'always', 'project', 'no']) {
      expect(answerName(name)).toBe(name);
    }
  });

  it('names a feedback object by its key, and an edit object by its key', () => {
    expect(answerName({ feedback: 'use a shorter name' })).toBe('feedback');
    expect(answerName({ edit: { command: 'ls' } })).toBe('edit');
  });

  it('names a pick object by its key when it holds a whole option number from 1 up, and nothing else', () => {
    expect(answerName({ pick: 1 })).toBe('pick');
    expect(answerName({ pick: 6 })).toBe('pick');
    const junk: unknown[] = [
      { pick: 0 },
      { pick: -1 },
      { pick: 1.5 },
      { pick: '1' },
      { pick: Number.NaN },
      { pick: Number.POSITIVE_INFINITY },
      { pick: 2 ** 53 },
      { pick: null },
      { pick: [1] },
      { pick: { n: 1 } },
      { pick: true },
      { pick: 1, feedback: 'x' },
      { pick: 1, edit: {} },
    ];
    for (const value of junk) {
      expect(answerName(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('names a picks object by its key when it holds a list of different option numbers, and words at most', () => {
    expect(answerName({ picks: { options: [1] } })).toBe('picks');
    expect(answerName({ picks: { options: [3, 1] } })).toBe('picks');
    expect(answerName({ picks: { options: [2], words: 'bigger fonts' } })).toBe('picks');
    for (const value of BAD_PICKS) expect(answerName(value), JSON.stringify(value)).toBeUndefined();
  });

  it('rejects anything that is not a well-formed answer', () => {
    const junk: unknown[] = [
      'maybe',
      'Yes',
      '',
      1,
      null,
      undefined,
      true,
      [],
      ['yes'],
      {},
      { feedback: 1 },
      { feedback: null },
      { edit: 'x' },
      { edit: null },
      { edit: [] },
      { edit: new Map() },
      { feedback: 'a', edit: {} },
      { yes: true },
    ];
    for (const value of junk) {
      expect(answerName(value), JSON.stringify(value)).toBeUndefined();
    }
  });
});

describe('DecisionBroker', () => {
  it('resolves a valid offered answer with exactly that value', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.answer('s1', decisionId, 'yes')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('yes');
  });

  it('resolves an answer with a copy of the object, not the caller object', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['feedback', 'edit'] });
    const feedback = { feedback: 'try again' };
    const edit = { edit: { command: 'ls' } };
    broker.answer('s1', decisionId, feedback);
    feedback.feedback = 'changed later';
    expect(await answer).toEqual({ feedback: 'try again' });
    expect(await answer).not.toBe(feedback);

    const second = broker.open({ sessionId: 's1', turnId: 't1', offered: ['feedback', 'edit'] });
    broker.answer('s1', second.decisionId, edit);
    edit.edit.command = 'rm -rf /';
    expect(await second.answer).toEqual({ edit: { command: 'ls' } });
    expect(await second.answer).not.toBe(edit);
  });

  it('answers an unknown decision id as stale', () => {
    const broker = new DecisionBroker();
    broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    const result = broker.answer('s1', 'no-such-id', 'yes');
    expect(result).toMatchObject({ ok: false, code: 'stale' });
  });

  it('answers another session’s decision id as stale and leaves it pending for its own session', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.answer('s2', decisionId, 'yes')).toMatchObject({ ok: false, code: 'stale' });
    expect(broker.pending('s1')).toEqual([decisionId]);
    expect(broker.answer('s1', decisionId, 'yes')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('yes');
  });

  it('rejects a malformed answer as invalid and keeps the decision pending', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.answer('s1', decisionId, { feedback: 1 })).toMatchObject({ ok: false, code: 'invalid' });
    expect(broker.pending('s1')).toEqual([decisionId]);
    expect(broker.answer('s1', decisionId, 'no')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('no');
  });

  it('rejects an answer that was not offered as invalid and keeps the decision pending', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'feedback', 'no'] });
    expect(broker.answer('s1', decisionId, 'always')).toMatchObject({ ok: false, code: 'invalid' });
    expect(broker.answer('s1', decisionId, 'project')).toMatchObject({ ok: false, code: 'invalid' });
    expect(broker.answer('s1', decisionId, { edit: { command: 'rm -rf /' } })).toMatchObject({
      ok: false,
      code: 'invalid',
    });
    expect(broker.pending('s1')).toEqual([decisionId]);
    expect(broker.answer('s1', decisionId, { feedback: 'ok' })).toEqual({ ok: true });
    await expect(answer).resolves.toEqual({ feedback: 'ok' });
  });

  describe('a question (ask_user)', () => {
    const QUESTION = { sessionId: 's1', turnId: 't1', offered: ['pick', 'feedback', 'no'], picks: 3 } as const;

    it('settles with the pick when it names one of the options', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(QUESTION);
      expect(broker.answer('s1', decisionId, { pick: 2 })).toEqual({ ok: true });
      await expect(answer).resolves.toEqual({ pick: 2 });
      expect(broker.pending('s1')).toEqual([]);
    });

    it('takes the first and the last option, and nothing past either end', async () => {
      const broker = new DecisionBroker();
      const first = broker.open(QUESTION);
      const last = broker.open(QUESTION);
      expect(broker.answer('s1', first.decisionId, { pick: 0 })).toMatchObject({ ok: false, code: 'invalid' });
      expect(broker.answer('s1', last.decisionId, { pick: 4 })).toMatchObject({ ok: false, code: 'invalid' });
      expect(broker.pending('s1')).toEqual([first.decisionId, last.decisionId]);
      expect(broker.answer('s1', first.decisionId, { pick: 1 })).toEqual({ ok: true });
      expect(broker.answer('s1', last.decisionId, { pick: 3 })).toEqual({ ok: true });
      await expect(first.answer).resolves.toEqual({ pick: 1 });
      await expect(last.answer).resolves.toEqual({ pick: 3 });
    });

    it('rejects a pick it cannot read or that names no option, and keeps the question waiting', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(QUESTION);
      const refused: unknown[] = [
        { pick: 4 },
        { pick: 9 },
        { pick: 0 },
        { pick: -1 },
        { pick: 1.5 },
        { pick: '1' },
        { pick: null },
        { pick: Number.NaN },
        { pick: 1, feedback: 'x' },
        { pick: 1, extra: true },
      ];
      for (const value of refused) {
        expect(broker.answer('s1', decisionId, value), JSON.stringify(value)).toMatchObject({
          ok: false,
          code: 'invalid',
        });
        expect(broker.pending('s1'), JSON.stringify(value)).toEqual([decisionId]);
      }
      expect(broker.answer('s1', decisionId, { pick: 3 })).toEqual({ ok: true });
      await expect(answer).resolves.toEqual({ pick: 3 });
    });

    it('judges the pick it hands on: an answer that reads differently later never settles as an option not offered', async () => {
      const broker = new DecisionBroker();
      // A pick that reads 1 until its `turn`th reading and 9 from then on.
      for (const turn of [1, 2, 3, 4, 5]) {
        const { decisionId, answer } = broker.open(QUESTION);
        let reads = 0;
        const shifty = {
          get pick() {
            reads += 1;
            return reads < turn ? 1 : 9;
          },
        };
        const result = broker.answer('s1', decisionId, shifty);
        if (result.ok) await expect(answer, `turn ${turn}`).resolves.toEqual({ pick: 1 });
        else expect(broker.pending('s1'), `turn ${turn}`).toEqual([decisionId]);
        broker.cancelAll('s1');
      }
    });

    it('never takes a yes or a grant: a question offers none', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(QUESTION);
      for (const value of ['yes', 'always', 'project', { edit: { command: 'ls' } }]) {
        expect(broker.answer('s1', decisionId, value), JSON.stringify(value)).toMatchObject({
          ok: false,
          code: 'invalid',
          message: 'That answer was not offered for this decision.',
        });
      }
      expect(broker.pending('s1')).toEqual([decisionId]);
      expect(broker.answer('s1', decisionId, { feedback: 'DuckDB' })).toEqual({ ok: true });
      await expect(answer).resolves.toEqual({ feedback: 'DuckDB' });
    });

    it('takes a skip, and Stop settles it no', async () => {
      const broker = new DecisionBroker();
      const skipped = broker.open(QUESTION);
      const stopped = broker.open(QUESTION);
      expect(broker.answer('s1', skipped.decisionId, 'no')).toEqual({ ok: true });
      expect(broker.cancelAll('s1')).toBe(1);
      await expect(skipped.answer).resolves.toBe('no');
      await expect(stopped.answer).resolves.toBe('no');
    });

    it('rejects a pick for a decision that is not a question', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'feedback', 'no'] });
      expect(broker.answer('s1', decisionId, { pick: 1 })).toMatchObject({ ok: false, code: 'invalid' });
      expect(broker.pending('s1')).toEqual([decisionId]);
      expect(broker.answer('s1', decisionId, 'no')).toEqual({ ok: true });
      await expect(answer).resolves.toBe('no');
    });

    it('rejects every pick when the decision was opened without a count of options, or with one it cannot read', () => {
      const broker = new DecisionBroker();
      const counts: unknown[] = [undefined, 0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '3'];
      for (const picks of counts) {
        const opened = broker.open({ ...QUESTION, picks: picks as number | undefined });
        for (const pick of [1, 2, 3]) {
          expect(broker.answer('s1', opened.decisionId, { pick }), String(picks)).toMatchObject({
            ok: false,
            code: 'invalid',
          });
        }
        expect(broker.pending('s1')).toContain(opened.decisionId);
      }
      broker.cancelAll('s1');
    });

    it("counts a decision's options by itself: another question's longer list does not widen it", async () => {
      const broker = new DecisionBroker();
      const two = broker.open({ ...QUESTION, picks: 2 });
      const six = broker.open({ ...QUESTION, picks: 6 });
      expect(broker.answer('s1', two.decisionId, { pick: 3 })).toMatchObject({ ok: false, code: 'invalid' });
      expect(broker.answer('s1', six.decisionId, { pick: 6 })).toEqual({ ok: true });
      expect(broker.pending('s1')).toEqual([two.decisionId]);
      broker.cancelAll('s1');
      await expect(two.answer).resolves.toBe('no');
    });
  });

  describe('a question that takes several options', () => {
    const MANY = { sessionId: 's1', turnId: 't1', offered: ['picks', 'feedback', 'no'], picks: 3 } as const;
    const NOT_OFFERED = { ok: false, code: 'invalid', message: 'That answer was not offered for this decision.' };

    it('settles with the ticks and the words, as a copy the caller cannot change', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(MANY);
      const sent = { picks: { options: [3, 1], words: 'bigger fonts' } };
      expect(broker.answer('s1', decisionId, sent)).toEqual({ ok: true });
      sent.picks.options.push(9);
      sent.picks.words = 'changed later';
      await expect(answer).resolves.toEqual({ picks: { options: [3, 1], words: 'bigger fonts' } });
      expect(broker.pending('s1')).toEqual([]);
    });

    it('settles with every option ticked, and with one and no words', async () => {
      const broker = new DecisionBroker();
      const all = broker.open(MANY);
      const one = broker.open(MANY);
      expect(broker.answer('s1', all.decisionId, { picks: { options: [1, 2, 3] } })).toEqual({ ok: true });
      expect(broker.answer('s1', one.decisionId, { picks: { options: [3] } })).toEqual({ ok: true });
      await expect(all.answer).resolves.toEqual({ picks: { options: [1, 2, 3] } });
      await expect(one.answer).resolves.toEqual({ picks: { options: [3] } });
    });

    it('rejects ticks it cannot read or that name no option, and keeps the question waiting', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(MANY);
      const pastTheList = [{ picks: { options: [4] } }, { picks: { options: [1, 4], words: 'x' } }];
      for (const value of [...BAD_PICKS, ...pastTheList]) {
        expect(broker.answer('s1', decisionId, value), JSON.stringify(value)).toMatchObject({
          ok: false,
          code: 'invalid',
        });
        expect(broker.pending('s1'), JSON.stringify(value)).toEqual([decisionId]);
      }
      expect(broker.answer('s1', decisionId, { picks: { options: [2] } })).toEqual({ ok: true });
      await expect(answer).resolves.toEqual({ picks: { options: [2] } });
    });

    it('judges the ticks it hands on: a list that reads differently later never settles', async () => {
      const broker = new DecisionBroker();
      const shifts: unknown[] = [[9], [1, 1], [], ['1'], '1'];
      for (const later of shifts) {
        for (const turn of [1, 2, 3, 4, 5]) {
          const { decisionId, answer } = broker.open(MANY);
          let reads = 0;
          const shifty = {
            picks: {
              get options() {
                reads += 1;
                return reads < turn ? [1] : later;
              },
            },
          };
          const result = broker.answer('s1', decisionId, shifty);
          const what = `${JSON.stringify(later)} from reading ${turn}`;
          if (result.ok) await expect(answer, what).resolves.toEqual({ picks: { options: [1] } });
          else expect(broker.pending('s1'), what).toEqual([decisionId]);
          broker.cancelAll('s1');
        }
      }
    });

    it('was not offered one pick, a yes or a grant', async () => {
      const broker = new DecisionBroker();
      const { decisionId, answer } = broker.open(MANY);
      for (const value of [{ pick: 1 }, 'yes', 'always', 'project', { edit: { command: 'ls' } }]) {
        expect(broker.answer('s1', decisionId, value), JSON.stringify(value)).toEqual(NOT_OFFERED);
        expect(broker.pending('s1')).toEqual([decisionId]);
      }
      expect(broker.answer('s1', decisionId, { feedback: 'none of these' })).toEqual({ ok: true });
      await expect(answer).resolves.toEqual({ feedback: 'none of these' });
    });

    it('is the only decision that takes ticks: a single question and an approval were not offered them', () => {
      const broker = new DecisionBroker();
      const single = broker.open({ ...MANY, offered: ['pick', 'feedback', 'no'] });
      const approval = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'feedback', 'no'] });
      for (const { decisionId } of [single, approval])
        expect(broker.answer('s1', decisionId, { picks: { options: [1] } })).toEqual(NOT_OFFERED);
      expect(broker.pending('s1')).toEqual([single.decisionId, approval.decisionId]);
      broker.cancelAll('s1');
    });

    it('takes no ticks when the decision was opened without a count of options, or with one it cannot read', () => {
      const broker = new DecisionBroker();
      for (const picks of [undefined, 0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
        const { decisionId } = broker.open({ ...MANY, picks: picks as number | undefined });
        expect(broker.answer('s1', decisionId, { picks: { options: [1] } }), String(picks)).toMatchObject({
          ok: false,
          code: 'invalid',
        });
        expect(broker.pending('s1')).toEqual([decisionId]);
        broker.cancelAll('s1');
      }
    });
  });

  it('accepts no whenever it is offered', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.answer('s1', decisionId, 'no')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('no');
  });

  it('answers a second answer for the same id as stale, even when identical', async () => {
    const broker = new DecisionBroker();
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.answer('s1', decisionId, 'yes')).toEqual({ ok: true });
    expect(broker.answer('s1', decisionId, 'yes')).toMatchObject({ ok: false, code: 'stale' });
    expect(broker.answer('s1', decisionId, 'no')).toMatchObject({ ok: false, code: 'stale' });
    await expect(answer).resolves.toBe('yes');
  });

  it('drops a settled decision from pending', () => {
    const broker = new DecisionBroker();
    const { decisionId } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(broker.pending('s1')).toEqual([decisionId]);
    broker.answer('s1', decisionId, 'yes');
    expect(broker.pending('s1')).toEqual([]);
  });

  it('resolves no at the deadline, reports the expiry once, and answers later as stale', async () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const broker = new DecisionBroker({ deadlineMs: DEADLINE, onExpired });
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });

    vi.advanceTimersByTime(DEADLINE);
    await expect(answer).resolves.toBe('no');
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onExpired).toHaveBeenCalledWith({ sessionId: 's1', decisionId });
    expect(broker.answer('s1', decisionId, 'yes')).toMatchObject({ ok: false, code: 'stale' });
  });

  it('does not report an expiry for a decision answered before the deadline', async () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const broker = new DecisionBroker({ deadlineMs: DEADLINE, onExpired });
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });

    vi.advanceTimersByTime(DEADLINE - 1);
    expect(broker.answer('s1', decisionId, 'yes')).toEqual({ ok: true });
    vi.advanceTimersByTime(DEADLINE * 2);
    await expect(answer).resolves.toBe('yes');
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('waits for an answer however long it takes when no deadline is set', async () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const broker = new DecisionBroker({ onExpired });
    const { decisionId, answer } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(onExpired).not.toHaveBeenCalled();
    expect(broker.answer('s1', decisionId, 'yes')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('yes');
  });

  it('cancelAll resolves only that session’s decisions as no, and returns how many', async () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const broker = new DecisionBroker({ deadlineMs: DEADLINE, onExpired });
    const a = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    const b = broker.open({ sessionId: 's1', turnId: 't2', offered: ['yes', 'no'] });
    const other = broker.open({ sessionId: 's2', turnId: 't1', offered: ['yes', 'no'] });

    expect(broker.cancelAll('s1')).toBe(2);
    await expect(a.answer).resolves.toBe('no');
    await expect(b.answer).resolves.toBe('no');
    expect(broker.answer('s1', a.decisionId, 'yes')).toMatchObject({ ok: false, code: 'stale' });
    expect(broker.answer('s1', b.decisionId, 'yes')).toMatchObject({ ok: false, code: 'stale' });

    expect(broker.pending('s2')).toEqual([other.decisionId]);
    expect(broker.answer('s2', other.decisionId, 'yes')).toEqual({ ok: true });
    await expect(other.answer).resolves.toBe('yes');
  });

  it('cancelAll clears the timers it owns, so no expiry is reported later', () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const broker = new DecisionBroker({ deadlineMs: DEADLINE, onExpired });
    broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(vi.getTimerCount()).toBe(1);
    broker.cancelAll('s1');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(DEADLINE * 2);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('cancelAll returns 0 when nothing is pending', () => {
    const broker = new DecisionBroker();
    expect(broker.cancelAll('s1')).toBe(0);
  });

  it('gives opaque, unique ids from the default generator', () => {
    const broker = new DecisionBroker();
    const first = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    const second = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(first.decisionId).not.toBe(second.decisionId);
    expect(first.decisionId).toMatch(/^[0-9a-f-]{36}$/);
    broker.cancelAll('s1');
  });

  it('uses the injected id generator', () => {
    let n = 0;
    const broker = new DecisionBroker({ newId: () => `d${++n}` });
    const { decisionId } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(decisionId).toBe('d1');
    expect(broker.pending('s1')).toEqual(['d1']);
  });

  it('does not keep the process alive with a pending decision', () => {
    vi.useFakeTimers();
    const broker = new DecisionBroker({ deadlineMs: DEADLINE });
    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
      const handle = realSetTimeout(fn, ms);
      (handle as unknown as { unref: () => void }).unref = unref;
      return handle;
    }) as typeof setTimeout);
    broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    expect(unref).toHaveBeenCalledTimes(1);
    broker.cancelAll('s1');
    vi.restoreAllMocks();
  });

  it('never throws, whatever the answer', () => {
    const broker = new DecisionBroker();
    const { decisionId } = broker.open({ sessionId: 's1', turnId: 't1', offered: ['yes', 'no'] });
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile');
        },
      },
    );
    const junk: unknown[] = [undefined, null, 1, 'x', [], {}, { feedback: null }, hostile];
    for (const value of junk) {
      expect(() => broker.answer('s1', decisionId, value)).not.toThrow();
      expect(broker.answer('s1', decisionId, value)).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(broker.pending('s1')).toEqual([decisionId]);
    broker.cancelAll('s1');
  });
});
