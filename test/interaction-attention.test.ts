import { describe, expect, it } from 'vitest';
import { Attention, type AttentionCounts } from '../src/interaction/attention';

const started = { kind: 'turn.started', turnId: 't', input: 'hi' };
const ended = { kind: 'turn.ended', turnId: 't', outcome: 'done' };
const approval = (id: string) => ({
  kind: 'approval.requested',
  decisionId: id,
  tool: 'x',
  label: 'y',
  risk: 'exec',
  choices: [],
});

function setup(hidden: (id: string) => boolean = () => true) {
  const sent: { body: string; sessionId: string }[] = [];
  const counts: AttentionCounts[] = [];
  const tracker = new Attention({
    hidden,
    now: () => 0,
    notify: (n) => sent.push({ body: n.body, sessionId: n.sessionId }),
    onCounts: (c) => counts.push(c),
    notifyAfterMs: 0,
  });
  return { tracker, sent, counts };
}

describe('attention counts', () => {
  it('counts running turns across conversations, and a turn that ends stops counting', () => {
    const { tracker } = setup();
    tracker.onFrame({ sessionId: 'a', controller: started }, '/p/a');
    tracker.onFrame({ sessionId: 'b', controller: started }, '/p/b');
    expect(tracker.counts()).toEqual({ waiting: 0, running: 2 });
    tracker.onFrame({ sessionId: 'a', controller: ended }, '/p/a');
    expect(tracker.counts()).toEqual({ waiting: 0, running: 1 });
  });

  it('asks hidden per conversation: a notification is skipped only for the conversation being looked at', () => {
    const { tracker, sent } = setup((id) => id !== 'seen');
    tracker.onFrame({ sessionId: 'seen', controller: approval('d') }, '/p/a');
    tracker.onFrame({ sessionId: 'away', controller: approval('d') }, '/p/b');
    expect(sent.map((n) => n.sessionId)).toEqual(['away']);
  });

  it('reset clears waiting approvals and running turns and reports zero counts', () => {
    const { tracker, counts } = setup();
    tracker.onFrame({ sessionId: 'a', controller: started }, '/p/a');
    tracker.onFrame({ sessionId: 'a', controller: approval('d') }, '/p/a');
    expect(tracker.counts()).toEqual({ waiting: 1, running: 1 });
    tracker.reset();
    expect(tracker.counts()).toEqual({ waiting: 0, running: 0 });
    expect(counts.at(-1)).toEqual({ waiting: 0, running: 0 });
  });

  it('notify carries the sessionId', () => {
    const { tracker, sent } = setup();
    tracker.onFrame({ sessionId: 'abc', controller: approval('d') }, '/p/site');
    expect(sent).toEqual([{ body: 'An approval is waiting in site.', sessionId: 'abc' }]);
  });
});
