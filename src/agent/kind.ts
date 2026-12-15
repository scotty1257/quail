import { LEADING_SUMMARY } from '../interaction/strip';

/**
 * Who a message in the user's role is from, stored on it (StoredMessage.kind) by whoever adds it to a conversation:
 *
 * - `owner`: what the owner typed and sent to the model. Only these are numbered (/edit, /delete, the page's buttons)
 *   and counted as turns.
 * - `harness`: text quail sends in the owner's role to steer the model (plan feedback, an automatic check, a Stop
 *   hook, the finish check, the continue and try-it nudges). Shown as a one-line note, never as the owner's words.
 * - `shell`: a `!` run's output, noted for the model. It belongs to the turn it follows and has no number.
 *
 * Stored rather than worked out from the text, so every count agrees and a new kind of harness message needs no tag.
 * Assistant and tool messages have no kind: an interrupted reply is told by its note (INTERRUPTED_NOTE).
 */
export type MessageKind = 'owner' | 'harness' | 'shell';

/** What kindOf reads of a message: a stored one, or a row read straight from a save. */
export interface Kinded {
  role: string;
  content: string;
  kind?: unknown;
}

const KINDS: ReadonlySet<unknown> = new Set<MessageKind>(['owner', 'harness', 'shell']);

/**
 * The kind of a message in the user's role, undefined for any other role. A message saved before kinds were stored
 * (or with a kind that is not one) is classified by its text (legacyKind); Conversation.load stamps that on as it
 * loads, so in a live conversation this is always the stored kind. Readers of raw saved rows call it too.
 */
export function kindOf(m: Kinded): MessageKind | undefined {
  if (m.role !== 'user') return undefined;
  return KINDS.has(m.kind) ? (m.kind as MessageKind) : legacyKind(typeof m.content === 'string' ? m.content : '');
}

/** Whether the owner typed this message (kindOf). */
export const isOwnerMessage = (m: Kinded): boolean => kindOf(m) === 'owner';

/** Whether quail sent this message in the owner's role (kindOf). */
export const isHarnessMessage = (m: Kinded): boolean => kindOf(m) === 'harness';

/**
 * The kind of a user message from a save that predates stored kinds, by the tags its text starts with. The only place
 * the tags are read: compaction puts its summary in front of the first kept message, so the summary is set aside
 * first. Only the tags quail used before kinds were stored belong here; a new kind of harness message sets its kind.
 */
function legacyKind(content: string): MessageKind {
  const text = content.replace(LEADING_SUMMARY, '');
  if (/^\[(plan feedback|plan approved[^\]]*|automatic check|Stop hook|finish check|continue|try it)\]/.test(text))
    return 'harness';
  return text.startsWith('<user_shell') ? 'shell' : 'owner';
}
