import type { Message } from 'ollama';
import { INTERRUPTED, replyShown } from '../interaction/strip';
import { BackendError, contextOverflow } from '../llm/backend';
import { isHosted } from '../llm/providers';
import { nameInOneLine } from '../util/text';
import type { StoredMessage } from './request';
import { type PictureSharing, sharesWith, wasShareable } from './sharedpicture';

/*
 * Pictures a model can't be sent. Every request carries the whole conversation, so one picture a server turns down
 * failed every message after it too. The picture stays in the conversation, where the owner sees it and a retry sends
 * it again, and requests leave it out and say so (StoredMessage.picturesLeftOut).
 */

/** What a server's refusal says: it could not take a picture, or it gives no reason, so it may be the picture. */
export type PictureFault = 'refused' | 'unexplained';

/**
 * Why a message's pictures are left out of requests: the model named takes none, or refused them (`tried`, which holds
 * whatever its server says of what it can see). They go again to another model. `kept`: a tool took them, and they stay
 * out until the conversation is on a model that may have them (leaveOutUnseen).
 */
export type PicturesLeftOut = { unseenBy: string; tried?: PictureFault; kept?: true };

/**
 * Reasons that are never about a picture, though the error may name one: a limit, a tool, a model called flash-image,
 * a reply llama-server could not parse and quotes.
 */
const ABOUT_ELSE = [
  /rate.?limit|quota|credits?\b|billing|\bper (?:minute|hour|day)\b/i,
  /\b(?:tools?|functions?|schema)\b/i,
  /\bfailed to parse input at pos\b/i,
  /\bmodel\b.{0,80}\b(?:not (?:found|available)|does(?:n't| not) exist|not a valid)|\b(?:no such|unknown|valid) model\b/i,
];

/** Names in an error, which say nothing of what is wrong: a quoted word, or one joined by - / _ or :. */
const NAMES = /(['"`“‘])\S*?['"`”’]|\S*\w[-/_:]\w\S*/g;

/** A picture's own field or type, which NAMES would take for a name. */
const PICTURE_FIELD = /\bimage_url\b|\bimage\/(?:\*|\w)/i;

const PICTURE = /\b(?:images?|pictures?|photos?|vision|multi-?modal|mime|media type|base64|mmproj)\b/i;

/** The words of an error that gives no reason: "Provider returned error", "Bad Request", an empty JSON error. */
const SAYS_NOTHING = new Set(
  (
    'a an the your allowed api argument bad body bytes client code contains content entity error errors exceeds failed ' +
    'http input invalid is json large limit maximum message null number occurred of param payload please processing ' +
    'provider request returned server size something status too try again type unexpected unknown unprocessable ' +
    'upstream validation was went while wrong'
  ).split(' '),
);

/** fail()'s words for an error that is a web page: a proxy's, which never says what is wrong with the request. */
const WEB_PAGE = /with an HTML error page/;

/** Statuses that say the request itself was at fault. Not 402 (no credit), 401 or 403 (the key) or 429 (the rate). */
const AT_FAULT = new Set([400, 413, 415, 422]);

/** An error's own words, past the "provider 400:" quail puts first: a provider may be called "vision". */
const ownWords = (message: string) => message.replace(/^\S+ \d{3}: ?/, '');

/** Whether an error's own words give no reason. */
function givesNoReason(message: string): boolean {
  if (WEB_PAGE.test(message)) return true;
  const words = ownWords(message).match(/[a-z]+/gi) ?? [];
  return words.every((word) => SAYS_NOTHING.has(word.toLowerCase()));
}

/** Whether an error's own words are about a picture, not only a name with "image" in it. */
function namesPicture(message: string): boolean {
  if (WEB_PAGE.test(message) || ABOUT_ELSE.some((reason) => reason.test(message))) return false;
  return PICTURE_FIELD.test(message) || PICTURE.test(ownWords(message).replace(NAMES, ' '));
}

/**
 * What an error says about the pictures in the request; undefined when it is about something else. llama-server names
 * them ("Failed to load image or audio file"), whatever the status: 500 when the model has no projector, and
 * OpenRouter answers 404 when no endpoint takes images. A provider's 400 often gives no reason at all. Any reason that
 * names no picture (a parameter, a full context) is taken at its word, unless only the provider behind OpenRouter gave
 * it: many word a picture they don't take as a fault of the message ("Input should be a valid string"). Of an error that
 * tells several refusals, each is judged, and one that names a picture counts most.
 */
export function pictureFault(e: unknown): PictureFault | undefined {
  if (!(e instanceof BackendError)) return undefined;
  if (e.refusals) {
    const faults = e.refusals.map(pictureFault);
    return faults.find((fault) => fault === 'refused') ?? faults.find(Boolean);
  }
  const said = e.said ?? e.message;
  if (contextOverflow(said)) return undefined;
  if (e.kind !== 'bad_request' && e.kind !== 'server' && e.kind !== 'model_not_found') return undefined;
  if (namesPicture(e.message) && !contextOverflow(e.message)) return 'refused';
  return e.status !== undefined && AT_FAULT.has(e.status) && givesNoReason(said) ? 'unexplained' : undefined;
}

/** Whether a message's pictures go with requests. */
const goes = (m: StoredMessage): boolean => !!m.images?.length && !m.picturesLeftOut;

/** The words of a trouble that may pass. An error in the middle of a reply is a 500 too, whatever its server meant. */
const MAY_PASS = /overload|busy|capacity|temporar|unavailable|timed? ?out|\binternal\b|\bagain\b|\bretry\b/i;

/**
 * Whether a server refused the pictures it was sent with a 500, which would otherwise be asked again as a busy one's
 * is. Not when it says so of a trouble that may pass, nor when `model` was the last to reply (`answeredBy`) and has
 * answered them all: it has read them, so another try is likely to work.
 */
export function refusedOutright(
  e: unknown,
  messages: readonly StoredMessage[],
  model: string,
  answeredBy: string | undefined,
): boolean {
  if (!(e instanceof BackendError) || e.status !== 500 || pictureFault(e) !== 'refused') return false;
  if (MAY_PASS.test(e.message)) return false;
  return messages.slice(answeredBy === model ? messages.findLastIndex(isReply) + 1 : 0).some(goes);
}

/** The model that last replied, which has read the pictures it was sent; undefined when that isn't known. */
export const answeredBy = (messages: readonly StoredMessage[]): string | undefined =>
  messages.findLast((m) => m.by)?.by;

/** A reply the model wrote, not only the note that the turn was stopped before it wrote one. */
function isReply(m: Message): boolean {
  if (m.role !== 'assistant') return false;
  const { text, stopped } = replyShown(m.content);
  return stopped !== INTERRUPTED || text !== '' || !!m.tool_calls?.length;
}

/**
 * What a request to `model` says in place of a message's pictures; undefined when they go with it. A hosted model may
 * have been sent some tools' pictures and not these. Any other is told what it always was: those are bytes in its cache.
 */
export function leftOutNote(m: StoredMessage, model?: string): string | undefined {
  const { picturesLeftOut: why, images } = m;
  if (!why || !images?.length) return undefined;
  const [pictures, are, them] = images.length === 1 ? ['picture', 'is', 'it'] : ['pictures', 'are', 'them'];
  const reason =
    why.tried === 'refused'
      ? `the model server refused ${them}`
      : why.tried === 'unexplained'
        ? 'the model server refused the message and gave no reason'
        : why.kept
          ? isHosted(model ?? why.unseenBy)
            ? `this model may not be sent ${them}`
            : 'this model is not sent the pictures that tools take'
          : `this model can't take ${them}`;
  return `[the ${pictures} with this message ${are} left out: ${reason}]`;
}

/** The messages after a refusal, and what the owner is told after the server's own error. */
export interface AfterRefusal {
  messages: StoredMessage[];
  says: string;
}

/**
 * What a refusal leaves out of later requests: the owner's pictures no reply has followed. With none, all of them are
 * left out for `model`, which takes none as it seems: when the refusal names pictures, or gives no reason and it was
 * another model that answered them (`answeredBy`, the last to reply). Pictures the same model has answered were read,
 * so its refusal without a reason is about something else (undefined: nothing changes).
 */
export function leaveOutAfterRefusal(
  messages: readonly StoredMessage[],
  fault: PictureFault,
  model: string,
  answeredBy = model,
): AfterRefusal | undefined {
  const picturesLeftOut = { unseenBy: model, tried: fault };
  const answered = messages.findLastIndex(isReply);
  const refused = messages.filter((m, i) => i > answered && m.role === 'user' && goes(m));
  if (refused.length) {
    const last = messages.findLast((m) => m.kind === 'owner');
    return {
      messages: messages.map((m) => (refused.includes(m) ? { ...m, picturesLeftOut } : m)),
      says: refusedSays(
        fault,
        refused.reduce((n, m) => n + (m.images?.length ?? 0), 0),
        refused[0] === last,
      ),
    };
  }
  if ((fault === 'unexplained' && answeredBy === model) || !messages.some(goes)) return undefined;
  return { messages: messages.map((m) => (goes(m) ? { ...m, picturesLeftOut } : m)), says: UNSEEN_AFTER_ALL[fault] };
}

const UNSEEN_AFTER_ALL: Record<PictureFault, string> = {
  refused:
    'The pictures sent earlier in this conversation are left out of the next messages, because the server refused them. Use /retry to send your message again.',
  unexplained:
    'It may be the pictures sent earlier in this conversation, so they are left out of what this model reads. Use /retry to send your message again.',
};

/** `inLast`: they came with the last message, the only one /retry sends again. */
function refusedSays(fault: PictureFault, count: number, inLast: boolean): string {
  const [pictures, they, are, stay, them] =
    count === 1 ? ['picture', 'it', 'is', 'stays', 'it'] : ['pictures', 'they', 'are', 'stay', 'them'];
  const kept =
    fault === 'refused'
      ? `The ${pictures} ${stay} in this conversation but ${are} left out of the next messages, so you can go on without ${them}.`
      : `It may be the ${pictures}, so ${they} ${are} left out of the next messages but ${stay} in this conversation.`;
  return `${kept} To send ${them} again, ${inLast ? 'use /retry' : `attach ${them} to a new message`}.`;
}

/** A turn that goes on without some pictures: `mark` is on each of them, and on nothing else. */
export interface WithoutPictures extends AfterRefusal {
  mark: PicturesLeftOut;
}

/**
 * What a hosted server's refusal leaves out so that the turn can go on at once: the pictures tools took that `model` has
 * not answered yet, which are all that is new to it. Undefined when there are none, so a server that refuses the
 * message without them as well is not asked again and again. The owner's own are theirs to send again
 * (leaveOutAfterRefusal), and a trouble that may pass is waited for like any other.
 */
export function goOnWithout(
  e: unknown,
  messages: readonly StoredMessage[],
  model: string,
): WithoutPictures | undefined {
  const fault = pictureFault(e);
  if (!fault || mayPass(e as BackendError)) return undefined;
  const answered = messages.findLastIndex((m) => isReply(m) && (m.by ?? model) === model);
  const refused = messages.filter((m, i) => i > answered && m.role === 'tool' && goes(m));
  if (!refused.length) return undefined;
  const mark = { unseenBy: model, tried: fault };
  const [pictures, they, are] = countedAs(refused);
  const name = nameInOneLine(model);
  const says =
    fault === 'refused'
      ? `The server of ${name} refused the ${pictures} that a tool took, so ${they} ${are} left out of what it reads`
      : `The server of ${name} refused the message. It may be the ${pictures} that a tool took, so ${they} ${are} left out of what it reads`;
  return { messages: messages.map((m) => (refused.includes(m) ? { ...m, picturesLeftOut: mark } : m)), says, mark };
}

/**
 * The messages with the pictures back that a turn went on without (`mark`) and got no answer all the same: nothing
 * shows that they were the trouble, and a picture must not stay out for it.
 */
export function giveBack(messages: readonly StoredMessage[], mark: PicturesLeftOut): AfterRefusal {
  const [pictures, they, are] = countedAs(messages.filter((m) => m.picturesLeftOut === mark));
  return {
    messages: messages.map((m) => {
      if (m.picturesLeftOut !== mark) return m;
      const { picturesLeftOut: _, ...back } = m;
      return back;
    }),
    says: `The server didn't answer without the ${pictures} that a tool took either, so ${they} ${are} sent again with your next message.`,
  };
}

/** The words for the pictures of these messages: one or several. */
function countedAs(messages: readonly StoredMessage[]): [pictures: string, they: string, are: string] {
  const count = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  return count === 1 ? ['picture', 'it', 'is'] : ['pictures', 'they', 'are'];
}

/** Whether an error from the server's side is of a trouble that may pass. Its 4xx never is: it is about the request. */
const mayPass = (e: BackendError): boolean =>
  e.status === undefined || e.status > 500 || (e.status === 500 && MAY_PASS.test(e.message));

/** A server's message with a full stop where it has none, so that a sentence can follow it. */
export const asSentence = (text: string) => text.trimEnd().replace(/(?<![.!?])$/, '.');

/** The server's error with what became of the pictures after it. */
export function withPictureNews(e: BackendError, says: string): BackendError {
  return new BackendError(`${asSentence(e.message)} ${says}`, e.kind, e.status);
}

/**
 * The model a request goes to: whether it sees (undefined when only trying can tell), whether it runs on this machine
 * (runsHere), its server (serverOf), and whether it may have tools' pictures when it runs elsewhere (without that, no).
 */
export interface PictureReader {
  model: string;
  sees: boolean | undefined;
  here: boolean;
  server: string | undefined;
  sharing?: PictureSharing;
}

/**
 * The messages as the model can take them; the same objects where nothing changed. A model that can't see (`sees`
 * false) gets no pictures, a tool's included, and one that can gets them back. They stay out for a model that has
 * refused them, and for one that couldn't see them when nothing says that it can now (undefined).
 *
 * The owner's pictures go to any other model, since they chose to send them. A tool's go to a model on this machine that
 * sees, or whose server they were taken for: a screenshot is taken only for a local model that can see it
 * (modelSeesImages), and must not leave later with the conversation. Elsewhere only those go that the owner's setting
 * lets out (sharedpicture.ts).
 */
export function leaveOutUnseen(messages: readonly StoredMessage[], to: PictureReader): StoredMessage[] {
  return messages.map((m) => {
    if (!m.images?.length) return m;
    const why = whyLeftOut(m, to);
    if (why === m.picturesLeftOut) return m;
    const { picturesLeftOut: _, ...seen } = m;
    return why ? { ...seen, picturesLeftOut: why } : seen;
  });
}

/** Why `m`'s pictures stay out of a request; undefined when they go. The mark it has already is kept where it holds. */
function whyLeftOut(m: StoredMessage, to: PictureReader): PicturesLeftOut | undefined {
  const { model, sees } = to;
  const why = m.picturesLeftOut;
  if (sees === false) return why && !why.kept ? why : { unseenBy: model };
  if (why?.unseenBy === model && (why.tried || (sees === undefined && !why.kept))) return why;
  if (m.role !== 'tool' || toolPicturesGo(m, to)) return undefined;
  return why?.kept ? why : { unseenBy: model, kept: true };
}

/** Whether the pictures a tool took go to a model that isn't known to be blind. */
function toolPicturesGo(m: StoredMessage, { sees, here, server, sharing }: PictureReader): boolean {
  if (!here) return sharesWith(sharing) && wasShareable(m);
  return !!sees || (m.takenFor !== undefined && m.takenFor === server);
}

/** What the owner is told when pictures are left out for `model` that went before; undefined when none are. */
export function leftOutNotice(
  before: readonly StoredMessage[],
  after: readonly StoredMessage[],
  to: PictureReader,
): string | undefined {
  const left = after.filter((m, i) => m.picturesLeftOut && m !== before[i]);
  if (left.some((m) => m.picturesLeftOut?.kept)) return keptNotice(to);
  if (!left.length) return undefined;
  return `${nameInOneLine(to.model)} can't see images, so the pictures sent earlier in this conversation are left out of what it reads.`;
}

/** Why a tool's pictures stay here: the model is hosted or may run elsewhere, or its server can't say if it sees. */
function keptNotice({ model, here, sharing }: PictureReader): string {
  const name = nameInOneLine(model);
  if (isHosted(model)) return keptFromHosted(name, sharing);
  const unsure = here ? `whether ${name} can see images` : `that ${name} runs on this computer`;
  return `quail can't tell ${unsure}, ${KEPT_HERE}`;
}

const KEPT_HERE =
  'so the pictures that tools took in this conversation, such as screenshots, are not sent to it. To show it one, attach the picture to a message.';

/** The same for a hosted model: with what the setting would change, but only where it would. */
function keptFromHosted(name: string, sharing: PictureSharing | undefined): string {
  const hosted = `${name} is a hosted model`;
  if (sharesWith(sharing))
    return `${hosted}, so some pictures that tools took in this conversation are not sent to it: those of the screen, of web pages where you may be signed in, from MCP servers, of secret files or files outside the project, of any file once a command took a picture of the screen, and any taken while [share] toolPictures was off. To show it one, attach the picture to a message.`;
  if (sharing?.on) return `${hosted}, and quail doesn't know that it takes pictures, ${KEPT_HERE}`;
  if (sharing?.takes)
    return `${hosted}, ${KEPT_HERE} To let it see the web pages, mockups, 3D views and picture files that tools show from now on, turn on Share tools’ pictures in /settings, or set [share] toolPictures = true in config.toml and restart quail.`;
  return `${hosted}, ${KEPT_HERE}`;
}
