import type { Desk, Told } from '../../autonomy/desk';
import { literalMarkdown } from '../../util/literalmarkdown';
import { fenceFor } from '../../util/mdtext';
import { inOneLine } from '../../util/text';
import { tellIfLong } from '../../util/within';
import type { EffectView, GrantView, NudgeView, OfferView, QuestionView, StarterView } from '../assistant';
import {
  A_MOMENT_MS,
  asksSaid,
  cameOfIt,
  cardBody,
  grantBody,
  grantHint,
  inTerminal,
  isSameCard,
  type Listed,
  type ListedRow,
  noSuchRow,
  numberIn,
  OFFERS,
  offerBody,
  pauseEnd,
  receiptParts,
  statusLine,
  titleOf,
  waitingLists,
  workingOn,
} from '../assistantcard';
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
} from '../assistanttold';
import type { CommandContext, CommandHost, PickItem } from './host';
import { cmdTellMeWhen } from './tellmewhen';

/**
 * /assistant: what quail does by itself, over the desk (src/autonomy/desk.ts). Security-sensitive: the owner gives a yes
 * here, and the only way to one is the box that has the whole card in it, where Enter and Esc change nothing. Text alone
 * never gives one, wherever the line came from.
 */

const HOW = '/assistant';
const IN_A_SHELL = 'quail assistant';

const USAGE = [
  `Type ${HOW} for what waits and what goes out, or ${HOW} with one of these:`,
  'yes 12, no 12, back 41, now 41, wrong 41, again 41, settle 41 yes, settle 41 no, did, may, pause 1h, resume,',
  'told, told 31, why 31, done 31, later 31, draft 31, quiet 31, quiet 31 --anyone, quiet 31 --never, loud 4,',
  'watch and what for, watching, unwatch 3, unread ana@example.com, summary.',
].join(' ');

/** What a handler works with: who asks and answers, and the door to the rows. */
interface At {
  host: CommandHost;
  /** All that was typed after /assistant, as it was typed. */
  arg: string;
  desk: Desk;
}

type Choice = { label: string; value: string };

/** First in each box that allows something, and what Enter and Esc take. */
const NOT_NOW: Choice = { label: 'Not now', value: 'cancel' };
/** The same in a box where "Not now" could be read as "don't send it". */
const LEAVE_IT: Choice = { label: 'Leave it as it is', value: 'cancel' };

/**
 * Whether the owner is in front of the terminal that asks. A page may be anywhere, and with no terminal on stdin there is
 * nobody to press a key.
 */
const isInTerminal = ({ tty }: CommandHost): boolean => tty !== undefined && process.stdin.isTTY === true;

export async function cmdAssistant({ host, arg, rest }: CommandContext): Promise<void> {
  if (host.showAssistant) return host.showAssistant();
  if (!isInTerminal(host))
    return host.notice(`Type ${HOW} in quail in a terminal on your Mac, or ${IN_A_SHELL} in a shell there.`, 'warn');
  const [word = 'status', ...words] = rest;
  const run = Object.hasOwn(WORDS, word) ? WORDS[word] : undefined;
  if (!run) return host.notice(USAGE, 'warn');
  const { createDesk } = await import('../../autonomy/desk');
  await run({ host, arg, desk: createDesk(host.session().config) }, words);
}

/** Says what came of it. `id`: the row it is about, for the word that stands in for a button. */
function tell({ host }: At, told: Told, id?: number): void {
  host.notice(inTerminal(told.text, HOW, id), told.ok ? 'ok' : 'warn');
}

/** Waits for what the desk does with a row. A command can go on for 30 minutes, so the owner hears that it does. */
function waitFor({ host, desk }: At, { id }: EffectView, work: () => Promise<Told>): Promise<Told> {
  const ms = desk.takes(id);
  return tellIfLong(A_MOMENT_MS, work(), () => host.notice(workingOn(ms, 'Quitting quail')));
}

const takeBack = async (at: At, e: EffectView): Promise<void> =>
  tell(at, await waitFor(at, e, () => at.desk.takeBack(e.id, 'terminal')), e.id);

const rowOf = ({ desk }: At, id: number): EffectView | undefined => desk.receipts({ ids: [id] })[0];

type Word = (at: At, words: string[]) => void | Promise<void>;

/** A word that takes a number and no more. */
const withNumber =
  (work: (at: At, id: number) => void | Promise<void>): Word =>
  (at, words) => {
    const id = words.length === 1 ? numberIn(words[0]) : undefined;
    return id === undefined ? at.host.notice(USAGE, 'warn') : work(at, id);
  };

/** A word that takes the number of something quail said. */
const withNudge = (work: (at: At, n: NudgeView) => void): Word =>
  withNumber((at, id) => {
    const n = at.desk.said(id);
    return n ? work(at, n) : at.host.notice(noSuchNudge(id, HOW), 'warn');
  });

/** A word that takes nothing. */
const alone =
  (work: (at: At) => void): Word =>
  (at, words) =>
    words.length ? at.host.notice(USAGE, 'warn') : work(at);

/** A word that takes the number of a row and no more, and what to do with that row. */
const aboutRow =
  (work: (at: At, e: EffectView) => void | Promise<void>): Word =>
  (at, words) => {
    const id = words.length === 1 ? numberIn(words[0]) : undefined;
    if (id === undefined) return at.host.notice(USAGE, 'warn');
    const e = rowOf(at, id);
    return e ? work(at, e) : at.host.notice(noSuchRow(id, HOW), 'warn');
  };

const WORDS: Record<string, Word> = {
  status: overview,
  yes: aboutRow((at, e) => (e.state === 'waiting' ? askCard(at, e) : at.host.notice(cameOfIt(e, HOW), 'warn'))),
  no: aboutRow(async (at, e) => tell(at, await at.desk.answer(e.id, e.digest, { answer: 'no' }, 'terminal'), e.id)),
  back: aboutRow(takeBack),
  now: aboutRow((at, e) => (e.state === 'held' ? showRow(at, e) : at.host.notice(cameOfIt(e, HOW), 'warn'))),
  wrong: aboutRow((at, e) => tell(at, at.desk.wrong(e.id, 'terminal'), e.id)),
  again: aboutRow(askAgain),
  settle: (at, [number, came, ...more]) => {
    if (more.length || (came !== 'yes' && came !== 'no')) return at.host.notice(USAGE, 'warn');
    return aboutRow((_, e) => tell(at, at.desk.settle(e.id, came === 'yes', 'terminal'), e.id))(at, [number]);
  },
  did: (at, words) => (words.length ? aboutRow(showRow)(at, words) : listReceipts(at)),
  may: (at, words) => (words.length ? at.host.notice(MAY_IN_A_SHELL, 'warn') : listAllowed(at)),
  told: (at, words) => (words.length ? withNudge(showNudge)(at, words) : listTold(at)),
  why: withNudge((at, n) => sayAsIs(at, whyText(n))),
  done: withNumber((at, id) => tell(at, at.desk.react(id, 'done', 'terminal'))),
  later: withNumber((at, id) => tell(at, at.desk.react(id, 'later', 'terminal'))),
  draft: withNumber((at, id) => tell(at, at.desk.draft(id, 'terminal'))),
  quiet: keepQuiet,
  loud: withNumber((at, id) => tell(at, at.desk.endTone(id, 'terminal'))),
  unread: readNoMore,
  // The same box as /tell-me-when, and the same refusal in a conversation with money records.
  watch: ({ host, arg }) => cmdTellMeWhen({ host, arg: arg.replace(/^watch\s*/, '') }),
  watching: alone(listWatching),
  unwatch: withNumber((at, id) => tell(at, at.desk.unwatch(id))),
  summary: alone(showSummary),
  pause,
  resume: (at, words) => (words.length ? at.host.notice(USAGE, 'warn') : tell(at, at.desk.resume('terminal'))),
};

const MAY_IN_A_SHELL = `Type ${HOW} may alone, and pick what you want to change. In a shell there is ${IN_A_SHELL} may.`;

// What quail said by itself

/** A text that stands as it is: its lines and what it is set in by, with other people's words in it. */
function sayAsIs({ host }: At, text: string): void {
  const fence = fenceFor(text);
  host.say(`${fence}text\n${text}\n${fence}`);
}

const listItem = ({ id, title, hint }: ListedRow): string =>
  `- \`${id}\` ${literalMarkdown(title)}${hint ? `  \n  _${literalMarkdown(hint)}_` : ''}`;
const sayLists = ({ host }: At, lists: readonly ToldList[]): void =>
  host.say(
    lists
      .map(({ heading, rows }) => `**${literalMarkdown(heading)}**\n\n${rows.map(listItem).join('\n')}`)
      .join('\n\n'),
  );

function listTold(at: At): void {
  const lists = toldLists(at.desk.view(), HOW);
  if (lists.length) sayLists(at, lists);
  else at.host.notice(NOTHING_TOLD);
}

const showNudge = (at: At, n: NudgeView): void => sayAsIs(at, toldText(n, Date.now(), HOW));

/** Says what now holds, and how it is taken back. */
const tellTone = (at: At, told: Told): void =>
  tell(at, told.ok ? { ...told, text: withUndo(told.text, told.tone, HOW) } : told);

/** `quiet 31`, with --anyone and --never in any order after the number, as in a shell. */
function keepQuiet(at: At, [number, ...flags]: string[]): void {
  const id = numberIn(number);
  if (id === undefined || flags.some((flag) => flag !== '--anyone' && flag !== '--never')) {
    at.host.notice(USAGE, 'warn');
    return;
  }
  const whose = flags.includes('--anyone') ? 'anyone' : 'person';
  tellTone(at, at.desk.tone(id, whose, flags.includes('--never') ? 'never' : 'digest', 'terminal'));
}

/** `unread`: one address at once, and all of a domain once the owner read in a box how much that takes. */
async function readNoMore(at: At, words: string[]): Promise<void> {
  const { host, desk } = at;
  if (words.length !== 1) return host.notice(USAGE, 'warn');
  let told = desk.neverRead(words[0], 'terminal');
  while (!told.ok && told.said !== undefined) {
    const choices = [NOT_NOW, { label: 'Read no more of their mail', value: 'yes' }];
    const choice = await host.confirm({ title: 'Read no more mail from there?', body: told.text, choices });
    if (choice !== 'yes') return;
    told = desk.neverRead(words[0], 'terminal', told.said);
  }
  tellTone(at, told);
}

function listWatching(at: At): void {
  const list = watchingList(at.desk.view(), HOW);
  if (list) sayLists(at, [list]);
  else at.host.notice('Quail watches for nothing. Type /tell-me-when and what you wait for.');
}

function showSummary(at: At): void {
  const { digest, problem } = at.desk.digest();
  if (problem) at.host.notice(problem, 'warn');
  else if (digest) sayAsIs(at, digest.text);
  else at.host.notice(NO_SUMMARY);
}

// What waits, and what goes out

const itemOf = ({ what, heading }: Listed, { id, title, hint }: Listed['rows'][number]): PickItem => ({
  ...{ label: `${id}  ${title}`, value: `${what}:${id}`, heading, ...(hint && { hint }) },
});

async function overview(at: At, words: string[]): Promise<void> {
  if (words.length) return at.host.notice(USAGE, 'warn');
  const { beingDone } = await import('../../autonomy/glance');
  const view = at.desk.view();
  const forYou = forYouSaid(view, HOW);
  const status = `${statusLine(view, HOW)}${forYou ? ` ${forYou}.` : ''}`;
  const lists = waitingLists(view, at.desk.receipts({ ids: beingDone() }), HOW);
  const toBegin = view.on ? '' : ` To begin, type ${IN_A_SHELL} setup in a shell.`;
  if (!lists.length) return at.host.notice(`${status} Nothing waits for you.${toBegin}`);
  const items = lists.flatMap((list) => list.rows.map((row) => itemOf(list, row)));
  const [what, number] = (await at.host.pick({ title: status, items }))?.split(':') ?? [];
  const id = Number(number);
  if (what === undefined) return;
  const question = view.questions.find((q) => q.id === id);
  const offer = view.offers.find(({ from }) => from.effect === id);
  if (what === 'question') return question && askOwner(at, question);
  if (what === 'offer') return offer && showOffer(at, offer);
  return aboutRow(showRow)(at, [number]);
}

/** A question quail asked. Its choices can be picked here; what the owner says in their own words is typed in a shell. */
async function askOwner(at: At, question: QuestionView): Promise<void> {
  const { id, choices } = question;
  const inOwnWords = `To answer in your own words, type ${IN_A_SHELL} reply ${id} "…" in a shell.`;
  if (!choices.length) return at.host.notice(`${asksSaid(question)} ${inOwnWords}`);
  const items = [
    ...choices.map((choice, i) => ({ label: inOneLine(choice), value: `${i}` })),
    { label: 'Something else…', value: 'else' },
  ];
  const picked = await at.host.pick({ title: asksSaid(question), items });
  if (picked === 'else') return at.host.notice(inOwnWords);
  const choice = picked === undefined ? undefined : choices[Number(picked)];
  if (choice !== undefined) tell(at, at.desk.reply(id, choice, 'terminal'));
}

// A card

/** What can be done with a row, for the box that shows all of it. */
function choicesFor(e: EffectView): Choice[] {
  const isDone = e.state === 'done';
  const choices: Record<EffectView['can'][number], Choice[]> = {
    answer: [{ label: 'Do it', value: 'yes' }],
    change: [],
    fromNowOn: isDone
      ? [{ label: 'Do this by itself from now on', value: 'allow' }]
      : [{ label: 'Do it, and from now on', value: 'always' }],
    takeBack: [{ label: isDone ? 'Undo it' : 'Stop it', value: 'back' }],
    sendNow: [{ label: 'Send it now', value: 'now' }],
    settle: [
      { label: 'It was done', value: 'happened' },
      { label: 'It was not done', value: 'not' },
    ],
    again: [{ label: 'Ask me again', value: 'again' }],
    wrong: [{ label: 'This was wrong: ask me from now on', value: 'wrong' }],
  };
  return e.can.flatMap((can) => choices[can]);
}

const boxFor = (e: EffectView, choices: Choice[]) => ({
  title: `${e.id} · ${titleOf(e)}`,
  body: [cardBody(e, Date.now(), HOW), changeSaid(e)].filter(Boolean).join('\n\n'),
  choices,
});

const changeSaid = ({ id, can }: EffectView) =>
  can.includes('change') ? `To change it first, type ${IN_A_SHELL} edit ${id} in a shell.` : undefined;

/**
 * Asks about a card with all of it on the screen, and again when it says something new by then. What goes to the desk with
 * a yes is what the box said, so the desk can tell whether the owner read what is there now. `more`: what the box offers
 * beside a yes.
 */
async function askCard(at: At, card: EffectView, more: Choice[] = []): Promise<void> {
  const { host, desk } = at;
  for (let shown: EffectView | undefined = card; shown; ) {
    const e: EffectView = shown;
    const choice = await host.confirm(boxFor(e, [NOT_NOW, ...choicesFor(e), ...more]));
    if (choice === 'no') return tell(at, await desk.answer(e.id, e.digest, { answer: 'no' }, 'terminal'), e.id);
    if (choice !== 'yes' && choice !== 'always') return;
    const fromNowOn = choice === 'always' ? { fromNowOn: true, said: e.offer } : {};
    const answer = { answer: 'yes', why: e.why, ...fromNowOn } as const;
    const told = await waitFor(at, e, () => desk.answer(e.id, e.digest, answer, 'terminal'));
    tell(at, told, e.id);
    const now: EffectView | undefined = told.ok ? undefined : rowOf(at, e.id);
    shown = now?.state === 'waiting' && !isSameCard(now, e) ? now : undefined;
  }
}

/** All of a row in the box, with what can be done with it. */
async function showRow(at: At, e: EffectView): Promise<void> {
  if (e.state === 'waiting') return askCard(at, e, [{ label: 'No, don’t do it', value: 'no' }]);
  const { host, desk } = at;
  switch (await host.confirm(boxFor(e, [LEAVE_IT, ...choicesFor(e)]))) {
    case 'back':
      return takeBack(at, e);
    case 'now':
      return tell(at, await waitFor(at, e, () => desk.sendNow(e.id, 'terminal')), e.id);
    case 'happened':
      return tell(at, desk.settle(e.id, true, 'terminal'), e.id);
    case 'not':
      return tell(at, desk.settle(e.id, false, 'terminal'), e.id);
    case 'wrong':
      return tell(at, desk.wrong(e.id, 'terminal'), e.id);
    case 'again':
      return askAgain(at, e);
    case 'allow':
      return allow(at, { effect: e.id }, titleOf(e));
  }
}

/** Has quail ask once more for what was not done, and shows the new card at once. Nothing is done without a yes to it. */
async function askAgain(at: At, e: EffectView): Promise<void> {
  const told = at.desk.again(e.id, 'terminal');
  // The newest is the last of them.
  const card = told.ok ? at.desk.view().waiting.findLast(({ kind }) => kind === e.kind) : undefined;
  return card ? askCard(at, card) : tell(at, told, e.id);
}

// What quail did

/** How many receipts /assistant did lists. */
const LISTED = 20;

async function listReceipts({ host, desk }: At): Promise<void> {
  const { sortedToday } = await import('../../initiative/initiative');
  const { sortedSaid } = await import('../../initiative/sort');
  const all = desk.receipts({}).slice(0, LISTED);
  const sorted = sortedSaid(sortedToday(Date.now()));
  if (!all.length && !sorted) return host.notice('Quail has not done anything yet.');
  if (all.length) host.say(`**What quail did**\n\n${all.map(receiptItem).join('\n')}`);
  if (sorted) host.notice(sorted);
}

function receiptItem(e: EffectView): string {
  const { came, by, undo } = receiptParts(e, Date.now(), HOW);
  return `- \`${e.id}\` ${literalMarkdown(came)}  \n  _${literalMarkdown(by)}_${undo ? ` · undo: \`${undo}\`` : ''}`;
}

// What it does by itself

const grantItem = (g: GrantView, heading: string): PickItem => ({
  ...{ label: `${g.id}  ${inOneLine(g.title)}`, value: `grant:${g.id}`, hint: grantHint(g), heading },
});
const offerItem = ({ from, said, record }: OfferView): PickItem => ({
  ...{ label: inOneLine(said), value: `offer:${from.effect}`, hint: inOneLine(record) },
  heading: OFFERS,
});
const starterItem = ({ name, said, problem }: StarterView): PickItem => ({
  ...{ label: inOneLine(said), value: `starter:${name}`, heading: 'Let quail do something by itself' },
  ...(problem && { hint: inOneLine(problem) }),
});

async function listAllowed(at: At): Promise<void> {
  const { grants, offers, starters, ended } = at.desk.view();
  const items = [
    ...grants.map((g) => grantItem(g, 'What it does by itself')),
    ...offers.map(offerItem),
    ...starters.filter(({ on }) => !on).map(starterItem),
    ...ended.map((g) => grantItem(g, 'Ended lately')),
  ];
  if (!items.length) return at.host.notice('Quail does nothing by itself, and there is nothing to allow now.');
  const picked = await at.host.pick({ title: 'What quail may do by itself', items });
  const [what, ...rest] = picked?.split(':') ?? [];
  const name = rest.join(':');
  const grant = [...grants, ...ended].find(({ id }) => `${id}` === name);
  const offer = offers.find(({ from }) => `${from.effect}` === name);
  const starter = starters.find((s) => s.name === name);
  if (what === 'grant' && grant)
    return grant.ended ? allow(at, { grant: grant.id }, grant.title) : showGrant(at, grant);
  if (what === 'offer' && offer) return showOffer(at, offer);
  if (what === 'starter' && starter) return begin(at, starter);
}

async function showGrant(at: At, g: GrantView): Promise<void> {
  const { host, desk } = at;
  const { AROUND_ITS_END_MS } = await import('../../autonomy/allowable');
  const isEnding = g.expires - Date.now() <= AROUND_ITS_END_MS;
  const choices = [
    LEAVE_IT,
    { label: 'Ask me each time', value: 'end' },
    ...(g.takenBack ? [{ label: 'Go on', value: 'goOn' }] : []),
    ...(isEnding ? [{ label: 'Keep it for longer', value: 'keep' }] : []),
  ];
  const choice = await host.confirm({ title: `${g.id} · ${inOneLine(g.title)}`, body: grantBody(g), choices });
  if (choice === 'end') return tell(at, desk.end(g.id));
  if (choice === 'goOn') return tell(at, desk.goOn(g.id));
  if (choice === 'keep') return tell(at, desk.renew(g.id, 'terminal'));
}

async function showOffer(at: At, offer: OfferView): Promise<void> {
  const { host, desk } = at;
  const { effect } = offer.from;
  const choices = [
    NOT_NOW,
    { label: 'Allow it', value: 'allow' },
    { label: 'Don’t offer this for 30 days', value: 'later' },
    { label: 'Never offer this again', value: 'never' },
  ];
  const choice = await host.confirm({ title: OFFERS, body: offerBody(offer), choices });
  if (choice === 'later' || choice === 'never') return tell(at, desk.notNow(effect, choice === 'never'));
  if (choice !== 'allow') return;
  const told = desk.allow({ effect }, 'terminal', offer.said);
  return !told.ok && told.said !== undefined ? allow(at, { effect }, OFFERS) : tell(at, told);
}

/** Lets quail begin with something: asks for the place where there is one to choose, and then about the sentence. */
async function begin(at: At, { name, said, place, problem }: StarterView): Promise<void> {
  if (problem) return at.host.notice(inOneLine(problem), 'warn');
  if (!place) return allow(at, { starter: name }, said);
  const inShell = `Type ${IN_A_SHELL} may allow ${name} and then the ${place.label.toLowerCase()} in a shell.`;
  const other = place.typed ? [{ label: 'Another one…', value: 'else' }] : [];
  const items = [...place.choices.map((choice, i) => ({ label: inOneLine(choice), value: `${i}` })), ...other];
  if (!place.choices.length) return at.host.notice(inShell);
  const picked = await at.host.pick({ title: `${inOneLine(said)}: ${place.label.toLowerCase()}`, items });
  if (picked === 'else') return at.host.notice(inShell);
  const choice = picked === undefined ? undefined : place.choices[Number(picked)];
  if (choice !== undefined) return allow(at, { starter: name, place: choice }, said);
}

/**
 * Gives a standing yes once the owner has read the sentence of it. The desk refuses the first press with that sentence,
 * and each later one while there is something in it that wasn't in the box.
 */
async function allow(at: At, from: Parameters<Desk['allow']>[0], title: string): Promise<void> {
  const { host, desk } = at;
  let told = desk.allow(from, 'terminal');
  while (!told.ok && told.said !== undefined) {
    const { said } = told;
    const choice = await host.confirm({
      title: inOneLine(title),
      body: said.split('\n').map(inOneLine).join('\n\n'),
      choices: [NOT_NOW, { label: 'Allow it', value: 'allow' }],
    });
    if (choice !== 'allow') return;
    told = desk.allow(from, 'terminal', said);
  }
  tell(at, told);
}

// Whether it runs

function pause(at: At, words: string[]) {
  const until = words.length ? pauseEnd(words.join(' '), Date.now()) : undefined;
  if (words.length && until === undefined)
    return at.host.notice(`Write how long, such as ${HOW} pause 1h, or until when: ${HOW} pause 8:00.`, 'warn');
  tell(at, at.desk.pause({ until }));
}
