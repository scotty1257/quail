import { describe, expect, it } from 'vitest';
import { Attention, type AttentionCounts, notificationFor } from '../src/interaction/attention';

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

/** An ask_user question as it arrives: an approval request that carries the question and offers a pick. */
const question = (id: string) => ({
  ...approval(id),
  tool: 'ask_user',
  label: 'Which backend should the app use?',
  risk: 'safe',
  question: { text: 'Which backend should the app use?', options: ['SQLite', 'Postgres'] },
  choices: ['pick', 'feedback', 'no'],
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

  it('says a question is waiting, not an approval, and names only the project', () => {
    const { tracker, sent } = setup();
    tracker.onFrame({ sessionId: 'abc', controller: question('d') }, '/p/site');
    expect(sent).toEqual([{ body: 'A question is waiting in site.', sessionId: 'abc' }]);
    const said = notificationFor({ kind: 'approval', block: question('d') }, '/p/site');
    expect(said.title).toBe('Quail is waiting for you');
    expect(`${said.title} ${said.body}`).not.toMatch(/backend|SQLite|Postgres|ask_user/);
  });

  it('keeps the approval wording for a request whose question it cannot read', () => {
    for (const unreadable of [null, undefined, 'Which one?', 0, false]) {
      const block = { ...approval('d'), question: unreadable };
      expect(notificationFor({ kind: 'approval', block }, '/p/site').body).toBe('An approval is waiting in site.');
    }
    expect(notificationFor({ kind: 'approval', block: null }, '/p/site').body).toBe('An approval is waiting in site.');
  });

  it('counts a waiting question as it counts a waiting approval, until it is answered', () => {
    const { tracker, counts } = setup();
    tracker.onFrame({ sessionId: 'a', controller: question('q1') }, '/p/a');
    tracker.onFrame({ sessionId: 'a', controller: approval('d1') }, '/p/a');
    expect(tracker.counts()).toEqual({ waiting: 2, running: 0 });
    tracker.onFrame(
      { sessionId: 'a', controller: { kind: 'approval.answered', decisionId: 'q1', answer: { pick: 1 } } },
      '/p/a',
    );
    expect(tracker.counts()).toEqual({ waiting: 1, running: 0 });
    expect(counts.at(-1)).toEqual({ waiting: 1, running: 0 });
  });

  it('tells of work that went on in the turn of another message once, at its end, by the time of both turns', () => {
    const sent: string[] = [];
    let now = 0;
    const tracker = new Attention({
      hidden: () => true,
      now: () => now,
      notify: (n) => sent.push(n.title),
      onCounts: () => {},
      notifyAfterMs: 1000,
    });
    const at = (time: number, controller: object) => {
      now = time;
      tracker.onFrame({ sessionId: 'a', controller }, '/p/a');
    };
    at(0, started);
    at(5000, { ...ended, goesOn: true });
    expect(sent).toEqual([]);
    expect(tracker.counts().running).toBe(1);
    at(5000, { ...started, turnId: 'u' });
    at(5100, { ...ended, turnId: 'u', turn: 2 });
    expect(sent).toEqual(['Quail has finished']);
    expect(tracker.counts().running).toBe(0);
    // The next turn is as long as it is by itself.
    at(5200, started);
    at(5300, ended);
    expect(sent).toHaveLength(1);
  });

  it('says that the work stopped, not that a reply is ready, when that message was refused', () => {
    const { tracker, sent } = setup();
    const on = (controller: object) => tracker.onFrame({ sessionId: 'a', controller }, '/p/site');
    on(started);
    on({ ...ended, turn: 1, goesOn: true });
    on({ ...started, turnId: 'u' });
    // It has no number: nothing was stored for it.
    on({ ...ended, turnId: 'u', turn: undefined });
    const body = 'Your message in site was not sent, so the work before it does not go on.';
    expect(sent).toEqual([{ body, sessionId: 'a' }]);
    expect(notificationFor({ kind: 'refused' }, '/p/site').title).toBe('Quail has stopped');
  });
});
