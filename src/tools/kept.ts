import { inOneLine } from '../util/text';
import type { ToolContext } from './registry';

/**
 * Why a call that keeps text outside the conversation asks first, in one with the owner's money records: every other
 * chat gets the open todos and memories, and can look up notes, reminders and events, also on a hosted model. For the
 * `alwaysAsk` of each tool that keeps text, with all that it would keep, since the yes is to that. Undefined in any
 * other conversation.
 */
export function keepReason({ holdsMoney }: ToolContext, ...texts: (string | undefined)[]): string | undefined {
  const text = texts.filter((t) => t?.trim()).join(', ');
  if (!holdsMoney || !text) return;
  return `save “${inOneLine(text)}” from a conversation with your money records: other chats can read it, also ones on hosted models`;
}
