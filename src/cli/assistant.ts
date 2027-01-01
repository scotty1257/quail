import { setTimeout as sleep } from 'node:timers/promises';
import type { AllowFrom, Desk, Told, WishTold } from '../autonomy/desk';
import type { Json } from '../autonomy/digest';
import type { GrantMonth } from '../autonomy/lastmonth';
import { type Config, ensureConfigFile } from '../config';
import { CONFIG_FIELDS, saveField } from '../config/fields';
import { APPROVAL_GRACE_MS } from '../interaction/approvals';
import type {
  AssistantView,
  EffectView,
  GrantView,
  NudgeView,
  OutcomeView,
  StarterView,
} from '../interaction/assistant';
import {
  A_MOMENT_MS,
  asksSaid,
  cameOfIt,
  cardText,
  grantBody,
  grantHint,
  inTerminal,
  isSameCard,
  type Listed,
  noSuchRow,
  numberIn,
  OFFERS,
  pauseEnd,
  receiptParts,
  statusLine,
  waitingLists,
  workingOn,
  wrapped,
} from '../interaction/assistantcard';
import {
  forYouSaid,
  NO_SUMMARY,
  NOTHING_TOLD,
  noSuchNudge,
  type ToldList,
  toldLists,
  toldText,
  watchingList,
  whyText,
  withUndo,
} from '../interaction/assistanttold';
import { configPath } from '../paths';
import { editInEditor } from '../util/editor';
import { wholeNumber } from '../util/number';
import { inOneLine, nameInOneLine } from '../util/text';
import { tellIfLong } from '../util/within';
import type { CliArgs, CliValues } from './args';
import { failWhenPrinted as failAsIs } from './fail';
import { say as sayAsIs } from './print';

/**
 * `quail assistant`: everything the owner can do about what quail does by itself, over the desk (src/autonomy/desk.ts).
 * Security-sensitive: a yes is given here, and the model has a tool that runs commands. So each word that allows anything
 * prints all of what it allows and asks a person at a terminal. A script, a pipe and a command of the model's have none on
 * stdin, and can only look, stop and take away.
 *
 * That doesn't stop a program that makes a terminal of its own (`script`, `expect`) and presses y in it. What stops a
 * command of the model's is before this: one with these words in it asks the owner first (src/tools/installs.ts), and
 * the sandbox lets none reach the database. One that hides the words and that the owner lets run outside the sandbox
 * could write to the database just as well.
 */

const HOW = 'quail assistant';

const USAGE = `Usage: ${HOW} [status] | setup [day|mail] | on | off | pause [1h | 8:00] | resume
       ${HOW} yes 12 [--from-now-on] | no 12 | edit 12 | reply 3 "Tuesday"
       ${HOW} back 41 | now 41 | settle 41 yes|no | again 41 | wrong 41
       ${HOW} may [allow <what> [address or place] | end 5 | keep 5 | again 5 | go-on 5 | not-now 12 [--for-good]]
       ${HOW} told [31] | why 31 | done 31 | later 31 | draft 31 | quiet 31 [--anyone] [--never] | loud 4
       ${HOW} watch "…" | watching | unwatch 3 | unread <address> | summary
       ${HOW} did [41] | record | phone`;

const NOT_FROM_A_SCRIPT = "Type this in a terminal yourself: quail doesn't take an answer from a script.";

/** Prints a text in rows of the terminal, which would begin the rest of a long line at the edge, as if it were quail's. */
const say = (text = ''): void => sayAsIs(wrapped(text, process.stdout.columns));

/** The same for a refusal, which can hold a server's words, and has the two columns of its mark before it. */
function failWhenPrinted(text: string): void {
  const { columns } = process.stderr;
  failAsIs(wrapped(text, columns && columns - 2));
}

/** The owner at a terminal. A test answers in their place. */
export interface OwnersTerminal {
  /** Somebody can read what is printed and press a key. */
  isTerminal: boolean;
  /** Asks for a line, with `typed` in it already. Rejects when the owner gives up, with Ctrl-C. */
  ask(question: string, typed?: string): Promise<string>;
  /** The text as they left it in their editor; undefined when that ended with an error. */
  edit(text: string): string | undefined;
}

/**
 * Throws away what was typed before the question, and until what is above it has been on the screen for a moment, as the
 * boxes of the terminal do: a y from before that is a yes to something nobody has read. Ctrl-C and Ctrl-D still give up.
 */
async function dropTypedAhead(stdin: NodeJS.ReadStream): Promise<void> {
  let typed = '';
  const drop = (keys: Buffer | string) => {
    typed += keys;
  };
  stdin.setRawMode(true); // or the terminal keeps back a line without its Enter, for the question to begin with
  stdin.on('data', drop).resume(); // the question before this one has paused it
  await sleep(APPROVAL_GRACE_MS);
  stdin.off('data', drop).pause();
  stdin.setRawMode(false);
  if (/[\u0003\u0004]/.test(typed)) throw new DOMException('The owner gave up.', 'AbortError');
}

async function askLine(question: string, typed = ''): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  await dropTypedAhead(process.stdin);
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const gaveUp = new AbortController();
  lines.once('close', () => gaveUp.abort()); // Ctrl-C and Ctrl-D close it, and the question would wait for ever.
  try {
    const answer = lines.question(question, { signal: gaveUp.signal });
    if (typed) lines.write(typed);
    return (await answer).trim();
  } finally {
    lines.close();
  }
}

/** Both ways: with the output in a file nobody would have read what they say yes to. */
const ownTerminal = (): OwnersTerminal => ({
  isTerminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: askLine,
  edit: editInEditor,
});

/** What a word works with. */
interface My {
  desk: Desk;
  at: OwnersTerminal;
  config: Config;
  values: CliValues;
}

type Work = (my: My, words: string[]) => void | Promise<void>;

interface Action {
  /** It allows something, starts it, or is the owner's own answer, so it takes a person at a terminal. */
  needsOwner?: true;
  run: Work;
}

const wrongWords = (): void => failWhenPrinted(USAGE);

/** For a word that has nothing after it. */
const alone =
  (work: (my: My) => void | Promise<void>): Work =>
  (my, words) =>
    words.length ? wrongWords() : work(my);

/** For a word with one number after it, and no more: with two of them only one would be done. */
const withNumber =
  (work: (my: My, id: number) => void | Promise<void>): Work =>
  (my, words) => {
    const id = words.length === 1 ? numberIn(words[0]) : undefined;
    return id === undefined ? wrongWords() : work(my, id);
  };

/** For a word with the number of a card or a receipt after it. */
const withRow = (work: (my: My, e: EffectView) => void | Promise<void>): Work =>
  withNumber((my, id) => {
    const e = rowOf(my, id);
    return e ? work(my, e) : failWhenPrinted(noSuchRow(id, HOW));
  });

/** For a word with the number of something quail said after it. */
const withNudge = (work: (my: My, n: NudgeView) => void | Promise<void>): Work =>
  withNumber((my, id) => {
    const n = my.desk.said(id);
    return n ? work(my, n) : failWhenPrinted(noSuchNudge(id, HOW));
  });

const ACTIONS: Readonly<Record<string, Action>> = {
  status: { run: alone(printStatus) },
  setup: { needsOwner: true, run: setUp },
  on: { needsOwner: true, run: alone(turnOn) },
  off: { run: alone(turnOff) },
  pause: { run: pause },
  resume: { needsOwner: true, run: alone((my) => tell(my.desk.resume('terminal'))) },
  yes: {
    needsOwner: true,
    run: withRow((my, e) => answerCard(my, e, { fromNowOn: my.values['from-now-on'] === true })),
  },
  no: {
    run: withRow(async ({ desk }, e) => tell(await desk.answer(e.id, e.digest, { answer: 'no' }, 'terminal'), e.id)),
  },
  edit: { needsOwner: true, run: withRow(editCard) },
  reply: { needsOwner: true, run: reply },
  back: { run: withRow(async (my, e) => tell(await waitFor(my, e, () => my.desk.takeBack(e.id, 'terminal')), e.id)) },
  now: { needsOwner: true, run: withRow(sendNow) },
  settle: { needsOwner: true, run: settle },
  again: { needsOwner: true, run: withRow(askAgain) },
  wrong: { run: withRow(({ desk }, e) => tell(desk.wrong(e.id, 'terminal'), e.id)) },
  may: { run: alone(printAllowed) },
  did: {
    run: (my, words) => (words.length ? withRow((_, e) => say(cardText(e, Date.now(), HOW)))(my, words) : printDid(my)),
  },
  record: { run: alone(printRecord) },
  told: { run: (my, words) => (words.length ? withNudge((_, n) => printNudge(n))(my, words) : printTold(my)) },
  why: { run: withNudge((_, n) => say(whyText(n))) },
  done: { run: withNumber(({ desk }, id) => tell(desk.react(id, 'done', 'terminal'))) },
  later: { run: withNumber(({ desk }, id) => tell(desk.react(id, 'later', 'terminal'))) },
  draft: { needsOwner: true, run: withNumber(({ desk }, id) => tell(desk.draft(id, 'terminal'))) },
  quiet: { run: withNumber(keepQuiet) },
  loud: { run: withNumber(takeWordBack) },
  unread: { run: readNoMore },
  watch: { needsOwner: true, run: watch },
  watching: { run: alone(printWatching) },
  unwatch: { run: withNumber(({ desk }, id) => tell(desk.unwatch(id))) },
  summary: { run: alone(printSummary) },
  phone: { needsOwner: true, run: alone(setUpPhone) },
};

/** What comes after `may`. */
const MAY: Readonly<Record<string, Action>> = {
  allow: { needsOwner: true, run: mayAllow },
  end: { run: withNumber(({ desk }, id) => (liveGrant(desk, id) ? tell(desk.end(id)) : noSuchGrant(id))) },
  keep: { needsOwner: true, run: withNumber(keepGrant) },
  again: { needsOwner: true, run: withNumber((my, id) => allowAfterReading(my, { grant: id })) },
  'go-on': { needsOwner: true, run: withNumber(({ desk }, id) => tell(desk.goOn(id))) },
  'not-now': { run: withNumber(({ desk, values }, id) => tell(desk.notNow(id, values['for-good'] === true))) },
};

const own = (actions: Readonly<Record<string, Action>>, word: string): Action | undefined =>
  Object.hasOwn(actions, word) ? actions[word] : undefined;

function actionFor([word = 'status', next, ...rest]: string[]): { action?: Action; words: string[] } {
  const words = next === undefined ? [] : [next, ...rest];
  return word === 'may' && next !== undefined
    ? { action: own(MAY, next), words: rest }
    : { action: own(ACTIONS, word), words };
}

/** `quail assistant …`. */
export async function assistantCommand(
  config: Config,
  { rest, values }: CliArgs,
  at: OwnersTerminal = ownTerminal(),
): Promise<void> {
  const { action, words } = actionFor(rest);
  // The flag table knows only the first word after `assistant`, so this one is looked at here.
  if (!action || (values['for-good'] && rest[1] !== 'not-now')) return wrongWords();
  if (action.needsOwner && !at.isTerminal) return failWhenPrinted(NOT_FROM_A_SCRIPT);
  const { createDesk } = await import('../autonomy/desk');
  try {
    await action.run({ desk: createDesk(config), at, config, values }, words);
  } catch (e) {
    if (!isGivingUp(e)) throw e;
    failWhenPrinted('Cancelled. Nothing was done without your yes.');
  }
}

/** What readline rejects with on Ctrl-C. */
const isGivingUp = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';

/** Says what came of it. `id`: the row it is about, for the word that stands in for a button. */
function tell(told: Told, id?: number): void {
  const text = inTerminal(told.text, HOW, id);
  if (told.ok) say(text);
  else failWhenPrinted(text);
}

/** Waits for what the desk does with a row. A command can go on for 30 minutes, so the owner hears that it does. */
function waitFor({ desk }: My, { id }: EffectView, work: () => Promise<Told>): Promise<Told> {
  const ms = desk.takes(id);
  return tellIfLong(A_MOMENT_MS, work(), () => say(workingOn(ms, 'Ctrl-C')));
}

const isYes = async ({ at }: My, question = 'Do it? [y/N] '): Promise<boolean> =>
  /^y(?:es)?$/i.test(await at.ask(question));

const rowOf = ({ desk }: My, id: number): EffectView | undefined => desk.receipts({ ids: [id] })[0];

// Looking

/** What to type for the rows of a list. */
const NEXT: Record<Listed['what'], string> = {
  waiting: 'yes <number> shows it whole and asks you, no <number> turns it down',
  question: 'reply <number> "your answer"',
  unknown: 'settle <number> yes or no, once you have looked',
  begun: 'did <number> shows it whole',
  held: 'back <number> stops it, now <number> sends it at once',
  offer: 'may allow <number> shows what that would allow and asks you',
};

/** A list under its heading, or undefined when nothing is in it. */
function listSaid(
  heading: string,
  rows: readonly { id: number | string; title: string; hint?: string }[],
): string | undefined {
  if (!rows.length) return undefined;
  const width = Math.max(...rows.map(({ id }) => `${id}`.length));
  const said = rows.flatMap(({ id, title, hint }) => [
    `  ${`${id}`.padEnd(width)}  ${title}`,
    ...(hint ? [`  ${' '.repeat(width)}  ${hint}`] : []),
  ]);
  return [heading, ...said].join('\n');
}

/** Prints the parts that there are, with a blank line between two. */
const sayApart = (...parts: (string | undefined)[]): void => say(parts.filter(Boolean).join('\n\n'));

async function printStatus({ desk }: My): Promise<void> {
  const { beingDone } = await import('../autonomy/glance');
  const view = desk.view();
  const lists = waitingLists(view, desk.receipts({ ids: beingDone() }), HOW);
  const midnight = new Date(view.now).setHours(0, 0, 0, 0);
  const today = desk.receipts({}).filter(({ at }) => at >= midnight);
  const how = [
    statusLine(view, HOW),
    ...[forYouSaid(view, HOW) ?? []].flat(),
    ...(view.sorting ? [inOneLine(view.sorting)] : []),
    ...(view.on ? [] : [`${HOW} setup asks what you want from it.`]),
    ...(lists.length ? [] : ['Nothing waits for you.']),
  ];
  sayApart(
    how.join('\n'),
    ...lists.map(({ what, heading, rows }) => listSaid(`${heading}   (${HOW} ${NEXT[what]})`, rows)),
    receiptsSaid('Today', today),
  );
}

const receiptsSaid = (heading: string, list: readonly EffectView[]): string | undefined =>
  listSaid(
    heading,
    list.map((e) => {
      const { came, by, undo } = receiptParts(e, Date.now(), HOW);
      return { id: e.id, title: came, hint: [by, undo && `undo: ${undo}`].filter(Boolean).join(' · ') };
    }),
  );

/** How many receipts `did` lists. */
const LISTED = 20;

async function printDid({ desk }: My): Promise<void> {
  const { sortedToday } = await import('../initiative/initiative');
  const { sortedSaid } = await import('../initiative/sort');
  const receipts = receiptsSaid('What quail did', desk.receipts({}).slice(0, LISTED));
  const sorted = sortedSaid(sortedToday(Date.now()));
  sayApart(receipts ?? (sorted ? undefined : 'Quail has not done anything yet.'), sorted);
}

function printAllowed({ desk }: My): void {
  const { grants, offers, starters, ended } = desk.view();
  const granted = (list: GrantView[]) => list.map((g) => ({ id: g.id, title: inOneLine(g.title), hint: grantHint(g) }));
  const starter = ({ name, said, problem, place }: StarterView) => ({
    ...{ id: name, title: inOneLine(said) },
    hint: problem ? inOneLine(problem) : place && `and then: ${place.label.toLowerCase()}`,
  });
  sayApart(
    listSaid(`What it does by itself   (${HOW} may end <number>, or keep <number> near its end)`, granted(grants)) ??
      'Quail does nothing by itself.',
    listSaid(
      `${OFFERS}   (${HOW} may allow <number>, or not-now <number>)`,
      offers.map(({ from, said, record }) => ({ id: from.effect, title: inOneLine(said), hint: inOneLine(record) })),
    ),
    listSaid(
      `Let quail do something by itself   (${HOW} may allow <name>)`,
      starters.filter(({ on }) => !on).map(starter),
    ),
    listSaid(`Ended lately   (${HOW} may again <number>)`, granted(ended)),
  );
}

// What quail said by itself

const printList = ({ heading, rows }: ToldList): string | undefined => listSaid(heading, rows);

function printTold({ desk }: My): void {
  const lists = toldLists(desk.view(), HOW);
  sayApart(...(lists.length ? lists.map(printList) : [NOTHING_TOLD]));
}

const printNudge = (n: NudgeView): void => say(toldText(n, Date.now(), HOW));

/** Says what now holds, and how it is taken back. */
const tellTone = (told: Told): void => tell(told.ok ? { ...told, text: withUndo(told.text, told.tone, HOW) } : told);

function keepQuiet({ desk, values }: My, id: number): void {
  const whose = values.anyone ? 'anyone' : 'person';
  tellTone(desk.tone(id, whose, values.never ? 'never' : 'digest', 'terminal'));
}

/**
 * `unread`: one address at once. All of a domain once the owner read how much that takes, and again when it has become
 * more meanwhile.
 */
async function readNoMore(my: My, words: string[]): Promise<void> {
  const { desk, at } = my;
  if (words.length !== 1) return wrongWords();
  let told = desk.neverRead(words[0], 'terminal');
  while (!told.ok && told.said !== undefined) {
    if (!at.isTerminal) return failWhenPrinted(NOT_FROM_A_SCRIPT);
    say(told.text);
    if (!(await isYes(my))) return say('Nothing was changed.');
    told = desk.neverRead(words[0], 'terminal', told.said);
  }
  tellTone(told);
}

/** Most of these words keep something quiet, so only a person at a terminal takes one back. */
function takeWordBack({ desk, at }: My, id: number): void {
  const word = desk.view().initiative?.quiet.find((t) => t.id === id);
  const needsOwner = word !== undefined && word.say !== 'sooner';
  if (needsOwner && !at.isTerminal) failWhenPrinted(NOT_FROM_A_SCRIPT);
  else tell(desk.endTone(id, 'terminal'));
}

function printWatching({ desk }: My): void {
  const list = watchingList(desk.view(), HOW);
  say(
    list
      ? printList(list)
      : `Quail watches for nothing. ${HOW} watch "the invoice from vattenfall.se comes" has it watch.`,
  );
}

function printSummary({ desk }: My): void {
  const { digest, problem } = desk.digest();
  if (problem) failWhenPrinted(problem);
  else say(digest?.text ?? NO_SUMMARY);
}

/** How long the model may take to read the words. */
const WATCH_PATIENCE_MS = 90_000;

/** Asks about what quail understood, and again when something in it changed meanwhile. Only the yes stores it. */
async function watch(my: My, typed: string[]): Promise<void> {
  const words = typed.join(' ');
  if (!words.trim()) return wrongWords();
  const signal = AbortSignal.timeout(WATCH_PATIENCE_MS);
  let told: WishTold;
  try {
    told = await my.desk.watch(words, 'terminal', { signal });
  } catch (e) {
    if (!signal.aborted) throw e;
    return failWhenPrinted(
      'The model took too long, so quail watches for nothing new. Try again once it is less busy.',
    );
  }
  const { form } = told;
  while (!told.ok && told.said !== undefined && form) {
    const { said } = told;
    say(`${linesOf(said).join('\n')}\n`);
    if (!(await isYes(my, 'Watch for it? [y/N] '))) return say('Quail watches for nothing new.');
    told = await my.desk.watch(words, 'terminal', { yes: { form, said }, signal });
  }
  tell(told);
}

// Cards

interface Yes {
  fromNowOn?: boolean;
  /** The card is the owner's own version, which the desk makes from these. */
  edit?: { readonly [name: string]: Json };
}

/** A card with the owner's changes in it. Whether it could be a standing yes isn't known before the desk makes it. */
const changedTo = (e: EffectView, shown: EffectView['shown']): EffectView => ({
  ...e,
  shown,
  ...{ offer: undefined, stillAsks: undefined, noOffer: undefined },
});

/**
 * The card a yes was refused for, as it is now, when there is something in it that the owner has not read. With `edit` it
 * still has their changes to be made.
 */
function newlySaid(now: EffectView | undefined, read: EffectView, { edit }: Yes): EffectView | undefined {
  if (now?.state !== 'waiting') return undefined;
  const card = edit ? changedTo(now, read.shown) : now;
  return isSameCard(card, read) ? undefined : card;
}

/**
 * Prints all of a card and asks, and once more when it says something new by then. What goes to the desk with the yes is
 * what was printed, so the desk can tell whether the owner read what is there now.
 */
async function answerCard(my: My, e: EffectView, yes: Yes = {}): Promise<void> {
  const { fromNowOn = false, edit } = yes;
  if (e.state !== 'waiting') return failWhenPrinted(cameOfIt(e, HOW));
  if (fromNowOn && e.offer === undefined) return failWhenPrinted(inOneLine(e.noOffer ?? 'Quail asks each time here.'));
  say(cardText(e, Date.now(), HOW));
  if (e.offer !== undefined && !fromNowOn) say(`To allow that: ${HOW} yes ${e.id} --from-now-on`);
  say();
  if (!(await isYes(my, fromNowOn ? 'Do it, and from now on? [y/N] ' : undefined)))
    return say(`Nothing was done. It still waits: ${HOW} yes ${e.id}`);
  const always = fromNowOn ? { fromNowOn, said: e.offer } : {};
  const answer = { answer: 'yes', why: e.why, edit, ...always } as const;
  const told = await waitFor(my, e, () => my.desk.answer(e.id, e.digest, answer, 'terminal'));
  // Once it is written, the owner's own version is a card of its own.
  const own = edit && (await import('../autonomy/glance')).rowAfter(e.id);
  const [id, next] = own === undefined ? [e.id, yes] : [own, {}];
  const news = told.ok ? undefined : newlySaid(rowOf(my, id), e, next);
  if (!news) return tell(told, id);
  say(`${inTerminal(told.text, HOW, id)}\n`);
  return answerCard(my, news, next);
}

/** Has quail ask once more for what was not done, and asks about the new card at once. */
async function askAgain(my: My, e: EffectView): Promise<void> {
  const told = my.desk.again(e.id, 'terminal');
  // The newest is the last of them.
  const card = told.ok ? my.desk.view().waiting.findLast(({ kind }) => kind === e.kind) : undefined;
  return card ? answerCard(my, card) : tell(told, e.id);
}

async function sendNow(my: My, e: EffectView): Promise<void> {
  if (e.state !== 'held') return failWhenPrinted(cameOfIt(e, HOW));
  say(`${cardText(e, Date.now(), HOW)}\n`);
  if (!(await isYes(my, 'Send it now? [y/N] '))) return say('Left as it is.');
  tell(await waitFor(my, e, () => my.desk.sendNow(e.id, 'terminal')), e.id);
}

function settle(my: My, [number, came, ...more]: string[]): void | Promise<void> {
  if (more.length || (came !== 'yes' && came !== 'no')) return wrongWords();
  return withRow((_, e) => tell(my.desk.settle(e.id, came === 'yes', 'terminal'), e.id))(my, [number]);
}

async function reply({ desk, at }: My, [number, ...words]: string[]): Promise<void> {
  const id = numberIn(number);
  if (id === undefined) return wrongWords();
  const question = desk.view().questions.find((q) => q.id === id);
  if (!question) return failWhenPrinted(`There is no open question ${id}. ${HOW} lists those there are.`);
  say(asksSaid(question));
  if (question.choices.length) say(`One of: ${question.choices.map(inOneLine).join(' · ')}`);
  tell(desk.reply(id, words.join(' ') || (await at.ask('Your answer: ')), 'terminal'));
}

// Changing a card

type Field = NonNullable<EffectView['fields']>[number];

/** The number or the object that a typed line stands for, where the argument isn't text; undefined when it is neither. */
function argumentOf(type: Field['type'], text: string): Json | undefined {
  if (type === 'minutes') return wholeNumber(text, 1);
  if (type !== 'inputs') return text;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const NOT_A_VALUE: Partial<Record<Field['type'], string>> = {
  minutes: 'Write it in minutes, such as 45.',
  inputs: 'Write it as JSON, as it was.',
};

/** Ends the change with a sentence, where nothing the owner could type would help. */
class NoEditor extends Error {}

/**
 * What the owner makes of one field, from what it is now. A text is opened in their editor, and so is a line with
 * something in it that can't be typed out here, such as a line break.
 */
async function askField(at: OwnersTerminal, { label, type }: Field, now: string): Promise<string> {
  if (type !== 'text' && nameInOneLine(now) === now) return at.ask(`${label}: `, now);
  await at.ask(`${label}: press Enter to open it in your editor. `);
  const text = at.edit(now);
  if (text === undefined) throw new NoEditor();
  return text;
}

/** The fields as the owner wants them, each asked for until it can be read. */
async function askFields(at: OwnersTerminal, fields: readonly Field[], typed: Map<string, string>) {
  const edit: { [name: string]: Json } = {};
  for (const field of fields) {
    for (;;) {
      const text = await askField(at, field, typed.get(field.name) ?? field.value);
      typed.set(field.name, text);
      if (text === field.value) break;
      const value = argumentOf(field.type, text);
      if (value !== undefined) {
        edit[field.name] = value;
        break;
      }
      say(NOT_A_VALUE[field.type]);
    }
  }
  return edit;
}

/** Asks for each thing the owner may change, then shows the whole card as it would be, and asks about that. */
async function editCard(my: My, e: EffectView): Promise<void> {
  if (e.state !== 'waiting') return failWhenPrinted(cameOfIt(e, HOW));
  if (!e.fields?.length)
    return failWhenPrinted(`This card can't be changed. Type ${HOW} no ${e.id}, and ask for what you want.`);
  const { shownWith } = await import('../autonomy/glance');
  const typed = new Map<string, string>();
  try {
    for (;;) {
      const edit = await askFields(my.at, e.fields, typed);
      if (!Object.keys(edit).length) return answerCard(my, e);
      const shown = shownWith(e.id, edit);
      say();
      if (!('problem' in shown)) return answerCard(my, changedTo(e, shown), { edit });
      say(`${inOneLine(shown.problem)}\n`);
    }
  } catch (error) {
    if (!(error instanceof NoEditor)) throw error;
    failWhenPrinted(
      'Your editor ended with an error, so nothing was changed. quail opens what $VISUAL or $EDITOR says.',
    );
  }
}

// Standing yeses

/** The lines of a sentence of the desk's, each safe to print. */
const linesOf = (said: string): string[] => said.split('\n').map(inOneLine);

const liveGrant = (desk: Desk, id: number): GrantView | undefined => desk.view().grants.find((g) => g.id === id);
const noSuchGrant = (id: number): void =>
  failWhenPrinted(`Quail does nothing by itself under the number ${id}. ${HOW} may lists what it does.`);

/**
 * Gives a standing yes once the owner has read the sentence of it. The desk refuses the first press with that sentence,
 * and each later one while there is something in it that wasn't printed.
 */
async function allowAfterReading(my: My, from: AllowFrom): Promise<void> {
  let told = my.desk.allow(from, 'terminal');
  while (!told.ok && told.said !== undefined) {
    const { said } = told;
    say(`${linesOf(said).join('\n\n')}\n`);
    if (!(await isYes(my))) return say('Nothing was allowed.');
    told = my.desk.allow(from, 'terminal', said);
  }
  tell(told);
}

/** `may allow`: the name of a starter with its place, or the number of an offer or of something quail did. */
function mayAllow(my: My, [what, ...place]: string[]): void | Promise<void> {
  if (what === undefined) return wrongWords();
  const effect = numberIn(what);
  if (effect !== undefined) return place.length ? wrongWords() : allowAfterReading(my, { effect });
  const starter = my.desk.view().starters.find(({ name }) => name === what);
  if (!starter)
    return failWhenPrinted(`There is nothing called ${inOneLine(what)} to allow. ${HOW} may lists what there is.`);
  if (!starter.place) return place.length ? wrongWords() : allowAfterReading(my, { starter: what });
  if (place.length) return allowAfterReading(my, { starter: what, place: place.join(' ') });
  const { label, choices } = starter.place;
  const known = choices.length ? ` Quail knows: ${choices.map(inOneLine).join(' · ')}` : '';
  failWhenPrinted(`Write the ${label.toLowerCase()} after it: ${HOW} may allow ${what} "…".${known}`);
}

async function keepGrant(my: My, id: number): Promise<void> {
  const grant = liveGrant(my.desk, id);
  if (!grant) return noSuchGrant(id);
  say(`${inOneLine(grant.title)}\n\n${grantBody(grant)}\n`);
  if (await isYes(my, 'Keep it for longer? [y/N] ')) return tell(my.desk.renew(id, 'terminal'));
  say('Left as it is.');
}

// The phone

/**
 * `phone`: which of the owner's passkeys on quail web may answer a card from the phone, one question for each, and then
 * the switch. Only here and in the app: from then on what such a passkey signs counts as the owner's own answer.
 */
async function setUpPhone(my: My): Promise<void> {
  const [{ believedKeys, passkeySaid, serverPasskeys }, { daySaid }] = await Promise.all([
    import('../doorbell/mac'),
    import('../autonomy/words'),
  ]);
  const listed = await serverPasskeys(my.config);
  if ('problem' in listed) return failWhenPrinted(listed.problem);
  if (!listed.keys.length)
    return failWhenPrinted(
      'Quail on the web has no passkey yet. Sign in there on your phone first, then run this again.',
    );
  say('A yes or an answer on your phone counts only when a passkey you believe here signed it, each time.');
  const believed = new Set(believedKeys().map(({ id }) => id));
  for (const key of listed.keys.filter(({ id }) => !believed.has(id))) {
    if (await isYes(my, `Believe a yes from this passkey? ${passkeySaid(key, daySaid)}. [y/N] `))
      tell(my.desk.believe(key, 'terminal'));
  }
  // One the server no longer has can still sign on the phone it is on, so the owner says whether it goes.
  for (const key of believedKeys().filter(({ id }) => !listed.keys.some((k) => k.id === id))) {
    const said = passkeySaid({ device: key.device, created: key.made }, daySaid);
    if (await isYes(my, `Quail on the web no longer has this passkey: ${said}. Forget it here too? [y/N] `))
      tell(my.desk.forget(key.id));
  }
  const now = believedKeys();
  if (!now.length) return say('Quail takes no yes from your phone.');
  say(`Quail takes a yes from: ${now.map(({ device }) => inOneLine(device)).join(', ')}.`);
  if (my.config.assistant.phone) return;
  switchPhoneOn(my.config);
  say(
    [
      'What waits for you now shows on your phone too.',
      'On the iPhone, open quail on the web in Safari, press Share, then Add to Home Screen. Open it from there and press Allow notifications.',
    ].join('\n'),
  );
}

function switchPhoneOn(config: Config): void {
  const field = CONFIG_FIELDS.find(({ key }) => key === 'assistant.phone');
  if (!field) throw new Error('quail has no setting assistant.phone.');
  ensureConfigFile();
  saveField(configPath(), config, field, true);
}

// Whether it runs

function pause({ desk, at }: My, words: string[]) {
  const until = words.length ? pauseEnd(words.join(' '), Date.now()) : undefined;
  if (words.length && until === undefined)
    return failWhenPrinted(`Write how long, such as ${HOW} pause 1h, or until when: ${HOW} pause 8:00.`);
  tell(desk.pause({ until, onlyLonger: !at.isTerminal }));
}

/** The main switch. A file that can't be written throws, with a sentence that says why. */
function switchTo(config: Config, on: boolean): void {
  const field = CONFIG_FIELDS.find(({ key }) => key === 'assistant.on');
  if (!field) throw new Error('quail has no setting assistant.on.');
  ensureConfigFile();
  saveField(configPath(), config, field, on);
}

function turnOff({ desk, config }: My) {
  if (!desk.view().on) return say('The assistant is off already.');
  switchTo(config, false);
  say(`The assistant is off, so quail does nothing by itself. What you allowed is kept: ${HOW} may`);
}

const modelSaid = ({ model }: AssistantView): string =>
  model.hosted
    ? `It works with ${inOneLine(model.name)}: within a minute, also while you work.`
    : `It works with ${inOneLine(model.name)} on this Mac: free, and nothing leaves it. Quail works while you don't use it.`;

const EVERYTHING_ELSE = 'For everything else quail asks. When you have said yes a few times, it offers to stop asking.';

/** All that begins with the switch: what does the work, what it looks at, and what it does without asking. */
function whatItWillDo(view: AssistantView): string {
  const looks = view.sources.filter(({ on }) => on).map(({ label }) => label);
  const does = view.grants.map((g) => `  ${inOneLine(g.said)}`);
  return [
    modelSaid(view),
    looks.length
      ? `It looks at: ${looks.join(', ')}.`
      : `It looks at nothing yet. ${HOW} setup asks what you want from it.`,
    ...(does.length ? ['It does this by itself:', ...does] : []),
    EVERYTHING_ELSE,
  ].join('\n');
}

const IS_ON = [
  'The assistant is on. It works while Quail is open on this Mac, or while quail keep runs in a terminal.',
  // Its keeper has no clock running while the assistant is off, and nothing tells it of a file that changed.
  'A Quail app that is open now hears of this when your Mac wakes, when you save a setting in it, or when it next starts.',
].join('\n');

async function turnOn(my: My): Promise<void> {
  const { desk, config } = my;
  const view = desk.view();
  if (view.on && view.state !== 'paused') return say(`The assistant is on already. ${inOneLine(view.status)}`);
  const lacks = view.outcomes.flatMap(({ missing }) => missing ?? []);
  if (lacks.length)
    return failWhenPrinted(`Something is missing before it can be turned on. ${lacks.map(inOneLine).join(' ')}`);
  if (view.recordsReplaced !== undefined) say(`${statusLine(view, HOW)}\n`);
  say(`${whatItWillDo(view)}\n`);
  if (!(await isYes(my, 'Turn it on? [y/N] '))) return say('The assistant stays as it is.');
  if (!view.on) switchTo(config, true);
  const told = desk.resume('terminal');
  if (told.ok) say(IS_ON);
  else tell(told);
}

// Setup

type Wish = Parameters<Desk['setUp']>[1];

/** What the owner says to a question of setup; undefined for Enter, which leaves it as it was. */
async function askWish({ at }: My, hosted: boolean): Promise<Wish | undefined> {
  const question = hosted ? 'yes, here (only with the model on this Mac), or no? ' : 'yes or no? ';
  const wishes: readonly Wish[] = hosted ? ['yes', 'here', 'no'] : ['yes', 'no'];
  for (;;) {
    const answer = (await at.ask(question)).toLowerCase();
    if (!answer) return undefined;
    const wish = wishes.find((one) => one === answer || one[0] === answer);
    if (wish) return wish;
  }
}

type Travel = Parameters<Desk['setUp']>[3];
const WAYS = ['car', 'bike', 'foot'] as const;

/** Where the owner leaves from and how, or undefined when there is nothing to set. */
async function askTravel({ at, config }: My): Promise<Travel> {
  const { travelFrom, travelBy } = config.assistant;
  say('Where do you usually leave from? With nothing here, quail says when a thing starts and not when to leave.');
  const from = await at.ask('Address: ', nameInOneLine(travelFrom) === travelFrom ? travelFrom : '');
  const by = travelBy === 'off' ? 'car' : travelBy;
  if (!from) return travelFrom ? { from, by } : undefined;
  for (;;) {
    const answer = (await at.ask('By car, bike or foot? ', by)).toLowerCase();
    const way = WAYS.find((one) => one === answer);
    if (way) return { from, by: way };
  }
}

const SAID_BEFORE: Readonly<Record<NonNullable<OutcomeView['say']>, string>> = {
  yes: 'You said yes to this before.',
  here: 'You said yes to this before, only with the model on this Mac.',
  no: 'You said no to this before.',
};

/** One question of setup. Its yes counts for what was printed, and for no more: the desk asks for the rest. */
async function askAbout(my: My, { name, asks, gives, say: before }: OutcomeView, hosted: boolean): Promise<void> {
  say(`\n${inOneLine(asks)}`);
  if (before) say(SAID_BEFORE[before]);
  if (gives) say(['Quail then does this by itself:', ...linesOf(gives).map((line) => `  ${line}`)].join('\n'));
  const answer = await askWish(my, hosted);
  if (!answer) return say('Left as it was.');
  const travel = name === 'day' && answer !== 'no' ? await askTravel(my) : undefined;
  let read = [asks, gives].filter(Boolean).join('\n');
  let told = my.desk.setUp(name, answer, 'terminal', travel, read);
  while (!told.ok && told.said !== undefined) {
    read = told.said;
    say(`\n${linesOf(read).join('\n')}\n`);
    if (!(await isYes(my))) return say('Left as it was.');
    told = my.desk.setUp(name, answer, 'terminal', travel, read);
  }
  tell(told);
  const missing = my.desk.view().outcomes.find((o) => o.name === name)?.missing;
  if (told.ok && missing) say(inOneLine(missing));
}

const NO_MAIL_YET = `Quail can also draft answers to your mail. Connect your mail account first with quail mail setup, then run ${HOW} setup again.`;

/**
 * What the owner wants from the assistant, one question for each thing, and then whether to turn it on. What they said no
 * to isn't asked again, unless they name it.
 */
async function setUp(my: My, [named, ...more]: string[]): Promise<void> {
  const view = my.desk.view();
  const outcomes = view.outcomes.filter(({ name }) => named === undefined || name === named);
  if (more.length || !outcomes.length) return wrongWords();
  say(modelSaid(view));
  for (const outcome of outcomes) {
    if (outcome.name === 'mail' && !my.config.mail.address) say(`\n${NO_MAIL_YET}`);
    else if (outcome.say === 'no' && !named)
      say(`\n${inOneLine(outcome.asks)}\nYou said no to this. To change that: ${HOW} setup ${outcome.name}`);
    else await askAbout(my, outcome, view.model.hosted);
  }
  say();
  await turnOn(my);
}

// The last month

/** "2 failed", or nothing for none of them. */
const some = (count: number, what: string): string => (count ? `${count} ${what}` : '');

function monthSaid(g: GrantMonth, stage: string | undefined, dayIn: (at: number) => string): string {
  const title = inOneLine(g.title);
  const counts = (
    g.isSent
      ? [`${g.done} sent`, `${g.stopped} stopped`, `${g.wrong} wrong`, `${g.unsure} not sure`, some(g.failed, 'failed')]
      : [
          ...[`${g.done} done`, `${g.back} taken back`],
          ...[some(g.wrong, 'wrong'), some(g.unsure, 'not sure'), some(g.failed, 'failed')],
        ]
  )
    .filter(Boolean)
    .join(', ');
  if (g.ended) return `${title}: ended on ${dayIn(g.ended.at)}. ${inOneLine(g.ended.why)}\n  ${counts}.`;
  return `${title}\n  ${stage ? `${stage}. ` : ''}${counts}. Until ${dayIn(g.expires)}.`;
}

async function printRecord({ desk }: My): Promise<void> {
  const [{ lastMonth }, { dayIn }] = await Promise.all([
    import('../autonomy/lastmonth'),
    import('../autonomy/effectview'),
  ]);
  const now = Date.now();
  const { grants, asked } = lastMonth(now);
  const stages = new Map(desk.view().grants.map(({ id, stage }) => [id, stage]));
  say('The last 30 days.\n');
  for (const g of grants) say(monthSaid(g, stages.get(g.id), (at) => dayIn(at, now)));
  if (!grants.length) say('Quail did nothing by itself.');
  const { yes, changed, no, lapsed } = asked;
  say(
    `\nAsked without a standing yes: ${yes + changed + no + lapsed}. Yes ${yes}, changed ${changed}, no ${no}, let lapse ${lapsed}.`,
  );
}
