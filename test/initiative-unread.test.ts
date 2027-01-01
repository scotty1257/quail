import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Surface } from '../src/autonomy/desk';
import { createDesk } from '../src/autonomy/desk';
import { STILL_ASKS } from '../src/initiative/unread';
import { newsOfPlanned, watchPlanned } from '../src/keeper/planned';
import * as store from '../src/store/assistant';
import { getDb } from '../src/store/db';
import { liveTones, nudgesAbout, oldCards, readNudge } from '../src/store/nudges';
import {
  ANA,
  assistantAtWork,
  assistantConfig,
  assistantGone,
  became,
  DAY,
  mail,
  NOW,
  propose,
  reminder,
  settings,
  stateOf,
} from './fakes/assistant-rows';
import { mailRow, toldNudge } from './fakes/nudge-rows';
import { standIn } from './fakes/performers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * Not this person: what is left of somebody's mail once the owner has quail read no more of it, and what of others' stays.
 */

const BOB = 'bob@shop.example';
/** Stands in every text of Bob's, so that a look at the whole database finds what is left of it. */
const SECRET = 'heron';
const HERE = [
  ...['[assistant]', 'on = true', 'initiative = true', '[sources]', 'mail = true', '[share]', 'mail = true'],
  ...['[mail]', 'address = "me@example.com"', 'trust = "mx.example.com"', ''],
].join('\n');

beforeEach(() => {
  assistantAtWork();
  settings(HERE);
  standIn('mail.send');
  standIn('reminder.add');
});
afterEach(assistantGone);

const unread = (who = BOB, on: Surface = 'terminal') => createDesk(assistantConfig()).neverRead(who, on);
const fromBob = (o: Parameters<typeof mailRow>[0] = {}) =>
  mailRow({ from: BOB, title: `Re: ${SECRET}`, body: `The ${SECRET} is here.`, ...o });

/** The tables that still have Bob's word in them, with the text. */
function leftOver(): string[] {
  const tables = getDb()
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
    .all();
  return tables.flatMap(({ name }) =>
    getDb()
      .prepare(`SELECT * FROM "${name}"`)
      .all()
      .map((row) => `${name}: ${JSON.stringify(row)}`)
      .filter((said) => said.toLowerCase().includes(SECRET)),
  );
}

/** A look into a conversation, as it is over: its job, its run with the conversation, and what it found. */
function looked(woke: number[], o: { ref?: string; state?: string } = {}): { job: number; run: string } {
  const { ref = 'mail:lunch', state = 'done' } = o;
  const times = { made: Date.now(), changed: Date.now(), due: Date.now() };
  const job = Number(
    getDb()
      .prepare(
        `INSERT INTO jobs (runner, ref, woke, state, tries, said, made, changed, due)
         VALUES ('initiative', :ref, :woke, :state, 1, :said, :made, :changed, :due)`,
      )
      .run({ ref, state, woke: JSON.stringify(woke), said: `Looked into ${ref}: a ${SECRET}.`, ...times })
      .lastInsertRowid,
  );
  const run = `run-${job}`;
  getDb()
    .prepare(
      `INSERT INTO runs (id, job, purpose, ref, model, session, state, said, started)
       VALUES (?, ?, 'initiative', ?, 'local/ornith', ?, 'done', ?, ?)`,
    )
    .run(run, job, ref, `uid-${job}`, `A ${SECRET}.`, Date.now());
  getDb()
    .prepare(
      `INSERT INTO sessions (id, cwd, model, mode, created, updated, title, messages, uid, purpose)
       VALUES (?, '/', 'local/ornith', 'chat', 0, 0, 'x', ?, ?, 'initiative')`,
    )
    .run(`s-${job}`, JSON.stringify([{ role: 'user', content: SECRET }]), `uid-${job}`);
  getDb()
    .prepare("INSERT INTO finds (job, heading, text, label, made) VALUES (?, 'x', ?, '{}', 0)")
    .run(job, `About the ${SECRET}`);
  return { job, run };
}

/** What sorting wrote for a mail. */
function sortLine(inbox: number, o: Partial<Parameters<typeof toldNudge>[0]> = {}): number {
  const external = getDb().prepare('SELECT external FROM inbox WHERE id = ?').get(inbox)?.external;
  const said = { by: 'sort', welcome: 'maybe', loss: 'small', fades: 'days' } as const;
  return toldNudge({ key: `sort|${external}`, woke: [inbox], said, isShown: false, ...o });
}

const waitingLooks = () =>
  getDb()
    .prepare("SELECT ref, woke FROM jobs WHERE runner = 'initiative' AND state = 'waiting'")
    .all()
    .map(({ ref, woke }) => ({ ref, woke: JSON.parse(String(woke)) as number[] }));

describe('what is left of their mail', () => {
  it('is nothing: not in a notification, a row of what the owner did with it, a card, a draft or a look', () => {
    const row = fromBob();
    const { external, thread } = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(row)) ?? {};
    for (const rev of ['read', 'gone'])
      store.addToInbox(
        {
          ...{ source: 'mail', external: String(external), rev, kind: `mail.${rev}`, at: NOW, who: 'owner', thread },
          ...{ title: `Re: ${SECRET}`, label: { writers: [`mail:${BOB}`], holds: {} } },
        },
        NOW,
      );
    const look = looked([row]);
    const cause = 'job:bob';
    toldNudge({ cause, woke: [row], title: `Bob has a ${SECRET}`, body: `The ${SECRET} came.`, run: look.run });
    const card = propose(mail(`Keep the ${SECRET}.`), { cause, job: look.job, run: look.run });
    const other = propose(reminder(SECRET), { cause, job: look.job, run: look.run });
    became(other, 'declined');
    store.noteEffect(other.id, NOW);
    getDb()
      .prepare("INSERT INTO drafts (kind, args, label, job, run, made) VALUES ('mail.send', ?, '{}', ?, ?, 0)")
      .run(JSON.stringify({ thread, text: SECRET }), look.job, look.run);

    expect(leftOver().length).toBeGreaterThan(8);
    expect(unread().ok).toBe(true);
    expect(leftOver()).toEqual([]);
    expect([stateOf(card.id), stateOf(other.id)]).toEqual(['expired', 'declined']);
  });

  it('is nothing in a later look into the same conversation, which read it as what came before', () => {
    fromBob();
    vi.setSystemTime(NOW + 1000);
    const row = mailRow({ title: 'Lunch?', body: 'Is that so?' });
    const look = looked([row]);
    toldNudge({ cause: 'job:ana', woke: [row], title: `Ana asks about the ${SECRET}`, body: '', run: look.run });
    unread();
    expect(leftOver()).toEqual([]);
    expect(getDb().prepare('SELECT body FROM inbox WHERE id = ?').get(row)?.body).toBe('Is that so?');
  });

  it('keeps the receipt of what was sent or done, and says only what it did', () => {
    const row = fromBob();
    const look = looked([row]);
    const done = propose(mail(`Thanks for the ${SECRET}.`), { cause: 'job:bob', job: look.job, run: look.run });
    became(done, 'done');
    const told = unread();
    expect(JSON.stringify(store.readEffect(done.id)?.shown)).toContain(SECRET);
    expect(told.text).toBe(
      `Quail doesn't read mail from ${BOB} any more, and has thrown away the text of what it had from them. What you ` +
        'or others wrote stays, and so do your chats and what was sent or done. Taking this back has quail read their mail again. It ' +
        "doesn't bring the text back.",
    );
  });

  it('can not be proposed again from the card that went', () => {
    const row = fromBob();
    const look = looked([row]);
    toldNudge({ cause: 'job:bob', woke: [row] });
    const card = propose(mail(`Keep the ${SECRET}.`), { cause: 'job:bob', job: look.job, run: look.run });
    unread();
    const desk = createDesk(assistantConfig());
    expect(desk.receipts({ ids: [card.id] })[0]).toMatchObject({
      ...{ can: [], shown: { title: 'Something quail has thrown away', rows: [] } },
    });
    expect(desk.again(card.id, 'terminal').ok).toBe(false);
  });

  it('goes for all of a domain too, and for nobody beside it', () => {
    const rows = [fromBob({ from: 'bob@shop.example' }), fromBob({ from: 'eva@shop.example', thread: 'two' })];
    const beside = [
      mailRow({ from: 'x@myshop.example', thread: 'a' }),
      mailRow({ from: 'x@shop.example.org', thread: 'b' }),
    ];
    const asked = unread('@shop.example');
    expect(asked.ok).toBe(false);
    const desk = createDesk(assistantConfig());
    expect(desk.neverRead('@shop.example', 'terminal', asked.ok ? undefined : asked.said).ok).toBe(true);
    const body = (id: number) => getDb().prepare('SELECT body FROM inbox WHERE id = ?').get(id)?.body;
    expect([...rows, ...beside].map(body)).toEqual([null, null, ...beside.map(() => 'Does Thursday at two work?')]);
  });
});

describe('a line that is not theirs alone', () => {
  /** One line about a mail of Ana's and one of Bob's, with the answer drafted for her. */
  function mixed() {
    const [ana, bob] = [mailRow(), fromBob()];
    const look = looked([ana, bob]);
    const line = toldNudge({ cause: 'job:both', woke: [ana, bob], title: `Ana asks, and a ${SECRET}`, run: look.run });
    const card = propose(mail(`Yes, and the ${SECRET}.`), { cause: 'job:both', job: look.job, run: look.run });
    return { ana, bob, line, card };
  }

  it('goes, and a new look goes into the mail of the others', () => {
    const { ana, bob, line } = mixed();
    unread();
    expect(readNudge(line)?.state).toBe('ended');
    const [look, ...more] = waitingLooks();
    expect(more).toEqual([]);
    expect(look.ref).toBe('mail:lunch');
    expect(look.woke).toContain(ana);
    expect(look.woke).not.toContain(bob);
  });

  it('is written by code for the others when no model may look', () => {
    settings(HERE.replace('mail = true\n[mail]', 'mail = false\n[mail]'));
    const config = assistantConfig();
    config.models.chat = 'openrouter/someone/else';
    const { ana } = mixed();
    const before = sortLine(ana);
    getDb()
      .prepare("UPDATE nudges SET state = 'ended', ended_why = 'withdrawn', channel = 'silent' WHERE id = ?")
      .run(before);
    createDesk(config).neverRead(BOB, 'terminal');
    expect(waitingLooks()).toEqual([]);
    const open = nudgesAbout('mail:lunch').filter((n) => n.state === 'new');
    expect(open).toMatchObject([{ title: `${ANA}: Lunch?`, woke: [ana] }]);
  });

  it('keeps the question whose line gave way to theirs, and not one the owner has answered', () => {
    const ana = mailRow();
    const first = toldNudge({ cause: 'job:ana', woke: [ana] });
    const bob = fromBob();
    const second = toldNudge({ cause: 'job:bob', woke: [bob], title: SECRET });
    getDb().prepare("UPDATE nudges SET state = 'ended', ended_why = 'withdrawn' WHERE id = ?").run(first);
    unread();
    expect(readNudge(second)?.state).toBe('ended');
    expect(waitingLooks()).toMatchObject([{ woke: expect.arrayContaining([ana]) }]);

    getDb().prepare('DELETE FROM jobs').run();
    const done = toldNudge({ cause: 'job:done', woke: [mailRow({ thread: 'golf' })], topic: 'mail:golf' });
    toldNudge({ cause: 'job:eva', woke: [fromBob({ from: 'eva@shop.example', thread: 'golf' })], topic: 'mail:golf' });
    getDb().prepare("UPDATE nudges SET state = 'ended', ended_why = 'answered' WHERE id = ?").run(done);
    unread('eva@shop.example');
    expect(waitingLooks()).toEqual([]);
  });

  it('leaves a line by code of another mail in the conversation as it is', () => {
    const line = sortLine(mailRow());
    fromBob();
    unread();
    expect(readNudge(line)).toMatchObject({ state: 'new', title: 'Ana asks if Thursday at two works' });
  });
});

describe('whom it takes', () => {
  it('is never the owner, nor a domain where anybody has an address', () => {
    for (const [who, why] of [
      ['ME@example.com', 'That is your own address.'],
      ['@example.com', 'example.com is the domain of your own address.'],
      ['@gmail.com', 'Anybody can have an address at gmail.com.'],
      ['@co.uk', 'Anybody can have an address at co.uk.'],
      ['@yahoo.fr', 'Anybody can have an address at yahoo.fr.'],
    ] as const)
      for (const on of ['terminal', 'web'] as const) {
        const told = unread(who, on);
        expect(told.ok, who).toBe(false);
        expect(told.text, who).toContain(why);
      }
    expect(liveTones()).toEqual([]);
  });

  it('is one address from anywhere, and a whole domain only in a terminal after the owner read how much goes', () => {
    for (const on of ['desktop', 'web', 'passkey', 'phone'] as const) {
      expect(unread('@shop.example', on)).toMatchObject({ ok: false, text: expect.stringContaining('in a terminal') });
      expect(unread(`${on}@shop.example`, on).ok).toBe(true);
    }
    const rows = [fromBob(), fromBob({ thread: 'two' })];
    const asked = unread('@shop.example');
    expect(asked).toMatchObject({ ok: false, said: asked.text });
    expect(asked.text).toBe(
      "Quail would read no mail from anyone at shop.example any more, and throw away the text of the 2 mails it has from there. That text doesn't come back.",
    );
    const body = (id: number) => getDb().prepare('SELECT body FROM inbox WHERE id = ?').get(id)?.body;
    expect(body(rows[0])).not.toBeNull();
    // One more came while they read: what they said yes to is not what would go.
    fromBob({ thread: 'three' });
    const desk = createDesk(assistantConfig());
    const again = desk.neverRead('@shop.example', 'terminal', asked.text);
    expect(again).toMatchObject({ ok: false, said: expect.stringContaining('the 3 mails') });
    expect(desk.neverRead('@shop.example', 'terminal', again.text).ok).toBe(true);
    expect(body(rows[0])).toBeNull();
  });
});

describe('an answer to them that the owner said yes to', () => {
  const WHY = `Quail no longer reads mail from ${BOB}, so it can't tell whether they have written again.`;
  /** A reply in Bob's conversation that is held, planned for a time when `at` is given. */
  function held(o: { at?: number; to?: string } = {}) {
    const at: Record<string, string> = o.at === undefined ? {} : { at: new Date(o.at).toISOString() };
    const thread = { ...mail('See you there.', o.to ?? BOB).args, thread: 'lunch', ...at };
    const row = propose({ tool: 'mail', args: thread }, {
      ...{ state: 'held', due: o.at ?? NOW + 60_000, by: 'owner', on: 'terminal' },
    } as never);
    return row.id;
  }

  it('asks again, says why, and is told of once', () => {
    fromBob();
    const planned = held({ at: NOW + DAY });
    watchPlanned(NOW);
    const told = unread();
    expect(store.readEffect(planned)).toMatchObject({ state: 'waiting', why: WHY });
    expect(told.text).toContain('1 answer you had said yes to waits for your yes again.');
    expect(newsOfPlanned(NOW + 1, true)).toEqual([]);
    expect(oldCards(NOW + 3 * DAY, 9)).not.toContain(planned);
    expect(JSON.stringify(store.readEffect(planned)?.shown)).toContain('See you there.');
  });

  it('leaves what goes to others, in another conversation, as it is', () => {
    fromBob();
    const other = propose({ tool: 'mail', args: { to: ANA, text: 'Yes.', thread: 'golf' } }, {
      ...{ state: 'held', due: NOW + 60_000, by: 'owner', on: 'terminal' },
    } as never);
    unread();
    expect(stateOf(other.id)).toBe('held');
  });
});

it('looks the mails of others up by their number, and never reads the whole inbox for them', () => {
  const plan = getDb().prepare(`EXPLAIN QUERY PLAN ${STILL_ASKS}`).all({ ids: '[]' }) as { detail: string }[];
  const mails = plan.map(({ detail }) => detail).filter((detail) => /\bi\b/.test(detail));
  expect(mails).toEqual([expect.stringMatching(/^SEARCH i USING INTEGER PRIMARY KEY/)]);
});
