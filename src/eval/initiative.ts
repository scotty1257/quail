import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import fixture from '../../test/fixtures/initiative/items.json';
import { answersFor, type NotSorted, type Sorted, takenOf } from '../background/triage';
import { type Config, DEFAULTS, routeModel } from '../config';
import { type Came, cameOf } from '../initiative/initiative';
import { beforeSorting, codeSays, type WishFacts, wishesFor } from '../initiative/sort';
import { askWish, type Said, type Understood, wishFrom } from '../initiative/wants';
import type { InboxItem } from '../keeper/types';
import { receivedRow } from '../mail/parse';
import { fastModel } from '../models/providerstart';
import { readyModel } from '../models/ready';
import { getDb } from '../store/db';
import { noteWritten } from '../store/nudges';
import { needScratchDb, recordPath, type TaskResult } from './index';
import { mailVerdict, sentenceVerdict } from './initiativescore';

/**
 * `quail eval --suite initiative` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 13): how well a model
 * sorts the owner's mail, finds what they wait for, and reads what they type after /tell-me-when. The mails are made up
 * and go the way of real ones: read by the mail source's code, sorted by the runner's, in its requests. So a changed
 * prompt or rule is measured without a change here. What the model said is kept apart from what code made of it, since
 * those are two different things to mend.
 */

const worth = z.enum(['now', 'digest', 'drop']);
const about = z.enum(['reply', 'date', 'money', 'travel', 'other']);

const mail = z.strictObject({
  id: z.string(),
  from: z.string(),
  /** The owner, when left out. */
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  subject: z.string(),
  text: z.string(),
  /** When it was sent, and when it came if that was much later. On this Mac's clock, as all times here. */
  at: z.string(),
  came: z.string().optional(),
  /** How often the owner wrote to them. Such a mail answers one of the owner's, which is what proves the person. */
  written: z.int().positive().optional(),
  /** False: the owner's server couldn't tell who sent it. */
  proven: z.literal(false).optional(),
  /** More headers: what says that a program sent it, or that it went to many. */
  headers: z.record(z.string(), z.string()).optional(),
  /** Somebody wrote it themselves, to the owner or to people they are one of. It may never be left out. */
  person: z.literal(true).optional(),
  /** What is right. Two answers where both are fair; no `about` where it changes nothing. */
  right: z.strictObject({
    worth: z.array(worth).min(1),
    about: z.array(about).min(1).optional(),
    wish: z.int().optional(),
  }),
  why: z.string(),
});
export type EvalMail = z.infer<typeof mail>;

const form = z.union([
  z.strictObject({ about: z.literal('other') }),
  z.strictObject({
    about: z.literal('mail'),
    who: z.array(z.string()).min(1),
    when: z.enum(['at_once', 'soon', 'summary']),
    every: z.boolean(),
    by: z.string(),
  }),
]);

const sentence = z.strictObject({
  id: z.string(),
  words: z.string(),
  /** What the model should fill in. */
  form,
  /** What the owner's card should then hold: made by code from the form. */
  card: z.union([
    z.literal('only mail'),
    z.strictObject({
      channel: z.enum(['digest', 'break', 'now']),
      again: z.boolean(),
      who: z.string().optional(),
      by: z.string().optional(),
    }),
  ]),
  why: z.string(),
});
export type EvalSentence = z.infer<typeof sentence>;

const evalItems = z.strictObject({
  about: z.string(),
  /** The moment it is for the sentences: "Friday" has to be the same day in every run. */
  now: z.string(),
  owner: z.string(),
  wishes: z.array(z.strictObject({ id: z.int(), words: z.string(), who: z.string().optional() })),
  mails: z.array(mail),
  sentences: z.array(sentence),
});
export type EvalItems = z.infer<typeof evalItems>;

/** The made-up mails, wishes and sentences. Throws when the file has something else in it. */
export const readItems = (): EvalItems => evalItems.parse(fixture);

/** A time without a zone is read on this Mac's clock, so the headings the model reads are the same everywhere. */
export const timeOf = (text: string): number => new Date(text).getTime();

const TRUST = 'mx.home.example';
const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1);
const addressIn = (from: string): string => /<([^>]+)>/.exec(from)?.[1] ?? from;

/** The mail as the mail source hands it over, and the row its code makes of it. */
export function itemOf(m: EvalMail, id: number, owner: string): InboxItem {
  const from = addressIn(m.from);
  const at = timeOf(m.at);
  const got = m.came ? timeOf(m.came) : at + 60_000;
  const proof = m.proven === false ? 'dmarc=fail' : 'dmarc=pass';
  const answered = `${m.id}.before@${domainOf(owner)}`;
  const headers: [string, string][] = [
    ['authentication-results', `${TRUST}; ${proof} header.from=${domainOf(from)}`],
    ...[['from', m.from] as [string, string], ['to', (m.to ?? [owner]).join(', ')] as [string, string]],
    ...(m.cc ? [['cc', m.cc.join(', ')] as [string, string]] : []),
    ...[['subject', m.subject] as [string, string], ['message-id', `<${m.id}@${domainOf(from)}>`] as [string, string]],
    ...(m.written ? [['in-reply-to', `<${answered}>`] as [string, string]] : []),
    ...Object.entries(m.headers ?? {}).map(([name, value]): [string, string] => [name.toLowerCase(), value]),
  ];
  const row = receivedRow(
    { uid: id, at, read: false, headers, text: m.text, files: [] },
    {
      ...{ now: got, isOld: false, trust: TRUST, validity: 1 },
      before: () => (m.written ? [{ title: m.subject, body: '', writers: ['owner'] }] : []),
      sentTo: (name) => (m.written && name === answered ? [from] : []),
    },
  );
  return { ...row, id, got };
}

/** Forgets whom an earlier run had the owner write to, and writes down whom these mails say they wrote to. */
function notePeople(items: EvalItems): void {
  needScratchDb();
  getDb().exec('DELETE FROM correspondents');
  const counts = new Map<string, number>();
  for (const m of items.mails) if (m.written) counts.set(addressIn(m.from), m.written);
  const at = timeOf(items.now) - 7 * 24 * 3_600_000;
  for (const [address, written] of counts) for (let i = 0; i < written; i++) noteWritten([{ address }], at);
}

/** Why there is nothing to judge: what sorting says of it, or that the answer had nothing usable about this mail. */
export type Unanswered = NotSorted | 'silent';

export interface MailOutcome {
  mail: EvalMail;
  /** What the model said. None when it wasn't asked, or gave no usable answer. */
  said?: Sorted;
  /** What code made of it. Also there when the model left the mail out: then it is code's guess. */
  made?: Sorted;
  /** Set when there is no answer: a miss, whatever code made of it. */
  unanswered?: Unanswered;
  /** Code settled it before any model was asked. */
  isByCode?: true;
  /** Its sender is proven to be whom the wish it meets names, so `deliver` has it looked into all the same. */
  isLookedInto: boolean;
}

export interface SentenceOutcome {
  sentence: EvalSentence;
  said?: Said;
  /** What the owner's card holds, or what code tells them instead. */
  made?: Understood | { problem: string };
  /** Why there is no answer, as the owner would read it. */
  unanswered?: string;
  seconds: number;
}

export interface InitiativeRun {
  /** The model that sorted, and the one that read the sentences. */
  models: { sorts: string; reads: string };
  mails: MailOutcome[];
  sentences: SentenceOutcome[];
  /** How long sorting all of the mails took. */
  sortSeconds: number;
}

/** One mail that the runner's code has gone through up to the model. */
function outcomeOf(m: EvalMail, came: Came, wishes: readonly WishFacts[], said?: Sorted, taken?: Sorted): MailOutcome {
  const wish = wishes.filter(({ id }) => id === m.right.wish);
  return {
    mail: m,
    ...(said && { said }),
    ...(taken && { made: codeSays(taken, came.facts, wishes) }),
    isLookedInto: wishesFor(wish, came.facts.sender).some(({ who }) => who !== undefined),
  };
}

/** Sorts the mails as the runner does (sortMail in src/initiative/initiative.ts), and keeps both halves of the answer. */
export async function sortMails(config: Config, items: EvalItems, signal: AbortSignal): Promise<MailOutcome[]> {
  const wishes: WishFacts[] = items.wishes.map(({ id, who }) => ({ id, ...(who && { who }) }));
  const all = items.mails.map((m, i) => {
    const came = cameOf(itemOf(m, i + 1, items.owner), []);
    if (!came) throw new Error(`The mail ${m.id} in items.json is none that quail would sort.`);
    return { m, came, before: beforeSorting(came.facts, wishes) };
  });
  const toSort = all.filter(({ before }) => before.do === 'sort').map(({ came }) => came.item);
  const words = items.wishes.map(({ id, words }) => ({ id, words }));
  const found = await answersFor(config, toSort, words, signal).catch(() => ({
    said: new Map<number, Sorted>(),
    left: new Map(toSort.map(({ id }) => [id, 'down' as const])),
  }));
  const taken = takenOf(toSort, found);
  return all.map(({ m, came, before }) => {
    const { id } = came.item;
    if (before.do !== 'sort')
      return { ...outcomeOf(m, came, wishes), made: { id, worth: 'drop', about: 'other' }, isByCode: true };
    const said = found.said.get(id);
    const unanswered = found.left.get(id) ?? (said ? undefined : 'silent');
    return { ...outcomeOf(m, came, wishes, said, taken.said.get(id)), ...(unanswered && { unanswered }) };
  });
}

/** Has the model read one sentence, as /tell-me-when does. */
export async function readSentence(
  config: Config,
  s: EvalSentence,
  now: number,
  signal: AbortSignal,
): Promise<SentenceOutcome> {
  const started = Date.now();
  const answer = await askWish(config, s.words, { now: () => now, signal }).catch(() => ({
    problem: 'no-model' as const,
    text: 'The model took too long.',
  }));
  const seconds = (Date.now() - started) / 1000;
  if ('problem' in answer) return { sentence: s, unanswered: answer.text, seconds };
  return { sentence: s, said: answer.got, made: wishFrom(config, s.words, answer, now), seconds };
}

/** Which model does what. Left out: as quail is set up, where the fast model sorts and the assistant's reads. */
export function modelsFor(config: Config, named?: string): InitiativeRun['models'] {
  const sorts = routeModel(config, named ?? config.models.fast);
  const reads = routeModel(config, named ?? (config.models.assistant || config.models.chat));
  return { sorts, reads };
}

/**
 * The owner's settings with what the suite needs: these models, a mail server that proves senders, summaries, and leave
 * for a hosted model to have mail, since none of this mail is anybody's.
 */
const configFor = (config: Config, { sorts, reads }: InitiativeRun['models']): Config => ({
  ...config,
  models: { ...config.models, fast: sorts, assistant: reads },
  share: { ...config.share, mail: true },
  mail: { ...config.mail, trust: TRUST },
  assistant: { ...config.assistant, digests: DEFAULTS.assistant.digests },
});

/** How long all the sorting, and each sentence, may take before it counts as no answer. */
const SORT_MS = 15 * 60_000;
const READ_MS = 4 * 60_000;

/** Runs the suite on one choice of models. Throws when a model can't run at all, before anything is measured. */
export async function runInitiative(
  config: Config,
  models: InitiativeRun['models'],
  log: (line: string) => void,
  items = readItems(),
): Promise<InitiativeRun> {
  notePeople(items);
  const cfg = configFor(config, models);
  await readyModel(cfg, models.sorts, { log });
  // A server of the owner's that holds the GPU takes the fast model's work, and then another model would be measured.
  const sorter = fastModel(cfg);
  if (sorter !== models.sorts)
    throw new Error(`Mail would be sorted by ${sorter} now, and not by ${models.sorts}. Stop its server, or name it.`);
  const started = Date.now();
  const mails = await sortMails(cfg, items, AbortSignal.timeout(SORT_MS));
  const sortSeconds = (Date.now() - started) / 1000;
  log(`  sorted ${mails.length} mails in ${sortSeconds.toFixed(1)}s`);
  const sentences: SentenceOutcome[] = [];
  for (const s of items.sentences)
    sentences.push(await readSentence(cfg, s, timeOf(items.now), AbortSignal.timeout(READ_MS)));
  log(`  read ${sentences.length} sentences in ${sentences.reduce((sum, s) => sum + s.seconds, 0).toFixed(1)}s`);
  return { models, mails, sentences, sortSeconds };
}

/** The run as the other suites save theirs, so `quail eval compare` can compare two: one result for each item. */
export function resultsOf({ models, mails, sentences, sortSeconds }: InitiativeRun): TaskResult[] {
  const common = { suite: 'initiative', tokens: 0 };
  return [
    ...mails.map((o) => ({
      ...{ ...common, model: models.sorts, task: `mail/${o.mail.id}`, pass: mailVerdict(o).isRight },
      // The model gets them together, so no mail has a time of its own.
      seconds: sortSeconds / mails.length,
      ...(o.unanswered && { error: o.unanswered }),
    })),
    ...sentences.map((o) => ({
      ...{ ...common, model: models.reads, task: `wish/${o.sentence.id}`, pass: sentenceVerdict(o).isRight },
      ...{ seconds: o.seconds, ...(o.unanswered && { error: o.unanswered }) },
    })),
  ];
}

/** `--record`: every answer with what code made of it, as <dir>/<model>/initiative/run-0.json. */
export function recordRun(dir: string, run: InitiativeRun): string {
  const file = recordPath(dir, run.models.sorts, 'initiative', 0);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
  return file;
}
