import { yours } from '../autonomy/decide';
import { DATA_KINDS, type DataKind, kindsIn, type Label } from '../autonomy/label';
import { inOneLine } from '../util/text';
import { remoteModel } from './providers';

/** What a hosted model may be sent, checked again at the one door every request goes through. */
export interface Carried {
  holds: readonly DataKind[];
  /** A background session is held to every kind; a chat to the ones the new sources bring (GATED_IN_CHATS). */
  background: boolean;
  /** The `[share]` switches that are on, and always 'memory', which every chat sends today. Never 'other'. */
  shared: readonly DataKind[];
}

/** The kinds a chat with a hosted model is held to. A chat sends the owner's files and memories as it does today. */
export const GATED_IN_CHATS: readonly DataKind[] = [
  'calendar',
  'mail',
  'messages',
  'screenText',
  'screenImages',
  'audio',
];

/** What a text holds of those. */
export const gatedKinds = (l: Label): DataKind[] => kindsIn(l).filter((k) => GATED_IN_CHATS.includes(k));

/** The kinds a model may not get. `here`: it runs on this Mac (runsHere), which may have all. */
export function keptBack(here: boolean, c: Carried): DataKind[] {
  if (here) return [];
  const held = c.background ? DATA_KINDS : GATED_IN_CHATS;
  return c.holds.filter((k) => held.includes(k) && !c.shared.includes(k));
}

/** Whether a model may get this kind, for a tool that would bring it (ToolContext.mayRead). */
export const mayGet = (here: boolean, c: Omit<Carried, 'holds'>, kind: DataKind): boolean =>
  keptBack(here, { ...c, holds: [kind] }).length === 0;

/** How a kind is named again in the sentence that has just said it: "your mail in it, and you don't let mail go to X". */
const AGAIN: Record<DataKind, string> = {
  calendar: 'that',
  mail: 'mail',
  messages: 'messages',
  screenText: 'that',
  screenImages: 'those pictures',
  audio: 'that',
  files: 'files',
  memory: 'that',
  other: 'that',
};

/** "your calendar, your mail and your files", as a sentence names several kinds. */
function allOf(kinds: readonly DataKind[]): string {
  const names = kinds.map(yours);
  const last = names.pop();
  return names.length ? `${names.join(', ')} and ${last}` : `${last}`;
}

/** Whose decision it was, and about whom. A model goes by its own id, not by the name its provider has in config.toml. */
function notLetTo(kinds: readonly DataKind[], to: string): string {
  const it = kinds.length === 1 ? AGAIN[kinds[0]] : 'those';
  return `you don't let ${it} go to ${inOneLine(remoteModel(to)?.id ?? to)}`;
}

/** Why `to`, a model or a service, doesn't get a conversation, as words after "this conversation". */
export const whyKept = (kinds: readonly DataKind[], to: string): string =>
  `has ${allOf(kinds)} in it, and ${notLetTo(kinds, to)}`;

/** What the model reads in place of a tool's answer that it may not have, or of the part of one that `what` names. */
export const leftOutFor = (kinds: readonly DataKind[], model: string, what = 'this holds'): string =>
  `Left out: ${what} ${allOf(kinds)}, and ${notLetTo(kinds, model)}.`;

/**
 * Why a conversation asks before its model writes down `what`, a memory or a note. Those have no label, so every later
 * chat may read one, on a hosted model too, though this conversation may not go there. Undefined when it may: what a
 * background session writes down is read by chats as well, so their rule holds for it.
 */
export function whyAskToKeep(c: Carried, what: string): string | undefined {
  const kinds = keptBack(false, { ...c, background: false });
  if (!kinds.length) return undefined;
  return `this conversation has ${allOf(kinds)} in it, and ${what} can go to any model you chat with`;
}

/**
 * A request that was not made, because it holds something of the owner's that `model` may not get. Its message tells the
 * owner how to go on, so it can be shown as it is.
 */
export class KeptBack extends Error {
  constructor(
    readonly kinds: readonly DataKind[],
    model: string,
  ) {
    super(`This conversation ${whyKept(kinds, model)}. Pick a model on this Mac, or change it under Sharing.`);
    this.name = 'KeptBack';
  }
}
