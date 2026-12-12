import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerName, DecisionBroker } from '../src/desktop/broker';

const DEADLINE = 1000;

afterEach(() => {
  vi.useRealTimers();
});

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
