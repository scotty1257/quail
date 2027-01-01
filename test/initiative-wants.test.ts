import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Label } from '../src/autonomy/label';
import { OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import { type Config, readConfig } from '../src/config';
import { factsOf } from '../src/initiative/deliver';
import { lineOf, NO_MODEL_READS } from '../src/initiative/look';
import { DELIVER, DIGEST, nudgesRunner } from '../src/initiative/nudges';
import { LOOKS_PER_DAY } from '../src/initiative/sort';
import { MISSING_JOB, type Said, seeToWishes, understood, unfit, wishesDue } from '../src/initiative/wants';
import type { AssistantNotice, InboxItem, Job } from '../src/keeper/types';
import type { MailIn } from '../src/mail/data';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import * as nudges from '../src/store/nudges';
import {
  addNudge,
  addTone,
  addWant,
  type NewNudge,
  type NewWant,
  nudgesAbout,
  readNudge,
  refuseNotice,
} from '../src/store/nudges';
import { realTempDir } from './helpers';

vi.mock('../src/store/nudges', async (real) => {
  const actual = await real<typeof nudges>();
  return { ...actual, addNudge: vi.fn(actual.addNudge) };
});

/**
 * Wishes (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 7): what code takes of what a model made of
 * the owner's words, and what becomes of a wish: met once, missing once, and never both. No model is anywhere here.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Monday 28 December 2026, or another day, on this Mac's clock. */
const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(10);
const SHOP = 'faktura@vattenfall.se';

describe('what the words may ask for', () => {
  const SAID: Said = { about: 'mail', who: '', when: 'soon', every: false, by: '' };
  const made = (words: string, said: Partial<Said> = {}, now = NOW, hasSummaries = true) =>
    understood(words, { ...SAID, ...said }, { now, hasSummaries });
  const want = (words: string, said: Partial<Said> = {}, now = NOW): NewWant => {
    const u = made(words, said, now);
    if ('problem' in u) throw new Error(u.problem);
    return u.want;
  };
  const problem = (words: string, said: Partial<Said> = {}, now = NOW, hasSummaries = true) => {
    const u = made(words, said, now, hasSummaries);
    return 'problem' in u ? u.problem : undefined;
  };

  it('stores the words as typed, for a name from anybody, once, at a pause, for 90 days', () => {
    expect(want('the invoice from Vattenfall comes', { who: 'Vattenfall' })).toEqual({
      ...{ words: 'the invoice from Vattenfall comes', channel: 'break', again: false },
      ...{ label: OWNER_SAID, until: NOW + 90 * DAY },
    });
  });

  it('takes a sender only when it stands in the words, whole', () => {
    expect(want('mail from ana@example.com', { who: 'ana@example.com' }).who).toBe('ana@example.com');
    // The model names a wider sender, another one, one nobody wrote, or none.
    for (const who of ['example.com', 'eve@evil.example', 'ample.com', ''])
      expect(want('mail from ana@example.com', { who }).who, who).toBe('ana@example.com');
    for (const who of ['vattenfall.se', 'eve@evil.example', '@gmail.com'])
      expect(want('the invoice from Vattenfall comes', { who }).who, who).toBeUndefined();
    expect(want('mail from @Vattenfall.SE', {}).who).toBe('vattenfall.se');
    expect(want('the file report.pdf comes', {}).who).toBeUndefined();
  });

  it('asks again rather than choosing among senders, or reading half an address', () => {
    expect(problem('mail from ana@example.com or bo@example.com', { who: 'ana@example.com' })).toMatch(/one address/);
    for (const words of ['mail from ána@example.com', 'mail from ana@exämple.com', 'mail from ana@localhost'])
      expect(problem(words), words).toMatch(/can't read the address/);
    expect(want('mail from müller.de', { who: 'ller.de' }).who).toBeUndefined();
  });

  it('is loud only when the words ask for it and name an address or a domain', () => {
    const loud = { when: 'at_once' } as const;
    expect(want('mail from vattenfall.se, wake me', { ...loud, who: 'vattenfall.se' }).channel).toBe('now');
    expect(want('mail from vattenfall.se', { ...loud, who: 'vattenfall.se' }).channel).toBe('break');
    expect(want("mail from vattenfall.se, but don't wake me", loud).channel).toBe('break');
    expect(want('the invoice from Vattenfall, at once', { ...loud, who: 'Vattenfall' }).channel).toBe('break');
  });

  it('is for every time only when the words say so', () => {
    expect(want('the invoice comes', { every: true }).again).toBe(false);
    expect(want('every invoice that comes', { every: true }).again).toBe(true);
    expect(want('every invoice that comes').again).toBe(false);
  });

  it('ends the day at its midnight on this Mac’s clock, in whole milliseconds', () => {
    const { missingBy, until } = want('it comes by 8 January', { by: '2027-01-08' });
    expect(missingBy).toBe(new Date(2027, 0, 9).getTime());
    expect(Number.isInteger(missingBy) && Number.isInteger(until)).toBe(true);
    // Today still counts until it is over.
    expect(want('it comes today', { by: '2026-12-28' }, at(23, 59)).missingBy).toBe(at(0, 0, 29));
    // By date and not by 24 hours, where the clock changes in between.
    expect(want('it comes', { by: '2027-03-28' }).missingBy).toBe(new Date(2027, 2, 29).getTime());
    const late = want('it comes', { by: '2027-03-28' });
    expect(late.until).toBeGreaterThan(late.missingBy ?? 0);
  });

  it('refuses a day that is past, far off or none', () => {
    for (const by of ['2026-12-27', '2027-04-30', '2026-02-30', 'Friday', '0'])
      expect(problem('it comes', { by }), by).toBe(
        "Quail didn't understand the day. Write it like 8 January, at most 90 days ahead.",
      );
  });

  it('says what it can’t watch for, and that there is no summary', () => {
    expect(problem('it rains', { about: 'other' })).toBe(
      'Quail can only watch your mail for now. For a day or a time, ask for a reminder or a schedule.',
    );
    expect(problem('it comes', { when: 'summary' }, NOW, false)).toMatch(/assistant\.digests/);
    expect(want('it comes', { when: 'summary' }).channel).toBe('digest');
  });

  it('takes no words that are empty, pasted, long or partly unseen', () => {
    expect(unfit('  ')).toMatch(/^Say what to tell you about/);
    expect(unfit('one\ntwo')).toMatch(/one line/);
    expect(unfit('one\u2028two')).toMatch(/one line/);
    expect(unfit('x'.repeat(301))).toMatch(/300 characters/);
    expect(unfit('the invoice\u202e comes')).toMatch(/nobody can see/);
    expect(unfit('the invoice from Vattenfall comes')).toBeUndefined();
  });

  it('says on the card all that is stored', () => {
    const lines = (words: string, said: Partial<Said>) => {
      const u = made(words, said);
      return 'problem' in u ? u.problem : u.lines;
    };
    expect(
      lines('the invoice from vattenfall.se comes by 8 January, wake me', {
        ...{ who: 'vattenfall.se', when: 'at_once', by: '2027-01-08' },
      }),
    ).toEqual([
      'Your words: "the invoice from vattenfall.se comes by 8 January, wake me".',
      'Mail from anyone at vattenfall.se counts, when it is proven to come from there.',
      'Quail tells you at once. Also at night.',
      'Once: after that quail stops watching for it.',
      "If it hasn't come by the end of Friday 8 January 2027, quail tells you that.",
      'Quail watches your mail for it until Sunday 28 March 2027.',
    ]);
    expect(lines('the invoice from Vattenfall comes, at once', { who: 'Vattenfall', when: 'at_once' })).toEqual(
      expect.arrayContaining([
        "Quail can't check who calls themselves Vattenfall, so mail from anybody counts, when a model finds that it is what you mean.",
        'Quail tells you at the next pause in what you do. Not at night: anyone can call themselves Vattenfall. Name an address or a domain, such as vattenfall.se, if it may wake you.',
      ]),
    );
    // A name the model made up is not repeated.
    expect(JSON.stringify(lines('the invoice comes', { who: 'Evil Corp' }))).not.toContain('Evil');
  });
});

describe('what becomes of a wish', () => {
  let config: Config;
  let shown: AssistantNotice[];
  let mails = 0;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const home = realTempDir('wants-home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'config'));
    vi.stubEnv('QUAIL_DB', join(realTempDir('wants-db'), 'quail.db'));
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(
      configPath(),
      [
        ...['[assistant]', 'on = true', 'initiative = true', 'quietHours = "22:00-7:30"', 'digests = "8:00, 18:00"'],
        ...['[sources]', 'mail = true', ''],
      ].join('\n'),
    );
    config = readConfig(configPath());
    store.startRunning(NOW);
    shown = [];
    mailRead(NOW);
  });
  afterEach(() => {
    closeDb();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** The mailbox was read at this time. */
  const mailRead = (looked: number) =>
    getDb()
      .prepare(
        `INSERT INTO sources (name, state, cursor, looked, changed) VALUES ('mail', 'ok', '{}', :looked, :looked)
         ON CONFLICT (name) DO UPDATE SET looked = :looked`,
      )
      .run({ looked });

  const wished = (o: Partial<NewWant> = {}, now = NOW) =>
    addWant(
      {
        ...{ words: 'the invoice from vattenfall.se comes', who: 'vattenfall.se', channel: 'break', again: false },
        ...{ label: OWNER_SAID, until: now + 90 * DAY },
        ...o,
      },
      now,
    );
  const BY = { missingBy: at(0, 0, 30) };
  const stateOf = (id: number) => getDb().prepare('SELECT state FROM wants WHERE id = ?').get(id)?.state;

  function mailFrom(o: { address?: string; came?: number; got?: number; proven?: boolean; sorted?: boolean } = {}) {
    mails++;
    const { address = SHOP, came = Date.now(), got = came, proven = true, sorted = true } = o;
    const data: MailIn = {
      ...{ uid: mails, validity: 1, from: address, to: ['me@example.com'], cc: [], messageId: `m${mails}@x` },
      ...{ references: [], files: [], proven, ...(sorted && { sorted: 'digest' as const }) },
    };
    const label: Label = { writers: [`mail:${address}`], holds: { mail: [] } };
    const row = { source: 'mail', external: `in:m${mails}`, kind: 'mail.new', at: came, thread: `t${mails}` } as const;
    store.addToInbox(
      { ...row, title: 'Your invoice', body: 'Here.', data: data as never, label, who: `mail:${address}` },
      got,
    );
    const item = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE external = ?').get(row.external));
    if (!item) throw new Error('not written');
    return item;
  }
  const topic = (item: InboxItem) => `mail:${item.thread}`;

  /** What a look tells of a mail, as the tool `tell` writes it. */
  function told(item: InboxItem, want: number | undefined, o: Partial<NewNudge> = {}): number {
    const id = addNudge(
      {
        ...{ key: `look:${item.id}`, cause: `look:${item.id}`, topic: topic(item), kind: 'want', title: 'The invoice' },
        ...{ person: item.who as never, label: item.label, woke: [item.id], ...(want !== undefined && { want }) },
        ...{ said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours' }, at: item.at, ...o },
      },
      Date.now(),
    );
    if (id === undefined) throw new Error('not written');
    return id;
  }
  /** The line sorting writes for a mail. */
  const sortedLine = (item: InboxItem, why?: string) =>
    addNudge(
      lineOf(
        { item, data: item.data as MailIn, person: item.who as never },
        { kind: 'news', worth: 'digest', ...(why && { why }) },
      ),
      Date.now(),
    ) ?? 0;
  const lookIs = (item: InboxItem, state: 'waiting' | 'done') => {
    store.wake('initiative', topic(item), { due: Date.now(), inbox: item.id }, Date.now());
    getDb().prepare('UPDATE jobs SET state = ? WHERE ref = ?').run(state, topic(item));
  };

  const runner = () =>
    nudgesRunner(config, {
      now: () => Date.now(),
      presence: () => ({ state: 'pause', since: Date.now() - 15_000, back: Date.now() - MINUTE }),
      show: (n) => void shown.push(n),
    });
  /** One pass of the keeper at this time: what is due, one after the other. Gives what was due. */
  async function pass(now: number): Promise<string[]> {
    vi.setSystemTime(now);
    const refs = [...(runner().due?.(now, { catchingUp: false }) ?? [])];
    for (const ref of refs) {
      const job: Job = { id: 0, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] };
      await runner().run(job, { signal: new AbortController().signal });
    }
    return refs;
  }
  const missingLines = () =>
    getDb()
      .prepare("SELECT title, body, state FROM nudges WHERE key LIKE 'want|%|missing'")
      .all()
      .map((row) => ({ ...row }));
  const titles = () => shown.flatMap((n) => (n.what === 'nudge' ? [n.title] : []));

  it('is met when the owner was told, and not when it was only found', async () => {
    const id = wished();
    const n = told(mailFrom(), id);
    await pass(NOW);
    expect(titles()).toEqual(['The invoice']);
    expect(readNudge(n)?.state).toBe('shown');
    // The app may still say that macOS didn't show it.
    await pass(NOW + 5000);
    expect(stateOf(id)).toBe('open');
    await pass(NOW + 2 * MINUTE);
    expect(stateOf(id)).toBe('met');
    expect(await pass(NOW + 3 * MINUTE)).toEqual([]);
  });

  it('is not met by a notification macOS did not show', async () => {
    const id = wished();
    told(mailFrom(), id);
    await pass(NOW);
    expect(titles()).toEqual(['The invoice']);
    refuseNotice(Number(getDb().prepare('SELECT max(id) AS id FROM notices').get()?.id));
    await pass(NOW + 2 * MINUTE);
    expect(stateOf(id)).toBe('open');
  });

  it('found at 22:40 is told at 8:00, without a word that it has not come', async () => {
    const id = wished({ missingBy: at(0, 0, 29) });
    vi.setSystemTime(at(22, 40));
    told(mailFrom(), id);
    await pass(at(22, 40));
    mailRead(at(0, 5, 29));
    await pass(at(0, 6, 29));
    await pass(at(7, 45, 29));
    await pass(at(8, 0, 29));
    await pass(at(8, 1, 29));
    expect(missingLines()).toEqual([]);
    // Once: in the summary or as a notification, never both.
    const n = nudgesAbout(`mail:t${mails}`)[0];
    expect(n.shown).toBeDefined();
    expect(titles().length + Number(n.digest !== undefined)).toBe(1);
    expect(stateOf(id)).toBe('met');
  });

  it('says once that the day passed, in the morning, and goes on watching', async () => {
    const id = wished(BY);
    expect(await pass(at(23, 59, 29))).not.toContain(MISSING_JOB);
    // Nobody has read the mailbox since.
    expect(await pass(at(0, 1, 30))).not.toContain(MISSING_JOB);
    mailRead(at(0, 2, 30));
    expect(await pass(at(0, 3, 30))).toContain(MISSING_JOB);
    expect(shown).toEqual([]);
    expect(missingLines()).toEqual([
      {
        title: 'It hasn\'t come: "the invoice from vattenfall.se comes"',
        body: 'You asked to be told by Tuesday 29 December 2026. Quail goes on watching until Sunday 28 March 2027.',
        state: 'new',
      },
    ]);
    await pass(at(7, 40, 30));
    await pass(at(8, 0, 30));
    await pass(at(9, 0, 30));
    await pass(at(12, 0, 30));
    const [line] = nudgesAbout(`want:${id}`);
    expect(titles().length + Number(line.digest !== undefined)).toBe(1);
    expect(stateOf(id)).toBe('open');
  });

  it('is still told when it comes after the day passed', async () => {
    const id = wished(BY);
    mailRead(at(0, 2, 30));
    await pass(at(9, 0, 30));
    expect(missingLines()).toHaveLength(1);
    vi.setSystemTime(at(15, 0, 30));
    told(mailFrom(), id);
    await pass(at(15, 0, 30));
    await pass(at(15, 1, 30));
    await pass(at(15, 2, 30));
    expect(titles()).toContain('The invoice');
    expect(stateOf(id)).toBe('met');
    expect(missingLines()).toMatchObject([{ state: 'ended' }]);
  });

  it('comes at night after the day passed: only that it came is told', async () => {
    const id = wished(BY);
    mailRead(at(0, 2, 30));
    await pass(at(0, 3, 30));
    vi.setSystemTime(at(3, 0, 30));
    told(mailFrom(), id);
    await pass(at(3, 0, 30));
    await pass(at(7, 45, 30));
    expect(missingLines()).toMatchObject([{ state: 'ended' }]);
    expect(titles().join()).not.toContain("hasn't come");
  });

  it('two mails that fit: the first meets it, the second is told as what it is', async () => {
    const id = wished();
    const [one, two] = [mailFrom(), mailFrom()];
    const [first, second] = [told(one, id), told(two, id, { title: 'The reminder' })];
    seeToWishes(config, NOW);
    expect(readNudge(first)).toMatchObject({ want: id, kind: 'want' });
    expect(readNudge(second)).toMatchObject({ want: undefined, kind: 'news' });
    // And when the first was told long ago, as for a wish that is met.
    for (const minutes of [0, 1, 2]) await pass(NOW + minutes * MINUTE);
    const third = told(mailFrom(), id);
    seeToWishes(config, NOW + MINUTE);
    expect(readNudge(third)?.want).toBeUndefined();
  });

  it('tells each of them when it is for every time', () => {
    const id = wished({ again: true });
    const both = [told(mailFrom(), id), told(mailFrom(), id)];
    seeToWishes(config, NOW);
    expect(both.map((n) => readNudge(n)?.want)).toEqual([id, id]);
  });

  it('is not met by a mail that was here before it was made, but by one that was only on its way', () => {
    const [before, onItsWay] = [mailFrom({ came: NOW - HOUR }), mailFrom({ came: NOW - MINUTE, got: NOW + MINUTE })];
    const id = wished({ again: true });
    const [old, fresh] = [told(before, id), told(onItsWay, id)];
    seeToWishes(config, NOW + MINUTE);
    expect(readNudge(old)?.want).toBeUndefined();
    expect(readNudge(fresh)?.want).toBe(id);
  });

  it('is missing after all when a later look took back what was found', async () => {
    const id = wished(BY);
    const item = mailFrom();
    told(item, id);
    nudges.withdrawNudges(topic(item), { now: NOW, shown: false, acted: false, why: 'A newer mail came.' });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(missingLines()).toHaveLength(1);
    expect(missingLines()[0].body).toContain("Mail came from vattenfall.se, but quail didn't find it in there.");
    expect(stateOf(id)).toBe('open');
  });

  describe('met by address', () => {
    it('has a look at a mail from there that sorting said nothing of, once', () => {
      wished();
      const item = mailFrom();
      const n = sortedLine(item);
      seeToWishes(config, NOW);
      seeToWishes(config, NOW);
      const jobs = getDb().prepare("SELECT ref, state FROM jobs WHERE runner = 'initiative'").all();
      expect(jobs.map((j) => ({ ...j }))).toEqual([{ ref: topic(item), state: 'waiting' }]);
      expect(readNudge(n)?.said.by).toBe('sort');
    });

    it('has none at a mail that only says it is from there, is from elsewhere, was here before, or is unwanted', () => {
      const before = mailFrom({ came: NOW - HOUR });
      wished();
      for (const item of [
        before,
        mailFrom({ proven: false }),
        mailFrom({ address: 'faktura@vattenfall.se.evil.example' }),
        mailFrom({ address: 'faktura@notvattenfall.se' }),
      ])
        sortedLine(item);
      addTone({ kind: '', person: `mail:${SHOP}`, say: 'never', said: 'Never.' }, NOW);
      sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(getDb().prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(0);
    });

    it('says by code whom it is from when no model may read it, at most at a pause, and goes on', async () => {
      const id = wished({ channel: 'now', ...BY });
      const item = mailFrom();
      lookIs(item, 'done');
      const n = sortedLine(item, NO_MODEL_READS);
      seeToWishes(config, NOW);
      expect(readNudge(n)).toMatchObject({
        ...{ title: `From ${SHOP}: Your invoice`, want: id, kind: 'want', said: { by: 'rule' } },
        body: `${NO_MODEL_READS} It may be what you wait for: "the invoice from vattenfall.se comes".`,
      });
      const line = readNudge(n);
      if (!line) throw new Error('gone');
      expect(factsOf(line, config, NOW).wish).toEqual({ channel: 'now', who: 'vattenfall.se', told: false, woken: 0 });
      await pass(NOW);
      expect(readNudge(n)?.channel).toBe('break');
      await pass(NOW + MINUTE);
      expect(stateOf(id)).toBe('open');
      // A second one that day is a line in the summary.
      const again = mailFrom();
      lookIs(again, 'done');
      const second = sortedLine(again, NO_MODEL_READS);
      seeToWishes(config, NOW + MINUTE);
      expect(readNudge(second)?.said.by).toBe('sort');
      // Something did come from there, so nothing says that it hasn't.
      mailRead(at(9, 0, 30));
      await pass(at(9, 1, 30));
      expect(missingLines()).toEqual([]);
    });

    it('never wakes the owner with such a line', async () => {
      wished({ channel: 'now' });
      vi.setSystemTime(at(23));
      const item = mailFrom();
      lookIs(item, 'done');
      sortedLine(item, NO_MODEL_READS);
      await pass(at(23));
      await pass(at(23, 5));
      expect(shown).toEqual([]);
    });

    it('wakes them with what a look found, when the wish may', async () => {
      const id = wished({ channel: 'now' });
      vi.setSystemTime(at(23));
      told(mailFrom(), id);
      await pass(at(23));
      expect(titles()).toEqual(['The invoice']);
    });

    it('keeps to the looks of a day', () => {
      wished();
      for (let i = 0; i < LOOKS_PER_DAY; i++) store.wake('initiative', `mail:x${i}`, { due: NOW }, NOW);
      const n = sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(readNudge(n)?.said.by).toBe('rule');
    });
  });

  it('waits with the day for a mail that is still to be looked into', async () => {
    wished(BY);
    vi.setSystemTime(at(23, 59, 29));
    const item = mailFrom();
    lookIs(item, 'waiting');
    mailRead(at(9, 0, 30));
    expect(await pass(at(9, 1, 30))).not.toContain(MISSING_JOB);
  });

  it('does not claim that nothing came when it could not read the mail', async () => {
    wished({ ...BY, who: undefined, words: 'the invoice comes' });
    mailFrom({ sorted: false });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(missingLines()).toMatchObject([
      {
        title: 'Quail can\'t say whether it came: "the invoice comes"',
        body: "You asked to be told by Tuesday 29 December 2026. It couldn't read 1 mail. Look there yourself.",
      },
    ]);
  });

  it('says so a day later when the mailbox could not be read since', async () => {
    wished(BY);
    expect(await pass(at(9, 0, 30))).not.toContain(MISSING_JOB);
    expect(await pass(at(9, 0, 31))).toContain(MISSING_JOB);
    expect(missingLines()[0].title).toMatch(/^Quail can't say whether it came/);
  });

  it('is in the summary when it was asked for there', async () => {
    wished({ ...BY, channel: 'digest' });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(titles()).toEqual([]);
    await pass(at(18, 0, 30));
    const body = String(getDb().prepare('SELECT body FROM digests ORDER BY id DESC').get()?.body);
    expect(body).toContain('"nudges":[');
    expect(nudgesAbout('want:1')[0].digest).toBeDefined();
  });

  it('stops after its time, and the summary says so a week before, once', async () => {
    const id = wished({ until: NOW + 6 * DAY });
    await pass(NOW);
    await pass(NOW + MINUTE);
    const [line] = nudgesAbout(`want:${id}`);
    expect(line).toMatchObject({
      ...{ title: 'Quail stops watching on 3 January: "the invoice from vattenfall.se comes"', channel: 'digest' },
      want: undefined,
    });
    expect(wishesDue(NOW + DAY)).toBe(false);
    await pass(NOW + 6 * DAY);
    expect(stateOf(id)).toBe('lapsed');
    expect(nudgesAbout(`want:${id}`)).toHaveLength(1);
  });

  it('says that a wish it can’t use any more has to be written again', () => {
    wished({ ...BY, label: UNLABELLED });
    mailRead(at(9, 0, 30));
    seeToWishes(config, at(9, 1, 30));
    expect(missingLines()).toMatchObject([{ body: 'Write it again with /tell-me-when.' }]);
  });

  it('goes on with the others when one can’t be written about', () => {
    wished(BY);
    wished({ ...BY, words: 'the second' });
    mailRead(at(9, 0, 30));
    vi.mocked(addNudge).mockImplementationOnce(() => {
      throw new Error('full');
    });
    expect(seeToWishes(config, at(9, 1, 30))).toContain('Not written: 1: full');
    expect(missingLines()).toHaveLength(1);
  });

  it('has nothing to do without wishes, while the sources catch up, or with initiative off', () => {
    expect(wishesDue(NOW)).toBe(false);
    wished({ missingBy: NOW - HOUR, until: NOW + 90 * DAY });
    const due = (catchingUp: boolean) => runner().due?.(NOW, { catchingUp });
    expect(due(false)).toContain(MISSING_JOB);
    expect(due(true)).not.toContain(MISSING_JOB);
    config.assistant.initiative = false;
    expect(due(false)).toEqual([]);
  });

  it('comes before the summary and the notifications of the same pass', () => {
    wished({ missingBy: NOW - HOUR });
    told(mailFrom(), undefined);
    const refs = runner().due?.(NOW, { catchingUp: false }) ?? [];
    expect(refs.indexOf(MISSING_JOB)).toBeLessThan(refs.indexOf(DELIVER));
    expect(refs).not.toContain(DIGEST);
  });
});
