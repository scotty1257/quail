import { type ApprovalChoice, approvalChoices } from '../../src/interaction/approvals';
import type { Block } from '../../src/interaction/blocks';

type Approval = Extract<Block, { kind: 'approval' }>;

/** An answer a button sends; 'edit' and 'feedback' open a text box first. */
export type ButtonAnswer = 'yes' | 'always' | 'project' | 'edit' | 'feedback' | 'no';

export interface ApprovalButton {
  answer: ButtonAnswer;
  label: string;
  /** The label cut around the command it names, which the card sets in italic (ApprovalChoice.parts). */
  parts?: ApprovalChoice['parts'];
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
 * How the terminal words each answer, for one whose label the page can't rebuild: the detail the frame doesn't carry
 * is left out. Today that is a sandbox rerun's "always", which approvalChoices can't rebuild without the sandbox's
 * details: the terminal names the prefix it remembers there (`npm install -g`), and the frame doesn't send it.
 */
const TERMINAL_WORDING: Record<ButtonAnswer, string> = {
  yes: 'Yes',
  always: "Yes, and don't ask again for commands starting the same way this session",
  project: 'Yes, and always allow this in this project',
  edit: 'Edit the command first',
  feedback: 'No, tell Quail what to do instead',
  no: 'No',
};

/**
 * The answers for an approval: exactly the ones its frame offered, in the frame's order, which is the terminal's
 * (acceptedAnswers), with No last. Each is labelled as the terminal labels it (src/interaction/approvals.ts) so the two
 * never word a grant differently; one the page can't rebuild gets the terminal's wording without the missing detail
 * (TERMINAL_WORDING), never its bare name.
 */
export function approvalButtons(block: Approval): ApprovalButton[] {
  const choices = approvalChoices({
    tool: { name: block.tool },
    args: block.command ? { command: block.command } : {},
    reason: block.reason,
    rule: block.rule,
  });
  const labels = new Map<string, string>(choices.map((c) => [c.answer, c.label]));
  const cuts = new Map<string, ApprovalChoice['parts']>(choices.map((c) => [c.answer, c.parts]));
  labels.set('no', TERMINAL_WORDING.no);
  labels.set('edit', TERMINAL_WORDING.edit);
  labels.set('feedback', webName(labels.get('feedback') ?? TERMINAL_WORDING.feedback));
  const offered = [...new Set(block.choices)].filter(isButtonAnswer);
  const order = [...offered.filter((a) => a !== 'no'), ...offered.filter((a) => a === 'no')];
  return order.map((answer) => {
    const parts = cuts.get(answer);
    return { answer, label: labels.get(answer) ?? TERMINAL_WORDING[answer], ...(parts ? { parts } : {}) };
  });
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
 * What sits over the page and closes on Escape: a dialog (the model picker, the image viewer), a menu (Share,
 * Settings) or anything marked `data-keeps-escape` (the map's drawing, where Escape hands the keyboard back). The
 * card's own answer list is a listbox and is not here, so Escape on it still declines.
 */
const ESCAPE_OWNERS = 'dialog, [role="dialog"], [role="menu"], [aria-modal="true"], [data-keeps-escape]';

/**
 * Whether Escape pressed on `target` is someone else's: a text field the owner is typing in, or anything inside an
 * open dialog, menu or marked element (ESCAPE_OWNERS). The card's listener runs first, in the capture phase, so
 * without this it would decline the approval before the dialog ever saw the key.
 */
function escapeIsTaken(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const el = target as { tagName?: string; value?: unknown; closest?: (selector: string) => unknown };
  if ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) return true;
  return typeof el.closest === 'function' && el.closest(ESCAPE_OWNERS) != null;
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
  if (isAllowKey(e) && block.choices.includes('yes')) return 'yes';
  return undefined;
}

/** One entry for each card whose Edit or note form holds Allow Once back. */
const holds = new Set<symbol>();
const holdListeners = new Set<() => void>();

/**
 * Holds Allow Once back while a card's Edit or note form is open: the command as asked is then not what the owner
 * means to run. It covers every card in the page, and the app's menu too (WindowState.allowHeld), which answers the
 * oldest waiting approval without seeing the cards. Returns the release.
 */
export function holdAllow(): () => void {
  const hold = Symbol();
  const tell = () => {
    for (const listener of holdListeners) listener();
  };
  holds.add(hold);
  tell();
  return () => {
    holds.delete(hold);
    tell();
  };
}

/** Whether a form is holding Allow Once back. */
export const allowHeld = (): boolean => holds.size > 0;

/** Listens for allowHeld changing; the returned function stops listening. */
export function subscribeAllowHeld(listener: () => void): () => void {
  holdListeners.add(listener);
  return () => {
    holdListeners.delete(listener);
  };
}

/** Whether a key is Cmd/Ctrl+Enter, which allows once, on the page and as the app menu's accelerator. */
export const isAllowKey = (e: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean =>
  e.key === 'Enter' && (e.ctrlKey || e.metaKey);

/**
 * The card's line about its keys, in the names the keyboard prints on them: ⌘↩ on an Apple keyboard, Ctrl+Enter
 * elsewhere. approvalKey takes either on any keyboard, so the hint never names a key that doesn't work.
 * `platform` is navigator.platform ("MacIntel" on a Mac, in a browser and in the desktop app alike).
 */
export function keysHint(platform: string): string {
  const allow = /^(Mac|iPhone|iPad|iPod)/.test(platform) ? '⌘↩' : 'Ctrl+Enter';
  return `${allow} allows once. Esc declines.`;
}

const RISK_TEXT: Record<string, string> = {
  read: 'Reads',
  write: 'Changes files',
  exec: 'Runs a command',
  network: 'Uses the network',
};

/** The tools that change files, which write in the conversation's folder unless they carry a reason. */
const FILE_TOOLS = new Set(['edit_file', 'write_file']);

/**
 * Whether a call happens in the conversation's folder: a command starts there, and a file tool's write without a
 * reason lands there (one outside the project always carries a reason). Other writes (a reminder), reads and the
 * network may reach anywhere.
 */
const happensInFolder = (block: Pick<Approval, 'tool' | 'reason'>): boolean =>
  block.tool === 'run_command' || (FILE_TOOLS.has(block.tool) && !block.reason);

/**
 * The card's line under the call: what kind of thing it does, and in which folder ("Runs a command in projects") when
 * it happens in the conversation's folder, named by its last part. With no folder known, the kind alone.
 */
export function riskLine(block: Pick<Approval, 'tool' | 'risk' | 'reason'>, folder: string | undefined): string {
  const what = RISK_TEXT[block.risk] ?? block.risk;
  return folder && happensInFolder(block) ? `${what} in ${folder}` : what;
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
 * The mark before an answered approval's outcome: ✓ when the call went ahead (as asked or edited), ✗ when it didn't
 * (declined, with or without a note, or timed out). None for an answer the page doesn't know.
 */
export function answeredMark(answer: string): '✓' | '✗' | undefined {
  if (['yes', 'always', 'project', 'edit'].includes(answer)) return '✓';
  if (['no', 'feedback', 'expired'].includes(answer)) return '✗';
  return undefined;
}

/**
 * The error to show when decision.answer fails, or undefined when it failed only because the approval was answered
 * meanwhile (another tab, the Mac, a timeout): that frame has already turned the buttons into the answer.
 */
export function answerError(blocks: Block[], decisionId: string, message: string): string | undefined {
  const block = blocks.findLast((b) => b.kind === 'approval' && b.decisionId === decisionId);
  return block?.kind === 'approval' && block.answer !== undefined ? undefined : message;
}
