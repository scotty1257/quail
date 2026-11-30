/**
 * Harness messages that send a code-mode turn back to work when it is about to end too early. Both are off by
 * default (checks.finishGate, checks.continueOnAnnounce); an eval arm turns them on to measure them.
 */

/**
 * The finish gate's message, sent once a turn after a code-mode turn that edited files tries to finish. In the v06
 * baseline (ornith-1.5:9b) 6 of 72 runs failed because the model ran the project's tests, which didn't cover the new
 * behaviour, saw them pass and finished with wrong code. Worded as short numbered steps a 4B model can follow.
 */
export const FINISH_CHECK_MESSAGE = [
  '[finish check] Before you finish, check your work against the task.',
  '1. List each requirement in the task. For each one, name where the code meets it (path:line).',
  "2. New behaviour that the existing tests don't cover: try it now with a short inline check (node -e or python3 -c) in the project folder. Don't leave new files behind unless the task asked for them.",
  '3. Check the cases the task names: missing items, empty input, other users, values not sent.',
  '4. Follow how the project already does things (its logger, its errors, its helpers).',
  'If something is missing or wrong, fix it and run the tests again. Then finish with a short summary.',
].join('\n');

/**
 * The continue nudge's message (checks.continueOnAnnounce). In the v06 baseline 3 of 72 runs ended on a reply such as
 * "Let me put the debug file in the working directory instead." with no tool call, each right after a refused command.
 */
export const CONTINUE_MESSAGE =
  "[continue] You said what you would do next but didn't do it. Do it now with a tool call, or finish with a short summary if the task is done.";

/** Phrases that start an action the model says it is about to take. */
const ANNOUNCE = /(^|[\s,;])(let me|let's|i'll|i will|i'm going to|i am going to|now i|next,? i)\b/;
/** Phrases that end a real summary or hand back to the user, even with "I'll" or "let me" in them. */
const HANDS_BACK =
  /\b(let me know|if you|if needed|you can|would you|should i|want me|feel free|happy to|i(?:'ll| will) (?:leave|stop|wait|keep|be))\b/;

/** A list item: the model's last bullet describes the work, it isn't the model's next move. */
const LIST_ITEM = /^([-*+]|\d+[.)])\s/;

/**
 * A heading closing the reply (`## Changes:`, `**Next steps:**`, `Summary:`): it ends in a colon but announces
 * nothing. Short Title Case counts as a heading; "Here is the change:" is a sentence and does not.
 */
function isHeading(line: string): boolean {
  if (line.startsWith('#') || /^(\*\*|__).+(\*\*|__)$/.test(line)) return true;
  const words = line.replace(/:$/, '').split(/\s+/);
  return words.length <= 4 && words.every((w) => /^[A-Z0-9]/.test(w));
}

/**
 * Whether a reply with no tool calls ends by announcing a step it didn't take ("Let me check the logger.", "Here is
 * the change:"). Only the last sentence counts, and anything that hands back to the user wins, because a false nudge
 * costs a whole extra step: precision matters more than recall here.
 */
export function announcesNextStep(text: string): boolean {
  const trimmed = text.replace(/[’‘]/g, "'").trim();
  if (trimmed.endsWith('```')) return false;
  const rawLine = trimmed.split('\n').at(-1)?.trim() ?? '';
  if (LIST_ITEM.test(rawLine) || isHeading(rawLine)) return false;
  const lastLine = rawLine.replace(/[*_`\s]+$/, '');
  if (!lastLine || lastLine.endsWith('?')) return false;
  if (lastLine.endsWith(':')) return true;
  const sentence = (lastLine.split(/(?<=[.!?])\s+/).at(-1) ?? '').toLowerCase();
  return ANNOUNCE.test(sentence) && !HANDS_BACK.test(sentence);
}
