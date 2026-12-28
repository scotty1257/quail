import { DATA_KINDS, type DataKind, kindsIn, type Label } from '../autonomy/label';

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
