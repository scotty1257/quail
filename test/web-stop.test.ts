import { describe, expect, it } from 'vitest';
import { type Connection, RequestError } from '../web/src/connection';
import { runCommand } from '../web/src/desktop';
import { type StopTarget, sendStop, stopOf } from '../web/src/stop';
import { applyFrame, emptyConversation } from '../web/src/store';

/** An engine from before 1.25, which reads a Stop only by its conversation. */
function olderEngine() {
  const taken: unknown[] = [];
  const request = (async (_method: string, params: Record<string, unknown>) => {
    if ('turnId' in params) throw new RequestError('invalid', 'params: Unrecognized keys: "turnId", "generation"');
    taken.push(params);
    return { interrupted: true };
  }) as unknown as Connection['request'];
  return { request, taken };
}

describe('a Stop from a page newer than the engine', () => {
  const target: StopTarget = { sessionId: 's', turnId: 't2', generation: 'g1' };

  it('is sent again as that engine reads it, while the same turn runs', async () => {
    const { request, taken } = olderEngine();
    await sendStop(request, target, () => ({ ...target }));
    expect(taken).toEqual([{ sessionId: 's' }]);
  });

  it.each<[string, StopTarget | undefined]>([
    ['another turn runs', { ...target, turnId: 't3' }],
    ['the engine has started again and runs a turn of the same number', { ...target, generation: 'g2' }],
    ['nothing runs', undefined],
  ])('stops nothing once %s', async (_what, now) => {
    const { request, taken } = olderEngine();
    await sendStop(request, target, () => now);
    expect(taken).toEqual([]);
  });

  it('goes by what the page shows then, also from the app’s menu', async () => {
    const { request, taken } = olderEngine();
    const failed: string[] = [];
    const menu = (stopNow: () => StopTarget | undefined) =>
      ({ request, stopNow, composer: () => {}, fail: (m: string) => failed.push(m) }) as never;
    const settled = () => new Promise((r) => setTimeout(r, 0));
    runCommand(
      { kind: 'stop' },
      { stop: target },
      menu(() => ({ ...target, turnId: 't3' })),
    );
    await settled();
    expect(taken).toEqual([]);
    runCommand(
      { kind: 'stop' },
      { stop: target },
      menu(() => ({ ...target })),
    );
    await settled();
    expect(taken).toEqual([{ sessionId: 's' }]);
    expect(failed).toEqual([]);
  });

  it('says so in plain words when the second one is lost', async () => {
    const request = (async (_method: string, params: Record<string, unknown>) => {
      if ('turnId' in params) throw new RequestError('invalid', 'params: Unrecognized keys: "turnId"');
      throw new RequestError('offline', 'The connection dropped.');
    }) as unknown as Connection['request'];
    await expect(sendStop(request, target, () => target)).rejects.toThrow(/press Stop again/);
  });
});

describe('a Stop for a message that is got ready to be sent again', () => {
  const frame = (seq: number, controller: object, turnId?: string) =>
    ({ v: 1, kind: 'event', sessionId: 's', seq, controller, ...(turnId ? { turnId } : {}) }) as never;
  const busy = (seq: number, on: boolean) => frame(seq, { kind: 'status.changed', busy: on });
  const started = (seq: number, turnId = 't1') => frame(seq, { kind: 'turn.started', turnId, input: 'hi' }, turnId);
  const ended = (seq: number, turnId: string) => frame(seq, { kind: 'turn.ended', turnId, outcome: 'done' }, turnId);
  /** The Stops that reach the engine for a press while quail works and no turn runs, once `after` has happened. */
  async function stops(after: never[]) {
    const waiting = applyFrame(emptyConversation(), busy(1, true), 0);
    const pressed = stopOf('s', waiting);
    const now = after.reduce((s, f) => applyFrame(s, f, 0), waiting);
    const sent: unknown[] = [];
    const request = (async (_method: string, params: { turnId: string | null }) => {
      sent.push(params.turnId);
      return { interrupted: params.turnId === 't1' };
    }) as unknown as Connection['request'];
    await sendStop(request, pressed, () => stopOf('s', now));
    return sent;
  }

  it('stops its turn when that began before the Stop arrived', async () => {
    expect(await stops([started(2)])).toEqual([null, 't1']);
  });

  it('stops its turn too when the conversation has earlier turns, which are drawn again first', async () => {
    const redrawn = [frame(2, { kind: 'transcript.reset' }), started(3, 'saved-1'), ended(4, 'saved-1')];
    expect(await stops([...redrawn, started(5)])).toEqual([null, 't1']);
    expect(await stops([...redrawn, busy(5, false), started(6)])).toEqual([null]);
  });

  it('stops no message that runs after it, or after another command', async () => {
    expect(await stops([busy(2, false), started(3)])).toEqual([null]);
    expect(await stops([busy(2, false), busy(3, true), started(4)])).toEqual([null]);
  });
});
