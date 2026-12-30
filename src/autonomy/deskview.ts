import { homedir } from 'node:os';
import { dayNow } from '../background/budget';
import { fastMayReadMail, NOT_SORTED_HERE } from '../background/triage';
import { type Config, sharedKinds } from '../config';
import { sortingTrouble } from '../initiative/initiative';
import type {
  AssistantView,
  GrantView,
  OfferView,
  OutcomeView,
  QuestionView,
  SourceView,
  StarterView,
} from '../interaction/assistant';
import { jobOfRun } from '../keeper/cards';
import { becauseOf } from '../keeper/earlier';
import { keeperLockPath } from '../keeper/lockpath';
import type { KeeperState, SourceName } from '../keeper/types';
import { runsHere } from '../llm/providers';
import {
  ANSWERED,
  type GrantRecord,
  grantRecords,
  OFFERABLE,
  parseEffect,
  parseQuestion,
  parseSource,
  readEffect,
  type SourceRow,
  stateRows,
  TAKEN_BACK,
  tally,
  UNREADABLE,
  worldNow,
} from '../store/assistant';
import { getDb } from '../store/db';
import { isLocked } from '../store/oslock';
import {
  type Allowable,
  alwaysAsks,
  areInForce,
  choicesFor,
  endedLately,
  endOf,
  fromOutcome,
  fromRow,
  fromStarter,
  isAllowable,
  type Look,
  linesOf,
  startersNow,
} from './allowable';
import { type AnsweredCall, coverOf } from './cover';
import type { World } from './decide';
import type { EffectRow } from './effect';
import { dayIn, type LookAtRows, viewsOf } from './effectview';
import { specOf } from './kinds';
import type { DataKind } from './label';
import { missing, OUTCOMES, type Outcome, type SetUp } from './outcomes';
import { asksAbout, enough, RECORD } from './record';
import { clockSaid, minutesSaid } from './said';
import type { Starter } from './starters';
import { type AssistantState, readState, recordingNow } from './state';
import { doesSaid, type Stage, stageSaid } from './words';

/**
 * The Assistant page, put together from the rows (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 16.1). Nothing
 * here changes anything.
 */

/** The row of `assistant_state` with the owner's answer to a question of setup: yes, here or no. */
export const outcomeRow = (name: Outcome['name']): string => `outcome:${name}`;
/** The row that says when the owner last wanted a standing yes to go on, though they often take its acts back. */
export const goOnRow = ({ kind, scope }: { kind: string; scope: string }): string => `goOn:${kind} ${scope}`;

/** The model that does the assistant's own work. */
const assistantModel = ({ models }: Config): string => models.assistant || models.chat;

/** A model that isn't known to run here counts as one that doesn't, as at the door to it (src/llm/share.ts). */
const placed = (config: Config, name: string): SetUp['model'] => ({ name, hosted: !runsHere(config.host, name) });

/** Whether what the assistant's model reads leaves this Mac. */
export const isSentAway = (config: Config): boolean => placed(config, assistantModel(config)).hosted;

/** Whether a model on this Mac can do what an outcome needs, for the owner who lets their data go nowhere else. */
export const hasModelHere = (config: Config): boolean => !placed(config, config.models.chat).hosted;

// What it looks at

type OwnSource = keyof Config['sources'];

const SOURCES: Record<OwnSource, { label: string; holds: readonly ('calendar' | 'mail')[] }> = {
  calendar: { label: 'Calendar', holds: ['calendar'] },
  reminders: { label: 'Reminders', holds: ['calendar'] },
  mail: { label: 'Mail', holds: ['mail'] },
};
const SOURCE_NAMES = Object.keys(SOURCES) as OwnSource[];

const sourceRows = (): Map<string, SourceRow> =>
  new Map(
    getDb()
      .prepare('SELECT * FROM sources')
      .all()
      .flatMap((row) => parseSource(row) ?? [])
      .map((row) => [row.name, row]),
  );

function sourceViews({ sources, share }: Config, rows: Map<string, SourceRow>): SourceView[] {
  return SOURCE_NAMES.map((name) => {
    const row = rows.get(name);
    const { label, holds } = SOURCES[name];
    return {
      ...{ name, label, on: sources[name], state: row?.state ?? 'starting', said: row?.said, looked: row?.looked },
      shared: holds.map((kind) => ({ kind, on: share[kind] })),
    };
  });
}

const isBroken = ({ state }: SourceView): boolean => ['denied', 'offline', 'failed'].includes(state);

// Setup

type Say = NonNullable<OutcomeView['say']>;

/** The question with where the data would go. A model on this Mac sends it nowhere, so that sentence is left out. */
function asked({ asks }: Outcome, model: SetUp['model']): string {
  return model.hosted ? asks.replace('${where}', () => model.name) : asks.replace(/ [^.]*\$\{where\}\.$/, '');
}

/** The question as it is put now, for the desk to compare with what the owner read. */
export const askedNow = (outcome: Outcome, config: Config): string =>
  asked(outcome, placed(config, assistantModel(config)));

function outcomeViews(look: Look, sources: readonly SourceView[]): OutcomeView[] {
  const { config } = look;
  const said = stateRows(OUTCOMES.map(({ name }) => outcomeRow(name)));
  const on = sources.filter((source) => source.on);
  const broken: { [K in SourceName]?: string } = Object.fromEntries(
    on.filter(isBroken).map((source) => [source.name, source.said ?? `Quail can't read your ${source.name} now.`]),
  );
  const model = placed(config, assistantModel(config));
  return OUTCOMES.map((outcome) => {
    const say = said.get(outcomeRow(outcome.name))?.value as Say | undefined;
    const given = fromOutcome(outcome, look);
    const gives = 'problem' in given ? undefined : linesOf(given.all).join('\n') || undefined;
    const view = { name: outcome.name, asks: asked(outcome, model), gives, say };
    if (say !== 'yes' && say !== 'here') return view;
    const runsOn = say === 'here' ? placed(config, config.models.chat) : model;
    const shared: DataKind[] = sharedKinds(config);
    return { ...view, missing: missing(outcome, { model: runsOn, shared, on: on.map(({ name }) => name), broken }) };
  });
}

// Standing yeses

/** Rows that quail did under a standing yes, or began. */
const USED_IN_ALL = `SELECT count(*) AS n, max(decided) AS last FROM effects WHERE grant_id = ?
  AND state IN ('sending', 'done', 'failed', 'unknown', 'undone')`;

const SET_BACK = `SELECT state, changed AS at FROM effects WHERE kind = :kind AND scope = :scope AND changed > :made
  AND state IN ('stopped', 'declined', 'edited', 'unknown') ORDER BY changed DESC LIMIT 1`;

/** How far a standing yes for sending is trusted, with the model that works now. */
function stageOf({ id, kind, scope, made }: GrantRecord, model: string) {
  const own = { kind, scope, by: 'grant', grant: id } as const;
  const setBack = getDb().prepare(SET_BACK).get({ kind, scope, made }) as Stage['setBack'];
  return stageSaid({ tally: tally({ ...own, model }), anyModel: tally(own), setBack, model });
}

/** Whether to ask if it should go on, for one whose acts the owner often puts back. */
function takenBackSaid({ kind, scope, made }: GrantRecord): string | undefined {
  const goneOn = stateRows([goOnRow({ kind, scope })]).get(goOnRow({ kind, scope }))?.changed ?? 0;
  const since = Math.max(made, goneOn);
  const counted = getDb().prepare(TAKEN_BACK).get({ kind, scope, since }) as { runs: number; back: number };
  return asksAbout(counted) ? `You took back ${counted.back} of the last ${counted.runs}. Go on?` : undefined;
}

function grantView(grant: GrantRecord, now: number, world: World, model: string): GrantView {
  const { id, kind, scope, from, mayTell, said, made, perDay, expires, mission } = grant;
  const used = getDb().prepare(USED_IN_ALL).get(id) as { n: number; last: number | null };
  const ended = endOf(grant, now);
  const stage = specOf(kind)?.tier === 'hold' && !ended ? stageOf(grant, model) : undefined;
  return {
    ...{ id, kind, scope, from, mayTell, said, made, perDay, expires, ended },
    ...{ title: doesSaid(grant, homedir()), stage: stage?.stage, trialWhy: stage?.why },
    takenBack: ended ? undefined : takenBackSaid(grant),
    ...{ used: used.n, usedToday: ended ? 0 : world.used(id), lastUsed: used.last ?? undefined },
    mission: mission ?? undefined,
  };
}

// Offers

const isYes = ({ state }: EffectRow): boolean => state !== 'declined';

/** What the owner answered at a place and that isn't asked about each time whatever they allow. */
function answeredAt({ kind, scope }: EffectRow, look: Look): AnsweredCall[] {
  return getDb()
    .prepare(ANSWERED)
    .all({ kind, scope, now: look.now })
    .flatMap((raw) => parseEffect(raw) ?? [])
    .filter((row) => !alwaysAsks(row, look))
    .map((row) => ({ ...row, yes: isYes(row) }));
}

function coversSaid(offer: Allowable, row: EffectRow, look: Look): string {
  const { answered, through, refused } = coverOf(offer.whole, answeredAt(row, look), look.now);
  const covered = `In the last 30 days it would have covered ${through} of the ${answered} you answered`;
  return refused ? `${covered}, and ${refused === 1 ? 'one' : refused} of those you had said no to.` : `${covered}.`;
}

/** How many offers stand on the page at once. */
const MOST_OFFERS = 2;

/** What the owner has said yes to so often that quail offers to stop asking, the newest first. */
function offerViews(look: Look): OfferView[] {
  const offers: OfferView[] = [];
  for (const { kind, scope, effect } of getDb().prepare(OFFERABLE).all({ now: look.now })) {
    if (offers.length === MOST_OFFERS) break;
    const record = tally({ kind: String(kind), scope: String(scope), by: 'owner' });
    const row = enough(record, RECORD.offer) ? readEffect(Number(effect)) : undefined;
    const offer = row && fromRow(row, look);
    if (!row || !offer || !isAllowable(offer)) continue;
    offers.push({
      ...{ from: { effect: row.id }, said: offer.said, stillAsks: offer.stillAsks },
      record: `You have said yes to this ${record.times} times in a row.`,
      covers: coversSaid(offer, row, look),
    });
  }
  return offers;
}

function starterView(starter: Starter, look: Look): StarterView {
  const { name, said, ticked, place } = starter;
  const about = { name, said, ticked };
  if (place) {
    const given = starter.grants('somebody@example.com', { ...look, address: look.config.mail.address || undefined });
    const problem = 'problem' in given ? given.problem : undefined;
    return { ...about, on: false, problem, place: { ...place, choices: choicesFor(starter, look.now) } };
  }
  const given = fromStarter(starter, undefined, look);
  if ('problem' in given) return { ...about, on: false, problem: given.problem };
  const [{ whole }] = given.all;
  const { from, mayTell } = whole;
  return { ...about, on: areInForce(given.all), from, mayTell, gives: linesOf(given.all).join('\n') };
}

// The rest

function questionViews(now: number): QuestionView[] {
  const rows = getDb().prepare("SELECT * FROM questions WHERE state = 'open' AND until > ? ORDER BY id").all(now);
  return rows.map((raw) => {
    const row = parseQuestion(raw);
    if (!row) return { id: Number(raw.id), text: UNREADABLE, choices: [], because: [], until: Number(raw.until) };
    const { id, text, choices, otherwise, until, run, label } = row;
    const job = jobOfRun(run);
    return { id, text, choices, otherwise, until, because: becauseOf(job, label), sessionUid: sessionOf(run) };
  });
}

function sessionOf(run: string | undefined): string | undefined {
  const row = getDb()
    .prepare('SELECT session FROM runs WHERE id = ?')
    .get(run ?? null);
  return typeof row?.session === 'string' ? row.session : undefined;
}

/** What the assistant's work on hosted models cost today, counted as its limit counts it (mayStart). */
function spendingToday({ assistant }: Config, now: number): AssistantView['spending'] {
  const { spent, unknown, most } = dayNow(assistant.spendPerDay, now);
  return { today: spent, unknown, most };
}

const IS_AT_WORK = `SELECT 1 FROM effects WHERE state = 'sending'
  UNION ALL SELECT 1 FROM jobs WHERE state = 'running' LIMIT 1`;

const isAtWork = (): boolean => getDb().prepare(IS_AT_WORK).get() !== undefined;

/** Whether some quail on this Mac is the keeper. One that nobody can ask about isn't known to be at work. */
function hasKeeper(): boolean {
  try {
    return isLocked(keeperLockPath());
  } catch {
    return false;
  }
}

/** `told`: what the keeper in this process says of itself, where there is one. */
function stateOf(on: boolean, { running }: AssistantState, told: KeeperState | undefined): KeeperState {
  if (!on) return 'off';
  if (!running) return 'paused';
  if (told && told !== 'off' && told !== 'paused') return told;
  return hasKeeper() ? 'working' : 'starting';
}

/** "Quail last looked at your mail 2 minutes ago." */
function lookedSaid(sources: readonly SourceView[], now: number): string | undefined {
  const [last] = sources
    .filter(({ on, looked }) => on && looked !== undefined)
    .sort((a, b) => (b.looked ?? 0) - (a.looked ?? 0));
  if (last?.looked === undefined) return undefined;
  const minutes = Math.floor((now - last.looked) / 60_000);
  const when = minutes < 1 ? 'just now' : `${minutesSaid(minutes)} ago`;
  return `Quail last looked at your ${last.name} ${when}.`;
}

function pausedSaid({ paused, replaced }: AssistantState, now: number): string {
  if (replaced !== undefined)
    return `Quail's records were replaced on ${dayIn(replaced, now)}, so it no longer knows what it already sent. Look at what you allow below, then press Resume.`;
  if (!paused) return 'Paused. Press Resume to start.';
  if (paused.until !== undefined) return `Paused until ${clockSaid(paused.until, now)}.`;
  return 'Paused. Nothing is watched, recorded or sent.';
}

function statusSaid(state: KeeperState, saved: AssistantState, sources: readonly SourceView[], now: number): string {
  switch (state) {
    case 'off':
      return 'Off.';
    case 'paused':
      return pausedSaid(saved, now);
    case 'elsewhere':
      return 'Another quail on this Mac is doing the work.';
    case 'starting':
      return 'Starting. It works while Quail is open on this Mac.';
    case 'working':
      return isAtWork()
        ? 'Working on something now.'
        : ['Working.', lookedSaid(sources, now)].filter(Boolean).join(' ');
  }
}

/** Why new mail isn't sorted, while quail should sort it: the fast model may not read it, or didn't answer. */
function sortingSaid(config: Config, now: number): string | undefined {
  if (!config.assistant.initiative || !config.sources.mail) return undefined;
  return fastMayReadMail(config) ? sortingTrouble(now) : NOT_SORTED_HERE;
}

const phoneView = (): AssistantView['phone'] => {
  const keys = getDb().prepare('SELECT device FROM phone_keys ORDER BY made').all();
  // Only the doorbell knows whether it can be reached, and there is none in this process.
  return { reaches: false, devices: keys.map(({ device }) => String(device)) };
};

/** Everything the page shows. `keeper`: what the keeper in this process says of itself. */
export function viewNow(look: LookAtRows, keeper: KeeperState | undefined): Omit<AssistantView, 'rev'> {
  const { now, config } = look;
  const db = getDb();
  const effects = (which: string) => viewsOf(db.prepare(`SELECT * FROM effects WHERE ${which}`).all(), look);
  const saved = readState();
  const sources = sourceViews(config, sourceRows());
  const state = stateOf(config.assistant.on, saved, keeper);
  const model = placed(config, assistantModel(config));
  const world = worldNow(now, model.name);
  const grants = grantRecords(now).filter((grant) => !endOf(grant, now));
  const sorting = state === 'off' ? undefined : sortingSaid(config, now);
  return {
    ...{ now, on: config.assistant.on, state, paused: saved.paused, recordsReplaced: saved.replaced },
    status: statusSaid(state, saved, sources, now),
    // A card whose time is over can stay for a moment until the keeper has taken it back. There is no yes to it.
    waiting: effects(`state = 'waiting' AND expires > ${now} ORDER BY id`),
    questions: questionViews(now),
    held: effects("state = 'held' ORDER BY due, id"),
    unknown: effects("state = 'unknown' ORDER BY id"),
    grants: grants.map((grant) => grantView(grant, now, world, model.name)),
    ended: endedLately(now).map((grant) => grantView(grant, now, world, model.name)),
    offers: offerViews(look),
    starters: startersNow(look).map((starter) => starterView(starter, look)),
    ...{ sources, outcomes: outcomeViews(look, sources), model, mailSetUp: Boolean(config.mail.address) },
    ...(sorting && { sorting }),
    spending: spendingToday(config, now),
    recording: recordingNow(),
    phone: config.assistant.phone ? phoneView() : undefined,
  };
}
