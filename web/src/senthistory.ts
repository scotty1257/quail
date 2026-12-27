import type { Block } from '../../src/interaction/blocks';
import { routeInput } from '../../src/interaction/input';
import { INPUT_END, splitInput } from '../../src/interaction/pipedtext';

/*
 * What Up brings back in an empty message box: the messages the owner sent in this conversation, a press at a time, and
 * Down forward again. Pure: composing.ts keeps where the box is among them, and views/SentPlace.tsx says it.
 */

/**
 * What a conversation shows in place of the prompt quail writes for the briefing (host.ts startBriefing), always its
 * first message. Its block says nothing else about whose words it has.
 */
const BRIEFING = "Today's briefing";

/** The owner's words in a message the page shows: without text piped in after them, and as a message box has them. */
function typedIn(shown: string): string {
  const typed = shown.endsWith(INPUT_END) ? splitInput(shown).owned : shown;
  // A field turns every line break into \n: with another, what was filled in would never be what the box holds.
  return typed.replace(/\r\n?/g, '\n').trim();
}

/**
 * The messages the owner sent in the conversation `blocks` shows, newest first, in the words they typed, and none twice
 * in a row. Only what the box would send as a message again: a command is left out, by its line or by the words it
 * shows, as are a `!` run and a message that was only pictures. What quail sends in the owner's role is no message on
 * the page.
 */
export function sentMessages(blocks: readonly Block[]): string[] {
  const words = blocks
    .filter((b) => b.kind === 'user')
    .filter((b, i) => b.line === undefined && !(i === 0 && b.text === BRIEFING))
    .map((b) => typedIn(b.text))
    .filter((text) => routeInput(text).kind === 'message');
  return words.filter((text, i) => text !== words[i - 1]).reverse();
}

/** The box holds a sent message just as Up or Down filled it in. */
export interface Browsing {
  /** The messages as they were at the first Up, newest first: one that is sent meanwhile moves nothing. */
  messages: readonly string[];
  /** The place in them of the one in the box. */
  at: number;
}

/** Up goes to an older message, Down to a newer one. */
export type BrowseStep = 'older' | 'newer';

/**
 * What the box holds after a step `from` where it is, or from an empty box over the messages `sent`. Past the newest
 * is the empty box, where browsing ends. Undefined when there is nothing that way.
 */
export function browse(
  from: Browsing | undefined,
  step: BrowseStep,
  sent: readonly string[],
): { text: string; browsing?: Browsing } | undefined {
  const messages = from?.messages ?? sent;
  const at = (from?.at ?? -1) + (step === 'older' ? 1 : -1);
  if (at < -1 || at >= messages.length) return undefined;
  return at < 0 ? { text: '' } : { text: messages[at], browsing: { messages, at } };
}

/**
 * Where the box is, as the line under it shows it ("1 of 4", and each way there is a message), and as a screen reader
 * says it, which would read the arrows by their names as characters.
 */
export function browsingLine({ messages, at }: Browsing): { shown: string[]; said: string } {
  const place = `${at + 1} of ${messages.length}`;
  const older = at + 1 < messages.length;
  const newer = at > 0;
  const ways = [...(older ? ['Up for older'] : []), ...(newer ? ['Down for newer'] : [])].join(', ');
  return {
    shown: [place, ...(older ? ['↑ older'] : []), ...(newer ? ['↓ newer'] : [])],
    said: `Message ${place}.${ways && ` ${ways}.`}`,
  };
}
