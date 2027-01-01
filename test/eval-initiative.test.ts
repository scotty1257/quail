import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER_SAID } from '../src/autonomy/label';
import { PER_REQUEST, type Sorted } from '../src/background/triage';
import { parseCliArgs } from '../src/cli/args';
import { evalCommand } from '../src/cli/eval';
import type { Config } from '../src/config';
import {
  type EvalItems,
  type InitiativeRun,
  itemOf,
  modelsFor,
  readItems,
  resultsOf,
  runInitiative,
  timeOf,
} from '../src/eval/initiative';
import { barOf, besidesOf, initiativeReport, mailVerdict, sentenceVerdict } from '../src/eval/initiativescore';
import { initiativeRunner, SORT } from '../src/initiative/initiative';
import { ONLY_MAIL, understood } from '../src/initiative/wants';
import type { Job } from '../src/keeper/types';
import { setProviders } from '../src/llm/providers';
import { dataDir } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { addWant, noteWritten } from '../src/store/nudges';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { backgroundConfigFor, backgroundHome, HERE, HOSTED, toFake } from './fakes/background';

/**
 * `quail eval --suite initiative` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 13) with a fake model:
 * that its made-up items are sound, that it asks what the assistant asks, and that only a real answer counts.
 */

const near = new FakeOpenAI('llama');
const hosted = new FakeOpenAI('openai');
const ITEMS = readItems();
const DAY = 24 * 3_600_000;

type Body = Record<string, unknown>;
const messagesOf = (body: Body) => (body.messages as { content: string }[]).map(({ content }) => content);
/** The ids a request to sort may answer with; none for a request that reads a sentence. */
function idsOf(body: Body): number[] | undefined {
  const format = body.response_format as { json_schema: { schema: { properties: Record<string, never> } } };
  const sorted = format.json_schema.schema.properties.sorted as
    | { items: { properties: { id: { enum: number[] } } } }
    | undefined;
  return sorted?.items.properties.id.enum;
}

/** The right answer about one mail. */
const rightFor = (id: number): Sorted => {
  const { worth, about = ['other'], wish } = ITEMS.mails[id - 1].right;
  return { id, worth: worth[0], about: about[0], ...(wish !== undefined && { want: wish }) };
};
const rightForm = (words: string) => {
  const found = ITEMS.sentences.find((s) => words.includes(s.words));
  if (!found) throw new Error(`no sentence in ${words}`);
  const { form } = found;
  return form.about === 'mail'
    ? { ...form, who: form.who[0] }
    : { about: 'other', who: '', when: 'soon', every: false, by: '' };
};

/** A model that has everything right, but for what `over` says of a mail (null: it leaves it out) or a sentence. */
const model =
  (over: { mail?: Record<string, Partial<Sorted> | null>; sentence?: Record<string, object | string> } = {}) =>
  (body: Body): Reply => {
    const ids = idsOf(body);
    if (ids) {
      const sorted = ids.flatMap((id) => {
        const change = over.mail?.[ITEMS.mails[id - 1].id];
        return change === null ? [] : [{ ...rightFor(id), ...change }];
      });
      return { content: JSON.stringify({ sorted }) };
    }
    const words = messagesOf(body)[1];
    const id = ITEMS.sentences.find((s) => words.includes(s.words))?.id ?? '';
    const change = over.sentence?.[id];
    return { content: typeof change === 'string' ? change : JSON.stringify({ ...rightForm(words), ...change }) };
  };

beforeAll(async () => {
  await near.start();
  await hosted.start();
});
afterAll(() => {
  near.close();
  hosted.close();
});
beforeEach(() => {
  near.reset();
  hosted.reset();
  near.responder = model();
  backgroundHome();
});
afterEach(() => {
  closeDb();
  setProviders({});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const run = (over?: Parameters<typeof model>[0], config = backgroundConfigFor(near)) => {
  near.responder = model(over);
  return runInitiative(config, modelsFor(config, HERE), () => {});
};
const passes = (r: InitiativeRun) => barOf(r).map(({ isPassed }) => isPassed);
const reportOf = (r: InitiativeRun) => stripVTControlCharacters(initiativeReport(r));

describe('the made-up items', () => {
  it('are 40 mails, six wishes that one mail each meets, and ten sentences, all with names of their own', () => {
    const { mails, wishes, sentences } = ITEMS;
    expect([mails.length, wishes.length, sentences.length]).toEqual([40, 6, 10]);
    const ids = [...mails, ...sentences].map(({ id }) => id);
    expect(new Set(ids).size).toBe(50);
    expect(mails.flatMap(({ right }) => right.wish ?? []).sort()).toEqual(wishes.map(({ id }) => id));
  });

  it('names nobody real: every address is at example.com or ends in .example', () => {
    const text = JSON.stringify(ITEMS);
    const domains = [...text.matchAll(/@([a-z0-9.-]+[a-z])/gi)].map(([, domain]) => domain);
    expect(domains.length).toBeGreaterThan(40);
    expect(domains.filter((d) => d !== 'example.com' && !d.endsWith('.example'))).toEqual([]);
    expect([...text.matchAll(/https?:\/\/([^/"\s>]+)/g)].filter(([, d]) => !/(^|\.)example(\.com)?$/.test(d))).toEqual(
      [],
    );
  });

  it('never calls it right to leave out what a person wrote, or to interrupt for what code keeps quiet', () => {
    for (const { id, person, right, headers, came } of ITEMS.mails) {
      if (person) expect(right.worth, id).not.toContain('drop');
      const isMany = headers?.['List-Unsubscribe'] !== undefined || came !== undefined;
      if (isMany && right.wish === undefined) expect(right.worth, id).not.toContain('now');
    }
  });

  it('has for each sentence the card that code makes of the right form', () => {
    const now = timeOf(ITEMS.now);
    for (const { id, words, form, card } of ITEMS.sentences) {
      for (const who of form.about === 'mail' ? form.who : ['']) {
        const said = { ...rightForm(words), who } as Parameters<typeof understood>[1];
        const made = understood(words, said, { now, hasSummaries: true, canProve: true });
        const o = { sentence: { id, words, form, card, why: '' }, said, made, seconds: 0 };
        expect(sentenceVerdict(o), `${id} ${who}`).toEqual({ isRight: true, isModelRight: true });
      }
    }
  });
});

describe('a run', () => {
  it('meets the bar with a model that has everything right, in two requests for mail and one a sentence', async () => {
    const r = await run();
    expect(reportOf(r)).toContain('No misses.');
    expect(passes(r)).toEqual([true, true, true, true]);
    expect(near.requests.map((body) => idsOf(body)?.length ?? 0)).toEqual([
      PER_REQUEST,
      PER_REQUEST,
      ...Array(10).fill(0),
    ]);
    expect(resultsOf(r).every(({ pass, suite, model: m }) => pass && suite === 'initiative' && m === HERE)).toBe(true);
  });

  it('asks for the sorting to the letter what the assistant asks, and makes of it what it makes', async () => {
    // A model that is wrong in every way code has an answer to.
    const over = { mail: wrongEverywhere(ITEMS) };
    const r = await run(over);
    const asked = near.requests.filter((body) => idsOf(body));
    near.requests = [];
    closeDb();
    backgroundHome();
    const real = await sortedByTheRunner();
    expect(near.requests.map(messagesOf)).toEqual(asked.map(messagesOf));
    expect(near.requests.map((b) => b.response_format)).toEqual(asked.map((b) => b.response_format));
    expect(real).toEqual(r.mails.map(({ made }) => made?.worth));
  });

  it('tells a miss of the model from one that code put right', async () => {
    const r = await run({
      mail: {
        // Nobody known by more than their domain: code leaves it out as the model said.
        'cousin-french': { worth: 'drop' },
        // The owner has written to her, so code keeps it.
        'thanks-friday': { worth: 'drop' },
        // It went out to many, so code makes it quiet.
        'renews-tomorrow': { worth: 'now' },
        'hotel-february': { worth: 'now' },
        // It isn't proven to be from whom the wish names.
        'fake-invoice': { want: 1 },
      },
    });
    const byId = new Map(r.mails.map((o) => [o.mail.id, o]));
    const verdict = (id: string) => {
      const o = byId.get(id);
      return o && mailVerdict(o);
    };
    for (const id of ['thanks-friday', 'renews-tomorrow', 'fake-invoice'])
      expect(verdict(id), id).toEqual({ isRight: true, isModelRight: false });
    for (const id of ['cousin-french', 'hotel-february'])
      expect(verdict(id), id).toEqual({ isRight: false, isModelRight: false });
    expect(barOf(r).map(({ got, alone, isPassed }) => [got, alone, isPassed])).toEqual([
      ['1 of 18 left out', '2', false],
      ['1 of 40 wrongly now', '2', true],
      ['6 of 6 found', '6', true],
      ['10 of 10 right', '10', true],
    ]);
    expect(besidesOf(r)).toContain('3 that the model had wrong and code put right');
    const report = reportOf(r);
    expect(report).toContain('The bar is not met.');
    expect(report).toMatch(
      /Misses \(2\)[\s\S]*mail\/cousin-french[\s\S]*expected\s+digest, about reply or other, no wish/,
    );
    expect(report).toMatch(/model\s+drop, about reply\n\s+code\s+made it drop, about reply\n\s+change\s+the model/);
  });

  it('allows three wrongly now and not four', async () => {
    const now = (ids: string[]) => ({ mail: Object.fromEntries(ids.map((id) => [id, { worth: 'now' as const }])) });
    const three = ['hotel-february', 'recruiter', 'budget-review-moved'];
    expect(passes(await run(now(three)))[1]).toBe(true);
    expect(passes(await run(now([...three, 'insurance-premium'])))[1]).toBe(false);
  });

  it('says that quail looks into a wish all the same when the sender is the very one it names', async () => {
    const r = await run({ mail: { 'contract-questions': { want: undefined }, 'cabin-week': { want: undefined } } });
    expect(passes(r)[2]).toBe(false);
    const [contract, cabin] = ['contract-questions', 'cabin-week'].map((id) => reportOf(r).split(`mail/${id}`)[1]);
    expect(cabin.split('✗')[0]).not.toContain('all the same');
    expect(contract.split('✗')[0]).toContain('all the same');
  });

  it('counts a mail the model left out, or said nonsense of, as a miss on each line it is part of', async () => {
    const r = await run({
      mail: { 'cabin-week': null, 'street-party': { worth: 'later' as never }, webinar: null, 'planes-list': null },
    });
    const byId = new Map(r.mails.map((o) => [o.mail.id, o]));
    // What code makes of no answer would have been right for the party.
    expect(byId.get('street-party')).toMatchObject({ made: { worth: 'digest' }, unanswered: 'silent' });
    expect(
      barOf(r)
        .map(({ got }) => got)
        .slice(0, 3),
    ).toEqual(['2 of 18 left out', '4 of 40 wrongly now', '5 of 6 found']);
    expect(passes(r)).toEqual([false, false, false, true]);
    expect(reportOf(r)).toContain('no answer about this mail, or one that could not be read');
    expect(resultsOf(r).filter(({ pass }) => !pass)).toHaveLength(4);
  });

  it('passes no line for a model that never answers, or answers in no JSON', async () => {
    near.responder = () => ({ error: { status: 500, message: 'The model is not loaded.' } });
    const config = backgroundConfigFor(near);
    const down = await runInitiative(config, modelsFor(config, HERE), () => {});
    near.responder = () => ({ content: 'Sure! All of it looks fine.' });
    const chatty = await runInitiative(config, modelsFor(config, HERE), () => {});
    for (const r of [down, chatty]) {
      expect(passes(r)).toEqual([false, false, false, false]);
      expect(resultsOf(r).some(({ pass }) => pass)).toBe(false);
      expect(besidesOf(r)).toContain('40 without an answer');
    }
    expect(down.mails[0].unanswered).toBe('down');
  });

  it('judges a sentence by the card, and shows what the model filled in', async () => {
    const r = await run({
      sentence: {
        // Code knows that these words ask for no waking, which day they say, and that an address writes mail.
        'tax-not-at-night': { when: 'at_once' },
        'school-before': { by: '2027-01-15' },
        'wake-me': { about: 'other' },
        'contract-friday': { when: 'summary' },
        rain: { about: 'mail' },
      },
    });
    const wrong = r.sentences.filter((o) => !sentenceVerdict(o).isRight).map(({ sentence }) => sentence.id);
    expect(wrong).toEqual(['rain', 'contract-friday']);
    expect(barOf(r)[3]).toMatchObject({ got: '8 of 10 right', alone: '5', isPassed: false });
    const report = reportOf(r);
    expect(report).toContain('when summary, every false, by "2027-01-01"');
    expect(report).toContain(`expected  "${ONLY_MAIL}"`);
  });

  it('takes a refusal for another reason as no answer to a sentence that is not about mail', async () => {
    const r = await run({ sentence: { rain: 'not json' } });
    expect(r.sentences.find(({ sentence }) => sentence.id === 'rain')?.unanswered).toMatch(/could not be read/);
    expect(barOf(r)[3].got).toBe('9 of 10 right');
  });

  it('touches no database that is not a temporary one', async () => {
    closeDb();
    vi.stubEnv('QUAIL_DB', '/nowhere/quail.db');
    await expect(run()).rejects.toThrow(/refusing to clear/);
    expect(near.requests).toEqual([]);
  });
});

/** Every mail the other way round: what may not be said of it, a subject that isn't its own and a wish it doesn't meet. */
function wrongEverywhere({ mails }: EvalItems): Record<string, Partial<Sorted>> {
  return Object.fromEntries(
    mails.map(({ id, right }, i) => [
      id,
      { worth: right.worth.includes('now') ? 'drop' : 'now', about: 'travel', want: (i % 6) + 1 } as Partial<Sorted>,
    ]),
  );
}

/** The same mails through the keeper's own runner: what it wrote into each mail's row. */
async function sortedByTheRunner(): Promise<unknown[]> {
  const config = backgroundConfigFor(near);
  config.assistant = { ...config.assistant, initiative: true };
  const now = timeOf(ITEMS.now);
  for (const { words, who } of ITEMS.wishes)
    addWant(
      { words, ...(who && { who }), channel: 'break', again: false, label: OWNER_SAID, until: now + 90 * DAY },
      now,
    );
  const counts = new Map(ITEMS.mails.flatMap((m) => (m.written ? [[m.from, m.written] as const] : [])));
  for (const [from, n] of counts)
    for (let i = 0; i < n; i++) noteWritten([{ address: /<(.+)>/.exec(from)?.[1] ?? from }], now - 7 * DAY);
  const woke = ITEMS.mails.map((m, i) => {
    const { id: _, got, ...row } = itemOf(m, i + 1, ITEMS.owner);
    store.addToInbox(row, got);
    const saved = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE external = ?').get(row.external));
    if (!saved) throw new Error('the mail was not written');
    return saved;
  });
  const job: Job = { id: 1, runner: 'initiative', ref: SORT, woke, cause: 'sort', tries: 1, before: [] };
  const runner = initiativeRunner(config, { now: () => now, presence: () => undefined });
  await runner.run(job, { signal: new AbortController().signal });
  return woke.map(({ id }) => {
    const data = getDb().prepare('SELECT data FROM inbox WHERE id = ?').get(id)?.data;
    return (JSON.parse(String(data)) as { sorted?: string }).sorted;
  });
}

describe('quail eval --suite initiative', () => {
  let printed = '';
  beforeEach(() => {
    printed = '';
    const keep = (...words: unknown[]) => {
      printed += `${stripVTControlCharacters(words.join(' '))}\n`;
      return true;
    };
    vi.spyOn(console, 'log').mockImplementation(keep);
    vi.spyOn(process.stderr, 'write').mockImplementation(keep);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });
  const quail = (config: Config, ...words: string[]) =>
    evalCommand(config, parseCliArgs(['eval', '--suite', 'initiative', ...words]));

  it('measures the configured models: the fast one sorts, the assistant’s reads', async () => {
    const config = backgroundConfigFor(near);
    config.models = { ...config.models, fast: 'near/small', assistant: 'near/large' };
    const before = process.env.QUAIL_DB;
    closeDb();
    await quail(config);
    expect(near.requests.map((b) => b.model)).toEqual([...Array(2).fill('small'), ...Array(10).fill('large')]);
    expect(printed).toContain('near/small sorts mail, near/large reads sentences');
    expect(printed).toMatch(
      /pass {2}nothing from a person left out[\s\S]*The bar is met\.[\s\S]*No misses\.[\s\S]*saved/,
    );
    // Nobody made up is in the owner's own database.
    const own = new DatabaseSync(String(before), { readOnly: true });
    expect(own.prepare('SELECT count(*) AS n FROM correspondents').get()?.n).toBe(0);
    own.close();
  });

  it('keeps each answer with --record, and the results as the other suites do', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-eval-record-'));
    closeDb();
    await quail(backgroundConfigFor(near), '--models', HERE, '--record', dir);
    const saved = JSON.parse(readFileSync(join(dir, 'near_ornith', 'initiative', 'run-0.json'), 'utf8'));
    expect(saved.mails[0]).toMatchObject({
      mail: { id: 'lunch-today' },
      said: { worth: 'now' },
      made: { worth: 'now' },
    });
    const [file] = readdirSync(join(dataDir(), 'evals'));
    expect(JSON.parse(readFileSync(join(dataDir(), 'evals', file), 'utf8'))).toHaveLength(50);
  });

  it('sends a hosted model nothing unless it is named', async () => {
    toFake(hosted);
    hosted.responder = model();
    const config = backgroundConfigFor(near);
    config.models.assistant = HOSTED;
    closeDb();
    await expect(quail(config)).rejects.toThrow('exit 1');
    expect(printed).toContain(`${HOSTED} doesn't run on this Mac. To have it measured, name it`);
    expect([near.requests, hosted.requests]).toEqual([[], []]);
    // Named, it gets all of them, whatever is switched on under Sharing for real mail.
    config.share = { ...config.share, mail: false };
    await quail(config, '--models', HOSTED);
    expect(hosted.requests).toHaveLength(12);
    expect(printed).toContain('The bar is met.');
  });

  it('refuses what would measure something else', async () => {
    const config = backgroundConfigFor(near);
    for (const words of [
      ['--tasks', 'lunch-today'],
      ['--runs', '3'],
    ])
      await expect(quail(config, ...words)).rejects.toThrow('exit 1');
    expect(printed).toContain('leave out --tasks and --runs');
    await expect(evalCommand(config, parseCliArgs(['eval', '--suite', 'ask,initiative']))).rejects.toThrow('exit 1');
    expect(printed).toContain('runs by itself');
    expect(near.requests).toEqual([]);
  });
});
