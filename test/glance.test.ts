import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { beingDone, glancing, isKeptRow, shownWith, takeBackHint } from '../src/autonomy/glance';
import { lastMonth } from '../src/autonomy/lastmonth';
import { projectEvent } from '../src/engine/host';
import * as store from '../src/store/assistant';
import { getDb } from '../src/store/db';
import { react } from '../src/store/nudges';
import {
  ADD_REMINDERS,
  ANA,
  ask,
  assistantAtWork,
  assistantGone,
  became,
  DAY,
  goingOut,
  mail,
  mayDo,
  NOW,
  propose,
  reminder,
} from './fakes/assistant-rows';
import { toldNudge } from './fakes/nudge-rows';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

beforeEach(assistantAtWork);
afterEach(assistantGone);

describe('what the status line knows of the assistant', () => {
  it('counts what waits for the owner, and nothing when nothing does', () => {
    const glance = glancing();
    expect(glance()).toBeUndefined();
    propose(mail());
    ask('Which day?');
    became(propose(mail('Another.')), 'unknown');
    expect(glance()).toEqual({ waiting: 3, next: undefined });
  });

  it('counts only what the list of it shows', () => {
    const bad = toldNudge();
    toldNudge();
    getDb().prepare("UPDATE nudges SET said = '{' WHERE id = ?").run(bad);
    expect(glancing()()).toMatchObject({ told: 1 });
  });

  it('counts what quail told the owner, but not a mail from before setup nor one they answered', () => {
    toldNudge({ key: 'old|1' });
    toldNudge({ isShown: false });
    const glance = glancing();
    expect(glance()).toBeUndefined();
    const id = toldNudge();
    expect(glance()).toEqual({ waiting: 0, next: undefined, told: 1 });
    react(id, 'done', 'terminal', NOW);
    expect(glance()).toBeUndefined();
  });

  it('leaves out what ran out, a while after nobody wrote anything', () => {
    propose(mail());
    ask('Which day?');
    const glance = glancing();
    expect(glance()?.waiting).toBe(2);
    vi.setSystemTime(NOW + 8 * DAY);
    expect(glance()).toBeUndefined();
  });

  it('says when the next one goes out, and not one of a standing yes while quail is paused', () => {
    goingOut(mail(), mayDo());
    const glance = glancing();
    expect(glance()).toEqual({ waiting: 0, next: NOW + 600_000 });
    store.stopRunning(NOW, undefined);
    expect(glance()).toBeUndefined();
    propose(mail('Mine.'), { state: 'held', due: NOW + 5000, by: 'owner', on: 'terminal' });
    expect(glance()).toEqual({ waiting: 0, next: NOW + 5000 });
  });

  it('reads the rows again only when somebody wrote', () => {
    propose(mail());
    const glance = glancing();
    glance();
    const prepare = vi.spyOn(getDb(), 'prepare');
    const rowsRead = () => prepare.mock.calls.filter(([sql]) => String(sql).includes('effects')).length;
    glance();
    glance();
    expect(rowsRead()).toBe(0);
    propose(mail('Another.'));
    prepare.mockClear();
    expect(glance()?.waiting).toBe(2);
    expect(rowsRead()).toBeGreaterThan(0);
  });

  it('has nothing to say when the database can’t be read', () => {
    propose(mail());
    const glance = glancing();
    vi.spyOn(getDb(), 'prepare').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    expect(glance()).toBeUndefined();
  });
});

describe('the end of a tool’s row', () => {
  /** The key a transcript keeps beside the id. */
  const keyOf = (id: number) => store.readEffect(id)?.key;
  const hint = (id: number) => takeBackHint(id, keyOf(id));

  it('names how to take back what was done, and what is still to go out', () => {
    const done = became(propose(reminder()), 'done');
    expect(hint(done)).toBe(`undo: /assistant back ${done}`);
    const held = goingOut(mail(), mayDo()).id;
    expect(hint(held)).toBe(`stop: /assistant back ${held}`);
  });

  it('names nothing for what can’t be taken back, or isn’t there', () => {
    expect(hint(became(propose(mail()), 'done'))).toBeUndefined();
    expect(hint(became(propose(reminder()), 'undone'))).toBeUndefined();
    expect(hint(propose(reminder('Eggs')).id)).toBeUndefined();
    expect(takeBackHint(999, 'k')).toBeUndefined();
    expect(takeBackHint(undefined, 'k')).toBeUndefined();
    vi.spyOn(getDb(), 'prepare').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    expect(takeBackHint(1, 'k')).toBeUndefined();
  });

  it('names nothing for another row that has the id since, or without a key', () => {
    const done = became(propose(reminder()), 'done');
    // After a database was put back from an older copy, the id is another act's.
    expect(takeBackHint(done, 'the key of an act in the copy that was replaced')).toBeUndefined();
    expect(takeBackHint(done, undefined)).toBeUndefined();
    expect(takeBackHint(done, '')).toBeUndefined();
  });
});

describe('the row of an act, as a client gets it', () => {
  const ended = (effect: number, effectKey?: string): AgentEvent => ({
    type: 'tool_end',
    id: 'c1',
    name: 'reminders',
    label: 'add_event Dentist',
    ms: 5,
    result: { output: 'Added.', summary: 'added', effect, ...(effectKey === undefined ? {} : { effectKey }) },
  });
  const sent = (e: AgentEvent) => (e.type === 'tool_end' ? e.result : undefined);

  it('goes along while the row with that id is the one it was, and its key never does', () => {
    const done = became(propose(reminder()), 'done');
    const key = store.readEffect(done)?.key;
    expect(isKeptRow(done, key)).toBe(true);
    expect(sent(projectEvent(ended(done, key)))).toEqual({ output: 'Added.', summary: 'added', effect: done });
  });

  it('is left out for another row that has the id since, without a key, or for no row', () => {
    const done = became(propose(reminder()), 'done');
    // A database put back from an older copy: the id is another act's, whose Undo the page would offer.
    expect(sent(projectEvent(ended(done, 'the key of an act in the copy that was replaced')))).toEqual({
      output: 'Added.',
      summary: 'added',
    });
    expect(sent(projectEvent(ended(done)))).toEqual({ output: 'Added.', summary: 'added' });
    expect(sent(projectEvent(ended(999, 'k')))).toEqual({ output: 'Added.', summary: 'added' });
    vi.spyOn(getDb(), 'prepare').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    expect(isKeptRow(done, 'k')).toBe(false);
  });
});

describe('a card that is being changed', () => {
  it('is what its tool makes of it with the changes, and nothing is written', () => {
    const { id } = propose(mail());
    expect(shownWith(id, { text: 'Friday then.' })).toMatchObject({
      title: `Send a mail to ${ANA}`,
      body: 'Friday then.',
    });
    expect(shownWith(id, { text: ' ' })).toEqual({ problem: 'Write a text first.' });
    expect(shownWith(999, {})).toHaveProperty('problem');
    expect(store.readEffect(id)?.args).toMatchObject({ text: 'Yes, Thursday.' });
    expect(getDb().prepare('SELECT count(*) AS n FROM effects').get()?.n).toBe(1);
  });
});

describe('the last month', () => {
  it('counts what each standing yes did, and what became of it', () => {
    const [send, add] = [mayDo(), mayDo(ADD_REMINDERS)];
    const row = (o: 'send' | 'add', n: number) =>
      o === 'send' ? goingOut(mail(`${n}`), send) : goingOut(reminder(`${n}`), add);
    became(row('send', 1), 'done');
    became(row('send', 2), 'done', { wrong: NOW });
    became(row('send', 3), 'stopped');
    became(row('send', 4), 'unknown');
    became(row('add', 1), 'done');
    became(row('add', 2), 'undone');
    became(row('add', 3), 'failed');
    became(row('add', 4), 'done', { changed: NOW - 31 * DAY });
    const none = { stopped: 0, back: 0, wrong: 0, unsure: 0, failed: 0, ended: undefined };
    expect(lastMonth(NOW).grants).toEqual([
      {
        ...{ ...none, id: send, title: `Send mail to ${ANA}`, isSent: true, done: 2, stopped: 1, wrong: 1, unsure: 1 },
        expires: NOW + 90 * DAY,
      },
      {
        ...{ ...none, id: add, title: 'Add reminders to the list Quail', isSent: false, done: 2, back: 1, failed: 1 },
        expires: NOW + 365 * DAY,
      },
    ]);
  });

  it('has the ones that ended in it, and none that ended before it', () => {
    const [lately, before] = [mayDo(), mayDo(ADD_REMINDERS)];
    const end = getDb().prepare('UPDATE grants SET ended = ?, ended_why = ? WHERE id = ?');
    end.run(NOW - 20 * DAY, 'You said one was wrong.', lately);
    end.run(NOW - 40 * DAY, 'You ended it.', before);
    expect(lastMonth(NOW).grants).toMatchObject([
      { id: lately, ended: { at: NOW - 20 * DAY, why: 'You said one was wrong.' } },
    ]);
  });

  it('counts how the cards were answered: not those of a chat, and one that was changed only once', () => {
    became(propose(mail('1')), 'done');
    became(propose(mail('2')), 'declined');
    const edited = became(propose(mail('3')), 'edited');
    became(propose(mail('3b'), { after: edited }), 'done');
    became(propose(mail('4')), 'expired');
    became(propose(mail('5'), { origin: 'chat' }), 'done');
    became(goingOut(mail('6'), mayDo()), 'done');
    became(propose(mail('7'), {}, NOW - 31 * DAY), 'done');
    propose(mail('8'));
    expect(lastMonth(NOW).asked).toEqual({ yes: 1, changed: 1, no: 1, lapsed: 1 });
  });
});

describe('what has begun and has no end yet', () => {
  it('is each row that is being done, and no other', () => {
    expect(beingDone()).toEqual([]);
    const id = became(propose(mail()), 'sending');
    goingOut(mail('Two.'), mayDo());
    became(propose(mail('Three.')), 'unknown');
    expect(beingDone()).toEqual([id]);
  });
});
