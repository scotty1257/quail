import type { Message } from 'ollama';
import { stripContext } from '../interaction/strip';
import { fitText, renderTurns } from './compaction';
import { isOwnerMessage } from './kind';

/**
 * Consulting the heavy model: when a turn is stuck, quail asks the heavy model for advice in a request of its own and
 * the small model carries on with that advice, instead of handing it the whole turn. The request stands apart from
 * the conversation (its own system line, no tools), so the conversation's frozen prefix and cache are untouched, and
 * it is fitted to a budget, so a local heavy model with a small window reads a short prompt.
 */

/** The consult's system line: the heavy model is advising, not taking over. */
export const CONSULT_SYSTEM = 'You are advising a smaller model that is stuck on this task.';

/** What the consult asks for: short, concrete advice a small model can act on. */
const ASK = [
  'Say in one line what is going wrong.',
  'Then give at most 5 concrete next steps, each naming a file, a command or a line to read.',
];

/**
 * The most tokens a consult request carries, whatever the heavy model's window. A local heavy model reads all of it
 * before it answers (prefill dominates on this Mac), and the advice needs the task and the latest steps, not the
 * whole history.
 */
export const CONSULT_TOKENS = 8000;

/** Tokens left for the framing (tags, the reason and the ask) when the task and steps are fitted. */
const FRAMING_TOKENS = 200;

/**
 * The consult request for a turn that `reason` says is stuck (the strike's reason, e.g. "kept getting the same
 * output"): the system line, then the task (the owner's latest message, without its <context> block), the steps since
 * it, rendered as compaction renders turns, and the ask. The task gets at most a quarter of `budget`, the steps the
 * rest (both cut in the middle when they must be, as fitText cuts).
 */
export function consultMessages(
  history: readonly Message[],
  reason: string,
  budget: number,
  tokens: (t: string) => number,
): Message[] {
  const at = history.findLastIndex((m) => isOwnerMessage(m));
  const task = at < 0 ? '' : fitText(stripContext(history[at].content).trim(), Math.floor(budget / 4), tokens);
  const room = Math.max(0, budget - tokens(CONSULT_SYSTEM) - tokens(task) - FRAMING_TOKENS);
  const steps = renderTurns(history.slice(at + 1), room, tokens);
  const content = [
    '<task>',
    task,
    '</task>',
    '',
    '<last_steps>',
    steps,
    '</last_steps>',
    '',
    `The smaller model ${reason}.`,
    '',
    ...ASK,
  ].join('\n');
  return [
    { role: 'system', content: CONSULT_SYSTEM },
    { role: 'user', content },
  ];
}

/** The message the small model reads the advice in, as a harness message (kind 'harness'). */
export const adviceMessage = (heavy: string, advice: string) => `[advice from ${heavy}]\n${advice.trim()}`;
