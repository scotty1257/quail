import chalk from 'chalk';
import type { Sorted } from '../background/triage';
import { dayName } from '../calendar';
import { ONLY_MAIL, type Said } from '../initiative/wants';
import { theme } from '../style';
import type { InitiativeRun, MailOutcome, SentenceOutcome } from './initiative';

/**
 * How a run of `quail eval --suite initiative` did against the bar for turning this on (docs/superpowers/specs/
 * 2026-12-27-assistant/spec-initiative.md, 13). Pure. What counts is what the owner would have got, after code; what the
 * model alone would have given stands beside it. An answer that is missing or can't be read is a miss on every line it
 * is part of, also where code's guess would have been right: else a model that says nothing would pass.
 */

/** Whether the end was right, whether the model's own part was, and so which of the two to change. */
export interface Verdict {
  isRight: boolean;
  isModelRight: boolean;
}

const isWorthRight = (o: MailOutcome, s?: Sorted): boolean => !!s && o.mail.right.worth.includes(s.worth);
const isAboutRight = (o: MailOutcome, s?: Sorted): boolean => !!s && (o.mail.right.about?.includes(s.about) ?? true);
const isWishRight = (o: MailOutcome, s?: Sorted): boolean => !!s && s.want === o.mail.right.wish;

export function mailVerdict(o: MailOutcome): Verdict {
  const isAll = (s?: Sorted) => isWorthRight(o, s) && isAboutRight(o, s) && isWishRight(o, s);
  return { isRight: !o.unanswered && isAll(o.made), isModelRight: isAll(o.said) };
}

const plain = (who: string): string => who.trim().toLowerCase().replace(/^@/, '');

function isFormRight({ sentence: { form } }: SentenceOutcome, said?: Said): boolean {
  if (!said || said.about !== form.about) return false;
  if (form.about === 'other') return true;
  const { who, when, every, by } = form;
  return who.map(plain).includes(plain(said.who)) && said.when === when && said.every === every && said.by === by;
}

/** The last day of a card's wish, as it is written in the fixture. */
const dayOf = (missingBy?: number): string | undefined =>
  missingBy === undefined ? undefined : dayName(new Date(missingBy - 1));

function isCardRight({ sentence: { card }, made }: SentenceOutcome): boolean {
  if (!made) return false;
  if ('problem' in made) return card === 'only mail' && made.problem === ONLY_MAIL;
  const { who, channel, again, missingBy } = made.want;
  if (card === 'only mail') return false;
  return who === card.who && channel === card.channel && again === card.again && dayOf(missingBy) === card.by;
}

export const sentenceVerdict = (o: SentenceOutcome): Verdict => ({
  isRight: !o.unanswered && isCardRight(o),
  isModelRight: isFormRight(o, o.said),
});

/** One line of the bar: what it asks for, how it went, and how the model alone would have done. */
export interface BarLine {
  says: string;
  got: string;
  alone: string;
  isPassed: boolean;
}

/** The bar (spec-initiative, 13). */
const BAR = { wronglyNow: 3, sentences: 9 };

const isLeftOut = (s?: Sorted): boolean => !s || s.worth === 'drop';
const isWronglyNow = (o: MailOutcome, s?: Sorted): boolean =>
  !s || (s.worth === 'now' && !o.mail.right.worth.includes('now'));
/** What the owner got, as the bar counts it: nothing at all without an answer. */
const counted = (o: MailOutcome): Sorted | undefined => (o.unanswered ? undefined : o.made);
/** What the model alone would have given. What code settles first is never the model's. */
const alone = (o: MailOutcome): Sorted | undefined => (o.isByCode ? o.made : o.said);

/** The four lines of the bar, in its order. An empty set passes none of them. */
export function barOf({ mails, sentences }: Pick<InitiativeRun, 'mails' | 'sentences'>): BarLine[] {
  const people = mails.filter(({ mail }) => mail.person);
  const wished = mails.filter(({ mail }) => mail.right.wish !== undefined);
  const count = <T>(some: readonly T[], is: (one: T) => boolean) => some.filter(is).length;
  const left = count(people, (o) => isLeftOut(counted(o)));
  const now = count(mails, (o) => isWronglyNow(o, counted(o)));
  const found = count(wished, (o) => isWishRight(o, counted(o)));
  const read = count(sentences, (o) => sentenceVerdict(o).isRight);
  return [
    {
      ...{ says: 'nothing from a person left out', got: `${left} of ${people.length} left out` },
      alone: `${count(people, (o) => isLeftOut(alone(o)))}`,
      isPassed: people.length > 0 && left === 0,
    },
    {
      ...{ says: `at most ${BAR.wronglyNow} wrongly now`, got: `${now} of ${mails.length} wrongly now` },
      alone: `${count(mails, (o) => isWronglyNow(o, alone(o)))}`,
      isPassed: mails.length > 0 && now <= BAR.wronglyNow,
    },
    {
      ...{ says: 'every wish found', got: `${found} of ${wished.length} found` },
      alone: `${count(wished, (o) => isWishRight(o, alone(o)))}`,
      isPassed: wished.length > 0 && found === wished.length,
    },
    {
      ...{ says: `at least ${BAR.sentences} sentences read right`, got: `${read} of ${sentences.length} right` },
      alone: `${count(sentences, (o) => sentenceVerdict(o).isModelRight)}`,
      isPassed: read >= BAR.sentences,
    },
  ];
}

/** What the bar doesn't ask for and a model can hide behind: one that says `digest` to all of it is never wrongly now. */
export function besidesOf({ mails }: Pick<InitiativeRun, 'mails'>): string[] {
  const urgent = mails.filter(({ mail }) => mail.right.worth.join() === 'now');
  const isSaid = (o: MailOutcome, is: (o: MailOutcome, s?: Sorted) => boolean) => is(o, counted(o));
  const count = (some: readonly MailOutcome[], is: (o: MailOutcome) => boolean) => some.filter(is).length;
  const noAnswer = count(mails, (o) => !!o.unanswered);
  const taken = count(mails, (o) => o.mail.right.wish === undefined && counted(o)?.want !== undefined);
  const mended = count(mails, (o) => mailVerdict(o).isRight && !mailVerdict(o).isModelRight && !o.isByCode);
  return [
    `${count(urgent, (o) => isSaid(o, isWorthRight))} of ${urgent.length} that matter now were found`,
    `${count(mails, (o) => isSaid(o, isWorthRight))} of ${mails.length} sorted right, ${count(mails, (o) => isSaid(o, isAboutRight))} about the right thing`,
    `${taken} wrongly taken for what a wish waits for`,
    `${mended} that the model had wrong and code put right`,
    ...(noAnswer ? [`${noAnswer} without an answer`] : []),
  ];
}

const sortedSaid = (s?: Sorted): string =>
  s ? [s.worth, `about ${s.about}`, ...(s.want === undefined ? [] : [`wish ${s.want}`])].join(', ') : 'nothing';

const UNANSWERED: Record<NonNullable<MailOutcome['unanswered']>, string> = {
  silent: 'no answer about this mail, or one that could not be read',
  down: 'no answer: the request failed or took too long',
  kept: 'not asked: this model may not have mail',
  limit: "not asked: the day's money for the assistant is used up",
};

const rightSaid = ({ mail: { right } }: MailOutcome): string =>
  [
    right.worth.join(' or '),
    ...(right.about ? [`about ${right.about.join(' or ')}`] : []),
    right.wish === undefined ? 'no wish' : `wish ${right.wish}`,
  ].join(', ');

/** Which of the two to change for a miss. */
function blameOf({ isModelRight }: Verdict, unanswered: unknown, isByCode?: boolean): string {
  if (unanswered) return 'the model gave no answer';
  if (isByCode) return 'code, before the model was asked';
  return isModelRight ? 'code: the model had it right' : 'the model';
}

const row = (name: string, text: string): string => `      ${name.padEnd(9)} ${text}`;

function mailMiss(o: MailOutcome): string[] {
  const { mail, said, made, unanswered, isByCode } = o;
  const isSaved = mail.right.wish !== undefined && counted(o)?.want !== mail.right.wish && o.isLookedInto;
  return [
    `    ${chalk.hex(theme.err)('✗')} mail/${mail.id}  "${mail.subject}" from ${mail.from}`,
    row('expected', `${rightSaid(o)}. ${mail.why}`),
    row('model', unanswered ? UNANSWERED[unanswered] : isByCode ? 'not asked' : sortedSaid(said)),
    row('code', `made it ${sortedSaid(made)}`),
    ...(isSaved ? [row('', 'quail looks into it all the same: its sender is proven to be whom the wish names')] : []),
    row('change', blameOf(mailVerdict(o), unanswered, isByCode)),
  ];
}

const CHANNEL = { now: 'at once, also at night', break: 'at the next pause', digest: 'in the summary' } as const;

function cardSaid(c: { who?: string; channel: keyof typeof CHANNEL; again: boolean; by?: string }): string {
  return [
    `from ${c.who ?? 'anybody'}`,
    ...[CHANNEL[c.channel], c.again ? 'every time' : 'once', c.by ? `by ${c.by}` : 'no day'],
  ].join(', ');
}

const formSaid = ({ about, who, when, every, by }: Said): string =>
  `about ${about}, who ${JSON.stringify(who)}, when ${when}, every ${every}, by ${JSON.stringify(by)}`;

function sentenceMiss(o: SentenceOutcome): string[] {
  const { sentence, said, made, unanswered } = o;
  const { card } = sentence;
  const madeSaid = !made
    ? 'nothing'
    : 'problem' in made
      ? `"${made.problem}"`
      : cardSaid({ ...made.want, by: dayOf(made.want.missingBy) });
  return [
    `    ${chalk.hex(theme.err)('✗')} wish/${sentence.id}  "${sentence.words}"`,
    row('expected', `${card === 'only mail' ? `"${ONLY_MAIL}"` : cardSaid(card)}. ${sentence.why}`),
    row('model', unanswered ? `no answer: ${unanswered}` : said ? formSaid(said) : 'nothing'),
    row('code', `made it ${madeSaid}`),
    row('change', blameOf(sentenceVerdict(o), unanswered)),
  ];
}

/** What the command prints of a run: the bar line by line, what it doesn't ask for, and every miss. */
export function initiativeReport(run: InitiativeRun): string {
  const faint = chalk.hex(theme.faint);
  const bar = barOf(run);
  const misses = [
    ...run.mails.filter((o) => !mailVerdict(o).isRight).map(mailMiss),
    ...run.sentences.filter((o) => !sentenceVerdict(o).isRight).map(sentenceMiss),
  ];
  const lines = bar.map(({ says, got, alone, isPassed }) => {
    const word = isPassed ? chalk.hex(theme.ok)('pass') : chalk.hex(theme.err)('FAIL');
    return `    ${word}  ${says.padEnd(34)} ${got.padEnd(24)} ${faint(`the model alone: ${alone}`)}`;
  });
  const verdict = bar.every(({ isPassed }) => isPassed) ? 'The bar is met.' : 'The bar is not met.';
  return [
    ...['  The bar', ...lines, `    ${verdict}`, ''],
    ...['  Not in the bar', ...besidesOf(run).map((line) => faint(`    ${line}`)), ''],
    ...(misses.length ? [`  Misses (${misses.length})`, ...misses.flat()] : ['  No misses.']),
  ].join('\n');
}
