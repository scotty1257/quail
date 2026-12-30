import type { Message, Tool, ToolCall } from 'ollama';
import { type CardDisplay, readCardDisplay } from '../interaction/card';
import { readSources, type Source } from '../interaction/citations';
import { type FinanceDisplay, readFinanceDisplay } from '../interaction/finance';
import { readShownImages } from '../interaction/images';
import { type MapDisplay, readMapDisplay } from '../interaction/map';
import type { TurnPins } from '../interaction/turnpins';
import { readWeatherDisplay, type WeatherDisplay } from '../interaction/weather';
import { takesReasoningBack } from '../llm/providers';
import type { ReasoningDetail } from '../llm/reasoningdetails';
import type { ShownImage } from '../tools/registry';
import { asSent, canonicalArguments } from './callargs';
import type { AgentEvent } from './events';
import type { MessageKind } from './kind';
import { leftOutNote, type PicturesLeftOut } from './refusedpicture';
import type { Owed } from './steer';

// Pure helpers in a module of their own, so that egress.ts and storedcall.ts don't import this file (see callargs.ts).
export { asSent, canonicalArguments, unwrapCall } from './callargs';

/**
 * The only code that turns session state into a request body.
 *
 * A model server can reuse its KV cache only for the part of a prompt that is byte-identical to what it saw
 * before. So the request is assembled from:
 * - a frozen prefix (system prompt + tool schemas), fixed for the life of the session, and
 * - an append-only history whose messages are serialized canonically, so the same state always produces the
 *   same bytes and an earlier message never changes once it has been sent.
 * Volatile facts (time, git status, plan, finished jobs) ride on the newest message as a reminder and then stay
 * in history verbatim.
 */

export type ReasoningReplay = 'preserve' | 'drop';

export interface FrozenPrefix {
  system: string;
  tools: Tool[];
}

export interface RequestState {
  prefix: FrozenPrefix;
  history: readonly Message[];
  reasoning: ReasoningReplay;
  /** The model it goes to (StoredMessage.sentTo); without one, every message goes out whole. */
  model?: string;
}

export interface BuiltRequest {
  messages: Message[];
  tools?: Tool[];
}

/** Pure: same state → same request, byte for byte. */
export function buildRequest(state: RequestState): BuiltRequest {
  const messages: Message[] = [{ role: 'system', content: state.prefix.system }];
  for (const m of state.history) messages.push(canonicalMessage(m, state.reasoning, state.model));
  return state.prefix.tools.length ? { messages, tools: state.prefix.tools } : { messages };
}

export function canonicalToolCall(tc: ToolCall): ToolCall {
  return { function: { name: tc.function.name, arguments: canonicalArguments(tc.function.arguments) } };
}

/**
 * A message as the session keeps and saves it: the model's fields, when it was said (`at`, milliseconds since 1970) on
 * the owner's messages and quail's replies, and on a tool result the map of the places it found (`map`) and the pages a
 * search found (`sources`), the pictures it made (`shownImages`), the forecast a weather result fetched (`weather`),
 * the prices or company figures a finance result fetched (`finance`) and a display card (`card`). They are for the
 * transcript a client draws.
 * None reaches a model: canonicalMessage copies only the fields below, so the request and the cached prefix are the
 * same bytes with or without them.
 *
 * `ownWords` is what the owner sent, without anything quail added: the text a retry sends again, and the only text
 * whose @mentions and image paths are read for it. It is stored because it can't be recovered from `content` (text from
 * a web page or a hook can survive stripContext). It is never set on text quail or a repository wrote (a custom
 * command, a skill, an MCP prompt, a briefing), and a message without it attaches nothing (fails closed). `unread` are
 * paths in `ownWords` that the owner didn't write: an edit of such text keeps them there unread. Piped text is in its
 * <input> block in `ownWords`, also when the owner typed nothing and `content` is that text alone; typedWords leaves it
 * out.
 *
 * `typedLine` is what the owner typed for text they didn't write: the slash command that ran a command file, a skill or
 * a server's prompt, and '' for a prompt nobody typed anything for (a briefing). An edit keeps it and adds what was
 * typed then, on lines after it (typedAfterEdit). typedWords reads it before `ownWords`, so a search and memory never
 * take a command's output for the owner's words. A message a command wrote before quail kept it has neither.
 *
 * `kind` stays out of the request too: the same bytes reach the model whether a message carries one or not.
 *
 * `effect` is the id of the row in `effects` of what the call did for the owner (ToolResult.effect), and `effectKey` that
 * row's key: a reopened transcript asks that row what came of it, and offers its Undo from there, while the row with that
 * id still has that key. The model never sees either.
 *
 * `failed` marks the result of a call that changed no file though it was made to: one quail refused, or an edit or a
 * write that failed. A reopened transcript goes by it once compaction has taken the words that said so.
 *
 * `unstarted` marks the result of a call that never started, because the turn stopped at one before it in the step. A
 * reopened transcript has no row for it, as there was none.
 *
 * `label` is what a transcript and the conversation's title show in place of a prompt of quail's own: Today's briefing
 * by its name. A custom command, skill or MCP prompt is shown as its `typedLine` (shownInstead). The prompt itself, shown
 * as a message, read as one the owner had sent.
 *
 * `pins` are the model and thinking a custom command's file named for the turn the message started (readPins): which
 * providers the conversation was sent to. A retry reads the file again (retryPins).
 *
 * `by` is the model that wrote a reply: only that one is known to have read the pictures before it.
 *
 * `picturesLeftOut` marks a message whose pictures the model server turned down, or the model can't see or must not have
 * (src/agent/refusedpicture.ts): requests leave them out and say so, while the transcript and a retry still have them.
 *
 * `sentTo` is what requests to a model carry in place of the message's own text and calls, by the model's name, once
 * quail had to leave the middle out of them for its window (shortenMessages). A model without an entry gets the whole
 * message, so one with a larger window reads all of it, whatever was left out for another. It is stored so that every
 * later request to that model repeats the same bytes; the message itself keeps every word, for the transcript, a retry
 * and a summary. asSent reads it.
 * `takenFor` is the server (serverOf) of the model a tool result's pictures were made for: they may go there again, when
 * it is on this machine. `takenBy` is the tool that made them, by the name of the one that ran, and `shareable` says that
 * they may go to a hosted model while the owner's setting allows it (src/agent/sharedpicture.ts). quail sets both as the
 * call ends; a result without them never goes to one.
 *
 * `imagesGone` is how many of the message's images its save could not give back (src/store/images.ts). The model is told
 * where they were, so it does not answer about a picture it never got.
 *
 * `ownReasoning` is what a reply's model reasoned, as OpenRouter gave it, for that model alone (src/agent/ownreasoning.ts).
 * It is 'gone' once it can't go back any more: `thinking`, which quail read from it, doesn't go in its place either.
 * Whatever hands messages on as they are, other than a save, takes it out first (Conversation.forReaders).
 *
 * `steers` marks a message that the turn before it ended for (src/agent/steer.ts): sent again, it still carries that work
 * on. `owes` says which checks of edited files were still to be made after the message, and it holds until a later one
 * says otherwise. It is kept with the messages, and not by the session, so that it goes where the work goes: a cut that
 * takes the work takes it too, and a retry, a reopened conversation and a copy have it as it was there.
 */
export type StoredMessage = Message & {
  at?: number;
  /** Who a user-role message is from (src/agent/kind.ts); set by whoever appends it, never sent. */
  kind?: MessageKind;
  map?: MapDisplay;
  sources?: Source[];
  shownImages?: ShownImage[];
  weather?: WeatherDisplay;
  finance?: FinanceDisplay;
  card?: CardDisplay;
  effect?: number;
  effectKey?: string;
  failed?: true;
  unstarted?: true;
  ownWords?: string;
  typedLine?: string;
  unread?: string[];
  label?: string;
  pins?: TurnPins;
  by?: string;
  imagesGone?: number;
  picturesLeftOut?: PicturesLeftOut;
  sentTo?: Readonly<Record<string, SentTexts>>;
  takenFor?: string;
  takenBy?: string;
  shareable?: true;
  ownReasoning?: OwnReasoning | 'gone';
  steers?: true;
  owes?: Owed;
};

/** The reasoning of a reply that its model gets back while the conversation before it is what it was. */
export interface OwnReasoning {
  details: readonly ReasoningDetail[];
  /** The request it answered, as a hash (carriedReasoning). */
  answered: string;
}

/** `m` without the reasoning kept for its model. */
export function withoutReasoning<M extends Message>(m: M): M {
  if (!('ownReasoning' in m)) return m;
  const { ownReasoning: _, ...rest } = m as M & StoredMessage;
  return rest as unknown as M;
}

/**
 * A stored message as a program outside quail reads it (quail serve, an eval report): without the reasoning that only its
 * own model gets back, and without the row of `effects` it names, whose id and key are for quail's own clients alone.
 */
export function forOutside(m: StoredMessage): StoredMessage {
  if (!('ownReasoning' in m) && !('effect' in m) && !('effectKey' in m)) return m;
  const { ownReasoning: _reasoning, effect: _effect, effectKey: _key, ...rest } = m;
  return rest;
}

/** An event as `quail serve` streams it: a tool's result carries no row of `effects`, as in forOutside. */
export function eventForOutside(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_end') return event;
  const { effect: _effect, effectKey: _key, ...result } = event.result;
  return { ...event, result };
}

/** `m` with the reasoning kept for its model marked as gone, if it has any: no request sends it again. */
export const withReasoningGone = (m: StoredMessage): StoredMessage =>
  m.ownReasoning ? { ...m, ownReasoning: 'gone' } : m;

/**
 * The text of a reply's reasoning, where requests to `model` may carry it. Not through OpenRouter for a reply that came
 * with `reasoning_details`: those go back, or nothing does.
 */
export const replayedThinking = (m: Message, model: string | undefined): string | undefined =>
  (m as StoredMessage).ownReasoning && model !== undefined && takesReasoningBack(model) ? undefined : m.thinking;

/** What requests carry in place of a message's own text and calls. */
export type SentTexts = Pick<Message, 'content' | 'tool_calls'>;

/** Whether requests to `model` carry the same text and calls for two versions of a message. */
export function sameFor(model: string, a: Message, b: Message): boolean {
  if (a === b) return true;
  const [x, y] = [asSent(a, model), asSent(b, model)];
  return x.role === y.role && x.content === y.content && x.tool_calls === y.tool_calls;
}

/** `m` with `texts` as what requests to `model` carry for it, or whole for that model when there are none. */
export function sending<M extends Message>(m: M, model: string, texts?: SentTexts): M {
  const { sentTo, ...whole } = m as M & StoredMessage;
  if (!texts && !sentTo?.[model]) return m;
  const { [model]: _, ...others } = sentTo ?? {};
  const all = texts ? { ...others, [model]: texts } : others;
  return { ...whole, ...(Object.keys(all).length ? { sentTo: all } : {}) } as unknown as M;
}

/** `m` with `change` made to its text, and to what requests carry in its place where that is shorter. */
export function withText<M extends Message>(m: M, change: (content: string) => string): M {
  const { sentTo } = m as StoredMessage;
  if (!sentTo) return { ...m, content: change(m.content) };
  const changed = Object.entries(sentTo).map(([model, t]) => [model, { ...t, content: change(t.content) }]);
  return { ...m, content: change(m.content), sentTo: Object.fromEntries(changed) };
}

/** Whether `text` is in the message whichever model gets it. */
export const alwaysHolds = (m: StoredMessage, text: string): boolean =>
  [m, ...Object.values(m.sentTo ?? {})].every((t) => t.content.includes(text));

/** What says whose words a message holds; a saved one can hold anything there. */
interface Words {
  ownWords?: unknown;
  typedLine?: unknown;
  label?: unknown;
}

/** A field of a saved message as text, unless it is blank or no text. */
const saysText = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);

/**
 * The slash command a message stands for, as it was typed: for the text of a custom command, a skill or an MCP prompt.
 * Not for one that was edited, which is the owner's text (`ownWords`) and stands for itself.
 */
export const commandLine = ({ ownWords, typedLine }: Words): string | undefined =>
  ownWords === undefined ? saysText(typedLine) : undefined;

/** What a transcript, a title and a checkpoint show in place of a message's text, if anything (StoredMessage). */
export const shownInstead = (m: Words): string | undefined => saysText(m.label) ?? commandLine(m);

/** What a transcript shows for a user-role message. */
export const shownText = (m: Message): string => shownInstead(m as StoredMessage) ?? m.content;

/** When a stored message was said, or undefined for one saved before messages carried a time. */
export function saidAt(m: Message): number | undefined {
  const at = (m as StoredMessage).at;
  return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 ? at : undefined;
}

/**
 * The map a stored tool result carries, or undefined. A saved conversation is read as strictly as a frame: a value
 * that is not exactly a map (an older save, an edited database) shows none.
 */
export function shownMap(m: Message): MapDisplay | undefined {
  return m.role === 'tool' ? readMapDisplay((m as StoredMessage).map) : undefined;
}

/** The sources a stored tool result carries, or undefined; read as strictly as a frame, like shownMap. */
export function shownSources(m: Message): Source[] | undefined {
  return m.role === 'tool' ? readSources((m as StoredMessage).sources) : undefined;
}

/** The pictures a stored tool result carries, or undefined; read as strictly as a frame, like shownMap. */
export function shownImages(m: Message): ShownImage[] | undefined {
  return m.role === 'tool' ? readShownImages((m as StoredMessage).shownImages) : undefined;
}

/** The forecast a stored weather result carries, or undefined; read as strictly as a frame, like shownMap. */
export function shownWeather(m: Message): WeatherDisplay | undefined {
  return m.role === 'tool' ? readWeatherDisplay((m as StoredMessage).weather) : undefined;
}

/** The finance card a stored tool result carries, or undefined; read as strictly as a frame, like shownMap. */
export function shownFinance(m: Message): FinanceDisplay | undefined {
  return m.role === 'tool' ? readFinanceDisplay((m as StoredMessage).finance) : undefined;
}

/** The display card a stored tool result carries, or undefined; read as strictly as a frame, like shownMap. */
export function shownCard(m: Message): CardDisplay | undefined {
  return m.role === 'tool' ? readCardDisplay((m as StoredMessage).card) : undefined;
}

/**
 * The row a stored tool result names for what its call did for the owner, by its id and its key, or undefined. Read as
 * strictly as the protocol reads an id (a whole number above 0), and one without its key names no row: nothing could
 * tell it from another row that has its id since.
 */
export function shownEffect(m: Message): { effect: number; effectKey: string } | undefined {
  if (m.role !== 'tool') return undefined;
  const { effect, effectKey } = m as StoredMessage;
  const isId = typeof effect === 'number' && Number.isSafeInteger(effect) && effect > 0;
  return isId && typeof effectKey === 'string' && effectKey !== '' ? { effect, effectKey } : undefined;
}

/** What a model reads in place of `count` images quail no longer has. */
const imagesLost = (count: number) =>
  count === 1
    ? '[an image sent with this message is gone: quail could not read it back]'
    : `[${count} images sent with this message are gone: quail could not read them back]`;

/**
 * One message in canonical form, as requests to `model` carry it (asSent): fixed key order (role, content, thinking, images,
 * tool_calls, tool_name), empty optional fields left out, tool-call arguments as ordered objects. An image that can't go
 * (lost, or left out) leaves a line in the text, the same one every time, so the bytes stay the same between requests.
 */
export function canonicalMessage(m: Message, reasoning: ReasoningReplay = 'preserve', model?: string): Message {
  const { content, tool_calls } = asSent(m, model);
  const out: Message = { role: m.role, content: content ?? '' };
  const thinking = m.role === 'assistant' && reasoning === 'preserve' && replayedThinking(m, model);
  if (thinking) out.thinking = thinking;
  const leftOut = leftOutNote(m, model);
  if (leftOut) out.content += `\n${leftOut}`;
  else if (m.images?.length) out.images = m.images;
  const { imagesGone } = m as StoredMessage;
  if (imagesGone) out.content += `\n${imagesLost(imagesGone)}`;
  if (tool_calls?.length) out.tool_calls = tool_calls.map(canonicalToolCall);
  if (m.role === 'tool' && m.tool_name) out.tool_name = m.tool_name;
  return out;
}

/** Deterministic JSON with sorted keys, for hashing state that quail itself authors. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** Deep copy and freeze tool schemas so nothing can change them after the session's first request. */
export function freezeTools(tools: Tool[]): Tool[] {
  const deepFreeze = <T>(o: T): T => {
    if (o && typeof o === 'object') {
      Object.freeze(o);
      for (const v of Object.values(o)) deepFreeze(v);
    }
    return o;
  };
  return deepFreeze(structuredClone(tools));
}
