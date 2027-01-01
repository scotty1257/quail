import type { EffectShown, EffectState } from '../autonomy/effect';
import type { Grant } from '../autonomy/grant';
import type { DataKind } from '../autonomy/label';
import type { Outcome } from '../autonomy/outcomes';
import type { DigestBody } from '../initiative/digestbody';
import type { NudgeKind } from '../initiative/kinds';
import type { AssistantNotice, KeeperState, SourceHealth, SourceName } from '../keeper/types';

/**
 * What every surface shows of the assistant: the shape of the page, and the words of a notification
 * (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 16). The page bundles this file, so it loads types alone.
 */

/** What the Assistant page, `/assistant` and `quail assistant` all draw. src/autonomy/desk.ts builds it. */
export interface AssistantView {
  /** Higher than before when there may be something new to read. */
  rev: number;
  /** The engine's clock when it made this. A page counts down with it, not with its own. */
  now: number;
  on: boolean;
  state: KeeperState;
  paused?: { since: number; until?: number };
  /** When the database was found to be another one, while the owner has not pressed Resume since. */
  recordsReplaced?: number;
  /** The one line under the title. */
  status: string;
  waiting: EffectView[];
  questions: QuestionView[];
  held: EffectView[];
  unknown: EffectView[];
  grants: GrantView[];
  /** Standing yeses that ended in the last 14 days. */
  ended: GrantView[];
  offers: OfferView[];
  starters: StarterView[];
  sources: SourceView[];
  /** The questions of setup, each with how it stands. */
  outcomes: OutcomeView[];
  model: { name: string; hosted: boolean };
  /** Whether the owner's mail account is set up. Setup shows its mail form while it isn't. */
  mailSetUp: boolean;
  /** Why new mail isn't sorted, while quail should sort it and can't: ready to show. */
  sorting?: string;
  spending: { today: number; most: number; unknown: number };
  recording: ('screen' | 'demonstration' | 'call' | 'live')[];
  /** Set while assistant.phone is on. */
  phone?: { reaches: boolean; devices: string[] };
  /** What quail said by itself, and what the owner said about that. Absent while there is none of it. */
  initiative?: InitiativeView;
  /** The missions' part, in the same way. */
  missions?: unknown;
}

/** What quail said by itself and why, what it watches for, and what it keeps quiet about (src/initiative/view.ts). */
export interface InitiativeView {
  /** What the owner was told and has not answered, the newest first. */
  told: NudgeView[];
  watching: WantView[];
  quiet: ToneView[];
  digest?: DigestView;
  /** macOS showed none of the last three notifications with a sound. */
  unseen?: true;
}

/** What the owner can press on something quail said. */
export type NudgeCan = 'done' | 'later' | 'quiet' | 'sooner' | 'draft';

/** One thing quail said. `title` and `text` can have a stranger's words in them: one line each, with nothing hidden. */
export interface NudgeView {
  id: number;
  title: string;
  text: string;
  /** When the thing happened. */
  at: number;
  kind: NudgeKind;
  /** "You would really mind missing it.": why quail said it, and why then. By code, a line each. */
  why: string[];
  /** The cards of the same look that still wait. */
  effects: EffectView[];
  can: NudgeCan[];
  /** A mail from before quail was set up. */
  old?: true;
  /** What Draft is called for this one. */
  draft?: string;
}

/** What quail watches the mail for. */
export interface WantView {
  id: number;
  /** As the owner typed it. */
  words: string;
  who?: string;
  /** How it tells them: "In the next summary." */
  when: string;
  until: number;
  /** They are told when it has not come by then. */
  missingBy?: number;
}

/** What a model read in the words of a wish, to be sent back with the yes. Code checks it against the words each time. */
export interface WishForm {
  /** An address, a domain or a name; empty for anybody. */
  who: string;
  when: 'at_once' | 'soon' | 'summary';
  every: boolean;
  /** YYYY-MM-DD, or empty. */
  by: string;
}

/** A word of the owner's about how loud something may be. */
export interface ToneView {
  id: number;
  said: string;
  /** `sooner` can be ended from anywhere. Ending one of the others makes quail louder: only at the Mac. */
  say: 'unread' | 'never' | 'digest' | 'sooner';
}

/** A summary. `lines`: what its parts name, as it is by now. `text`: all of it as lines, for a terminal. */
export interface DigestView {
  id: number;
  body: DigestBody;
  shown: number;
  read?: number;
  lines: NudgeView[];
  text: string;
}

export interface OutcomeView {
  name: Outcome['name'];
  asks: string;
  /** What the owner answered; absent: not yet. */
  say?: 'yes' | 'here' | 'no';
  /**
   * The sentence of each standing yes that a yes or 'here' gives, a line each, to stand under the question. Absent when it
   * gives none that isn't in force. The desk wants back what the owner read of it (Desk.setUp).
   */
  gives?: string;
  /** Answered with a yes, and yet nothing would happen: what is missing. */
  missing?: string;
}

export interface EffectView {
  id: number;
  digest: string;
  kind: string;
  shown: EffectShown;
  state: EffectState;
  /** A card: why it asks ("Quail asks because: ..." stands before it). Held: why it was put off. Else what went wrong. */
  why?: string;
  /** What led to it, by code from the inbox rows: "a mail from ana@example.com, 27 December 09:12". */
  because: string[];
  /** "Left out: 3 mails, ...". */
  leftOut?: string;
  /** "Quail has seen no mail between you and this address." Worked out when it is drawn, so it isn't in the digest. */
  heed?: string;
  receipt?: string;
  /** "You, on the Mac", "You, on your iPhone", "Allowed since 3 December". */
  decided?: string;
  /** Held: when it goes out. Absent: nobody is here to stop it, so the time starts when the owner is back. */
  due?: number;
  /** A card: when it was made. Everything else: when it last changed. */
  at: number;
  can: ('answer' | 'change' | 'fromNowOn' | 'takeBack' | 'sendNow' | 'settle' | 'again' | 'wrong')[];
  /** With 'change' in `can`: what the owner may change, with what it is now. */
  fields?: { name: string; label: string; type: 'line' | 'text' | 'when' | 'minutes' | 'inputs'; value: string }[];
  /** The sentence of the standing yes this card can give, and under it what still asks. */
  offer?: string;
  stillAsks?: string;
  /** Why this card can't give one. Never with `offer`. */
  noOffer?: string;
  sessionUid?: string;
}

export interface QuestionView {
  id: number;
  text: string;
  choices: string[];
  /** What quail does when nobody answers in time. */
  otherwise?: string;
  because: string[];
  until: number;
  sessionUid?: string;
}

/**
 * A standing yes. It has all of the Grant, so that the page can work out what a new one at the same place would be, with
 * widened() and grantSentence(), before the owner agrees to it.
 */
export interface GrantView {
  id: number;
  kind: string;
  scope: string;
  from: Grant['from'];
  mayTell: readonly DataKind[];
  /** "Send mail to ana@example.com". */
  title: string;
  said: string;
  /** When the owner allowed it: the day a new one says it takes the place of. */
  made: number;
  /** "On trial, 2 of 5" or "Trusted". Absent for what can be undone. */
  stage?: string;
  /** Why it is on trial again. */
  trialWhy?: string;
  /** "You took back 3 of the last 10. Go on?" */
  takenBack?: string;
  used: number;
  usedToday: number;
  perDay: number;
  lastUsed?: number;
  expires: number;
  mission?: string;
  ended?: { at: number; why: string };
}

export interface OfferView {
  from: { effect: number };
  said: string;
  /** "You have said yes to this 3 times in a row." */
  record: string;
  /** "In the last 30 days it would have covered 3 of the 4 you answered." */
  covers: string;
  stillAsks: string;
}

export interface StarterView {
  name: string;
  /** What it lets quail do, as the line beside its button. */
  said: string;
  ticked: boolean;
  /** All it gives is in force. */
  on: boolean;
  /** Whose words may lead to it, and what it may tell. Absent where that depends on the place. */
  from?: Grant['from'];
  mayTell?: readonly DataKind[];
  /**
   * What the owner agrees to: the sentence of each standing yes it gives, a line each. Absent with a place to choose: then
   * the desk's first answer has it (Told.said in src/autonomy/desk.ts).
   */
  gives?: string;
  /** Why it can't be given now, and what to do. */
  problem?: string;
  place?: { label: string; typed: boolean; choices: string[] };
}

export interface SourceView extends SourceHealth {
  name: SourceName;
  label: string;
  on: boolean;
  looked?: number;
  /** Its data goes to a hosted model. */
  shared: { kind: DataKind; on: boolean }[];
}

const two = (n: number) => String(n).padStart(2, '0');

/** clockSaid() of src/autonomy/said.ts for a notification that goes up now. That file can't be loaded here. */
function clock(at: number): string {
  const then = new Date(at);
  const time = `${two(then.getHours())}:${two(then.getMinutes())}`;
  if (then.toDateString() === new Date().toDateString()) return time;
  return `${time} on ${then.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`;
}

type NoticeOf<W extends AssistantNotice['what']> = Extract<AssistantNotice, { what: W }>;
type NoticeText = { title: string; body: string };

/** A card's title in the middle of a sentence: "send a mail to ana@example.com". */
const inSentence = (title: string): string => title.charAt(0).toLowerCase() + title.slice(1);

function waitingText({ count, title }: NoticeOf<'waiting'>): NoticeText {
  const body = count > 1 ? `${count} actions need your answer.` : 'An action needs your answer.';
  return {
    title: 'Quail is waiting for you',
    body: title !== undefined && count === 1 ? `${title}. It needs your answer.` : body,
  };
}

function heldText({ due, title, again, screen }: NoticeOf<'held'>): NoticeText {
  const will = title === undefined ? 'send something' : inSentence(title);
  const when = `${screen ? 'It starts' : 'It goes out'} at ${clock(due)}.`;
  return {
    title: `Quail is about to ${screen ? 'use your screen' : will}`,
    body: again ? `It was held while you were away. ${when}` : when,
  };
}

const unknownText = ({ title }: NoticeOf<'unknown'>): NoticeText =>
  title === undefined
    ? { title: "Quail isn't sure something was sent", body: 'Look at it on the Assistant page.' }
    : { title: "Quail isn't sure this was done", body: `${title}. Look at it on the Assistant page.` };

const NOT_SENT = ["Something you planned wasn't sent", "Quail didn't send what you planned"] as const;

/** What a notice of something planned says: its title without and with details, and what happened and what to do. */
function failedWords({ effect, how }: NoticeOf<'failed'>): { titles: readonly [string, string]; body: string } {
  switch (how) {
    case 'again':
      // A pause asks about it again before its time, so this may not sound as if that had passed.
      return {
        titles: ['Something you planned needs your answer again', 'What you planned needs your answer again'],
        body: "It hasn't been sent. Open the Assistant page to read why.",
      };
    case 'late':
      return {
        titles: ['Something you planned is late', 'Quail is late with what you planned'],
        body: "Quail can't look for new mail, so it doesn't know whether they have written again. Check Mail on the Assistant page, or press Send now there.",
      };
    case 'replaced':
      return {
        titles: ["Quail isn't sure something you planned was sent", "Quail isn't sure it sent what you planned"],
        body: 'Its records were replaced. Look in your sent mail before you ask for it again.',
      };
    case 'unreadable':
      return { titles: NOT_SENT, body: "Quail can't read it any more. Write it again, or ask quail to." };
    default:
      return {
        titles: NOT_SENT,
        body: `Ask for it again on the Assistant page, or type quail assistant again ${effect}.`,
      };
  }
}

/** Something planned that was not done at its time: the owner counts on it, so this says what to do next. */
function failedText(n: NoticeOf<'failed'>): NoticeText {
  const { titles, body } = failedWords(n);
  return n.title === undefined ? { title: titles[0], body } : { title: titles[1], body: `${n.title}. ${body}` };
}

function nudgeText({ kind, title, text, more = 0 }: NoticeOf<'nudge'>, details: boolean): NoticeText {
  if (details) return { title, body: more ? `${text} And ${more} more on the Assistant page.` : text };
  if (kind === 'leave') return { title: 'Time to leave', body: 'Open Quail to see where to.' };
  return more
    ? { title: `Quail has ${more + 1} things for you`, body: 'Open the Assistant page to see them.' }
    : { title: 'Quail has something for you', body: 'Open the Assistant page to see it.' };
}

function missionText({ came, title }: NoticeOf<'mission'>): NoticeText {
  const about = title === undefined ? '' : `: ${title}`;
  return came === 'done'
    ? { title: `A mission is done${about}`, body: 'Open the Assistant page to see what came of it.' }
    : { title: `A mission is back with you${about}`, body: 'Open the Assistant page to see where it stands.' };
}

/** By the day the summary is about, and not by the clock: after a crash it goes up long after it was made. */
function digestText({ count, events, day: about }: NoticeOf<'digest'>): NoticeText {
  const which = about === 'today' ? 'morning summary' : 'evening summary';
  const news = count ? `${count} ${count === 1 ? 'thing' : 'things'}` : '';
  const day = events ? `what's on ${about}` : '';
  const said = news && day ? `${news}, and ${day}` : news || day || 'nothing new';
  return { title: `Your ${which}`, body: `${said.charAt(0).toUpperCase()}${said.slice(1)}.` };
}

/**
 * The words of a notification. It can stand on a locked screen, so it names nothing unless the owner allowed that
 * (`details`: assistant.noticeDetails).
 */
export function noticeText(n: AssistantNotice, details: boolean): { title: string; body: string } {
  const title = details && 'title' in n ? n.title : undefined;
  switch (n.what) {
    case 'waiting':
      return waitingText({ ...n, title });
    case 'held':
      return heldText({ ...n, title });
    case 'unknown':
      return unknownText({ ...n, title });
    case 'failed':
      return failedText({ ...n, title });
    case 'source':
      return { title: `Quail can't read your ${n.source} any more`, body: 'Open the Assistant page to see why.' };
    case 'nudge':
      return nudgeText(n, details);
    case 'mission':
      return missionText({ ...n, title });
    case 'digest':
      return digestText(n);
  }
}
