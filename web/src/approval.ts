import { approvalChoices } from '../../src/interaction/approvals';
import type { Block } from '../../src/interaction/blocks';

type Approval = Extract<Block, { kind: 'approval' }>;

/** An answer a button sends; 'edit' and 'feedback' open a text box first. */
export type ButtonAnswer = 'yes' | 'always' | 'project' | 'edit' | 'feedback' | 'no';

export interface ApprovalButton {
  answer: ButtonAnswer;
  label: string;
}

/** Whether a frame's answer is one the page can show: an answer it does not know is never offered. */
const isButtonAnswer = (answer: string): answer is ButtonAnswer =>
  ['yes', 'always', 'project', 'edit', 'feedback', 'no'].includes(answer);

/**
 * A label in the web app's spelling of the name: the terminal writes "quail", the web app "Quail". Only the decline
 * label passes through here, since a grant's label can quote a command or rule, which must show exactly as it is.
 */
const webName = (label: string): string => label.replace(/\bquail\b/g, 'Quail');

/**
 * The answers for an approval: exactly the ones its frame offered, labelled as the terminal labels them
 * (src/interaction/approvals.ts) so the two never word a grant differently, and in the terminal's order, No last.
 * An answer the frame offers that the page can't reconstruct (a sandbox rerun's grant: the page has no sandbox
 * details) keeps its place before No.
 */
export function approvalButtons(block: Approval): ApprovalButton[] {
  const choices = approvalChoices({
    tool: { name: block.tool },
    args: block.command ? { command: block.command } : {},
    reason: block.reason,
    rule: block.rule,
  });
  const labels = new Map<string, string>(choices.map((c) => [c.answer, c.label]));
  labels.set('no', 'No');
  labels.set('edit', 'Edit the command first');
  labels.set('feedback', webName(labels.get('feedback') ?? 'No, tell Quail what to do instead'));
  const order = new Set<string>([...choices.map((c) => c.answer), ...block.choices.filter((a) => a !== 'no'), 'no']);
  return [...order]
    .filter((a) => block.choices.includes(a))
    .filter(isButtonAnswer)
    .map((answer) => ({ answer, label: labels.get(answer) ?? answer }));
}

/**
 * What a key pressed inside the answer list does: the arrows move the bar (the new index, held at the ends), and
 * Enter or Space answer with the answer under it. Undefined for any other key. Only the list's own keydown asks
 * this, so the arrows typed in the composer keep moving through its text and history.
 */
export function listKey(key: string, index: number, count: number): number | 'answer' | undefined {
  if (key === 'ArrowDown') return Math.max(0, Math.min(index + 1, count - 1));
  if (key === 'ArrowUp') return Math.max(0, index - 1);
  if (key === 'Enter' || key === ' ') return 'answer';
  return undefined;
}

/**
 * Whether Escape pressed on `target` is someone else's: a text field the owner is typing in, or anything inside an
 * element marked `data-keeps-escape` (the map's drawing, where Escape hands the keyboard back). The card's listener
 * runs first, in the capture phase, so without this it would decline the approval before the map ever saw the key.
 */
function escapeIsTaken(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const el = target as { tagName?: string; value?: unknown; closest?: (selector: string) => unknown };
  if ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) return true;
  return typeof el.closest === 'function' && el.closest('[data-keeps-escape]') != null;
}

/**
 * What a key does on a waiting approval. Enter alone does nothing, so a message typed in a hurry never allows a
 * command; Cmd/Ctrl+Enter allows once and Escape declines, unless it was pressed where Escape means something else
 * (escapeIsTaken). With the Edit or the note form `open` no key answers: the owner has chosen to change the command
 * or to decline with words, so Cmd/Ctrl+Enter must not run the original, and Escape is left to the form. Undefined
 * when the key does nothing.
 */
export function approvalKey(
  e: { key: string; ctrlKey: boolean; metaKey: boolean; target?: unknown },
  block: Approval,
  open?: 'edit' | 'feedback',
): 'yes' | 'no' | undefined {
  if (block.answer !== undefined || open !== undefined) return undefined;
  if (e.key === 'Escape' && block.choices.includes('no')) return escapeIsTaken(e.target) ? undefined : 'no';
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && block.choices.includes('yes')) return 'yes';
  return undefined;
}

/** How an answered approval reads once its buttons are gone. */
export function answeredText(answer: string): string {
  const text: Record<string, string> = {
    yes: 'Allowed',
    always: 'Allowed for this session',
    project: 'Allowed in this project',
    no: 'Declined',
    feedback: 'Declined with a note',
    edit: 'Allowed after an edit',
    expired: 'Timed out without an answer',
  };
  return text[answer] ?? 'Answered';
}

/**
 * The error to show when decision.answer fails, or undefined when it failed only because the approval was answered
 * meanwhile (another tab, the Mac, a timeout): that frame has already turned the buttons into the answer.
 */
export function answerError(blocks: Block[], decisionId: string, message: string): string | undefined {
  const block = blocks.findLast((b) => b.kind === 'approval' && b.decisionId === decisionId);
  return block?.kind === 'approval' && block.answer !== undefined ? undefined : message;
}
