import { homedir } from 'node:os';
import { type LookAtRows, viewsOf } from '../autonomy/effectview';
import { NUMBERS } from '../autonomy/numbers';
import type { Config } from '../config';
import type { DigestView, InitiativeView, NudgeCan, NudgeView, ToneView, WantView } from '../interaction/assistant';
import { agendaNow } from '../keeper/agenda';
import { runsHere } from '../llm/providers';
import { mailIn } from '../mail/data';
import { parseInbox, readEffect } from '../store/assistant';
import { getDb } from '../store/db';
import {
  type DigestRow,
  digestBefore,
  liveTones,
  type Nudge,
  openWants,
  parseWant,
  readNudge,
  shownNudges,
  type Want,
} from '../store/nudges';
import { headText, plainLine, withoutUnseen } from '../util/text';
import { nextDigestAt } from './deliver';
import { cardsWaiting, didOf, digestWords } from './digest';
import { type DigestBody, parseDigestBody } from './digestbody';
import { canDraft } from './draft';
import { isOwners } from './look';
import { draftButton } from './pressed';
import { canBeSooner } from './tones';
import { UNUSABLE } from './watch';
import type { WishChannel } from './whose';
import { type WhyFacts, whyWords } from './why';

/**
 * What every surface shows of what quail said by itself and why (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 11.1). Security-sensitive: a title, a sender, a place and a wish are text somebody typed, and a
 * terminal prints them. So each leaves here as one line, without a character that nobody can see. Nothing here changes
 * anything.
 */

export type { NudgeView, ToneView, WantView } from '../interaction/assistant';

const DAY = 24 * 3_600_000;
/** As long as a name, an address or a place may be in a sentence of quail's. */
const MOST_IN_A_SENTENCE = 200;

/** A text of somebody else's among quail's own words; undefined when nothing is left of it. */
function named(text: string | undefined): string | undefined {
  const line = plainLine(text ?? '');
  if (!line) return undefined;
  return line.length > MOST_IN_A_SENTENCE ? `${headText(line, MOST_IN_A_SENTENCE - 1)}…` : line;
}

// Why

const MAILS = `SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND source = 'mail'
  AND kind IN ('mail.new', 'mail.old') ORDER BY id`;
const INTERRUPTIONS = 'SELECT count(*) AS n FROM notices WHERE counts = 1 AND went > :since AND went < :until';

/** The address each mail behind it gives as its own, and when it was sent. */
const mailsOf = ({ woke }: Nudge): { from: string; at: number }[] =>
  getDb()
    .prepare(MAILS)
    .all(JSON.stringify(woke))
    .flatMap((row) => parseInbox(row) ?? [])
    .flatMap(({ data, at }) => {
      const from = named(mailIn.safeParse(data).data?.from);
      return from ? [{ from, at }] : [];
    });

/** The title of the meeting that ended when a nudge was no longer kept back, while the calendar still has it. */
function meetingOf({ weighed }: Nudge): string | undefined {
  const end = weighed?.meetingUntil;
  if (end === undefined) return undefined;
  return named(agendaNow({ from: end - DAY, to: end + 1 })?.meetings.find((m) => m.end === end && !m.allDay)?.title);
}

const wantOf = (id: number | undefined): Want | undefined =>
  id === undefined ? undefined : parseWant(getDb().prepare('SELECT * FROM wants WHERE id = ?').get(id));

/** How often quail had interrupted in the day before it chose how to say this. */
function timesBefore({ shown, made }: Nudge): number {
  const until = shown ?? made;
  return Number(
    getDb()
      .prepare(INTERRUPTIONS)
      .get({ since: until - DAY, until })?.n ?? 0,
  );
}

/** What code looks up to explain a nudge, each text in it a line. */
function factsOf(n: Nudge, config: Config): WhyFacts {
  const digestAt = nextDigestAt(config, n.at);
  const mails = mailsOf(n);
  const travel = n.about?.travel;
  return {
    ...(Number.isFinite(digestAt) && { digestAt }),
    meeting: meetingOf(n),
    wish: named(wantOf(n.want)?.words),
    times: timesBefore(n) || NUMBERS.nudges.day,
    from: mails.at(-1)?.from,
    ...(travel && { way: { from: named(travel.from) ?? 'there', seconds: travel.seconds, by: travel.by } }),
    // What sorting or a rule said was read by no model.
    ...(n.said.by === 'model' && { mails }),
    ...(n.said.model && { here: runsHere(config.host, n.said.model) }),
  };
}

/** Why quail said it, and why then. */
export const whyOf = (n: Nudge, config: Config): string[] => {
  const { model, ...said } = n.said;
  return whyWords({ ...n, said: { ...said, ...(model && { model: named(model) }) } }, factsOf(n, config));
};

// What was said

const CARDS = "SELECT * FROM effects WHERE cause = ? AND state = 'waiting' ORDER BY id";
const isFromBefore = ({ key }: Nudge): boolean => key.startsWith('old|');

function canOf(n: Nudge, look: LookAtRows): NudgeCan[] {
  if (n.state !== 'shown') return [];
  const all: [NudgeCan, boolean][] = [
    ['draft', canDraft(n, look.config)],
    ['done', true],
    ['later', true],
    ['quiet', true],
    ['sooner', canBeSooner(n, liveTones())],
  ];
  return all.filter(([, can]) => can).map(([name]) => name);
}

export function nudgeView(n: Nudge, look: LookAtRows): NudgeView {
  const can = canOf(n, look);
  return {
    ...{ id: n.id, title: plainLine(n.title), text: plainLine(n.body ?? ''), at: n.at, kind: n.kind },
    why: whyOf(n, look.config),
    effects: n.cause ? viewsOf(getDb().prepare(CARDS).all(n.cause), look) : [],
    can,
    ...(isFromBefore(n) && { old: true }),
    ...(can.includes('draft') && { draft: draftButton(n) }),
  };
}

// What it watches for, and what it is quiet about

const WHEN: Record<WishChannel, string> = {
  now: 'At once, also at night.',
  break: 'At the next pause in what you do.',
  digest: 'In the next summary.',
};

const wantView = (w: Want): WantView => ({
  ...{ id: w.id, words: plainLine(w.words), until: w.until },
  ...(w.who && { who: plainLine(w.who) }),
  when: isOwners(w) ? `${WHEN[w.channel]}${w.again ? ' Every time.' : ''}` : UNUSABLE,
  ...(w.missingBy !== undefined && { missingBy: w.missingBy }),
});

// The summary

/**
 * All of a summary as lines. What isn't so any more is left out: what was put back, and what no longer goes out because
 * it went or was stopped. The cards are counted now.
 */
function wordsOf(row: DigestRow, body: DigestBody, now: number): string {
  const done = body.did.filter((id) => readEffect(id)?.state === 'done');
  const effect = getDb().prepare('SELECT * FROM effects WHERE id = ?');
  const text = digestWords(body, {
    nudge: readNudge,
    held: (id) => {
      const e = readEffect(id);
      return e?.state === 'held' ? e.shown.title : undefined;
    },
    did: done.map((id) => didOf(effect.get(id))),
    home: homedir(),
    since: row.since,
    waiting: cardsWaiting(now),
    read: { shown: row.shown, now },
  });
  return text.split('\n').map(withoutUnseen).join('\n');
}

/** The last summary, or the last before the one with the id `before`. 'unreadable' when it is there and damaged. */
export function digestView(before: number | undefined, look: LookAtRows): DigestView | 'unreadable' | undefined {
  const row = digestBefore(before);
  if (!row) return undefined;
  const body = parseDigestBody(row.body);
  if (!body) return 'unreadable';
  const lines = body.parts.flatMap(({ nudges }) => nudges).flatMap((id) => readNudge(id) ?? []);
  return {
    ...{ id: row.id, body, shown: row.shown, ...(row.read !== undefined && { read: row.read }) },
    lines: lines.map((n) => nudgeView(n, look)),
    text: wordsOf(row, body, Date.now()),
  };
}

// All of it

/**
 * The last three notifications with a sound. Of several that went up as one only the first counts, so each moment is one.
 * A silent one may not count for another reason than macOS, so it says nothing here.
 */
const LAST_WITH_SOUND = `SELECT max(counts) AS counted FROM notices WHERE way = 'sound' AND went IS NOT NULL
  GROUP BY went ORDER BY went DESC LIMIT 3`;

function isUnseen(): boolean {
  const last = getDb().prepare(LAST_WITH_SOUND).all();
  return last.length === 3 && last.every(({ counted }) => counted === 0);
}

const toneView = ({ id, said, say }: ToneView): ToneView => ({ id, said: plainLine(said), say });

/** Initiative's part of the page; undefined when there is none of it. */
export function initiativeNow(look: LookAtRows): InitiativeView | undefined {
  const told = shownNudges().map((n) => nudgeView(n, look));
  const watching = openWants().map(wantView);
  const quiet = liveTones().map(toneView);
  const digest = digestView(undefined, look);
  if (!told.length && !watching.length && !quiet.length && !digest) return undefined;
  return {
    ...{ told, watching, quiet },
    ...(digest && digest !== 'unreadable' && { digest }),
    ...(isUnseen() && { unseen: true }),
  };
}
