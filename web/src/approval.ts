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
 * How the terminal words each answer, for one whose label the page can't rebuild: the detail the frame doesn't carry
 * is left out. Today that is a sandbox rerun's "always" from an engine older than protocol 1.8, whose frame doesn't
 * name the prefix the terminal remembers there (`npm install -g`, the frame's `rerunPrefix`).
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
    // A rerun outside the sandbox is worded from the prefix its 'always' remembers, as the terminal words it.
    ...(block.rerunPrefix ? { sandboxBlocked: { prefix: block.rerunPrefix } } : {}),
  });
  const labels = new Map<string, string>(choices.map((c) => [c.answer, c.label]));
  labels.set('no', TERMINAL_WORDING.no);
  labels.set('edit', TERMINAL_WORDING.edit);
  labels.set('feedback', webName(labels.get('feedback') ?? TERMINAL_WORDING.feedback));
  const offered = [...new Set(block.choices)].filter(isButtonAnswer);
  const order = [...offered.filter((a) => a !== 'no'), ...offered.filter((a) => a === 'no')];
  return order.map((answer) => ({ answer, label: labels.get(answer) ?? TERMINAL_WORDING[answer] }));
}

/**
 * What sits over the page and closes on Escape: a dialog (the model picker, the image viewer), a menu (Share,
 * Settings) or anything marked `data-keeps-escape` (the map's drawing, where Escape hands the keyboard back). The
 * card's own split buttons are not here, so Escape on one still declines; their open menus are, so Escape closes one.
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
 * The name of the key that allows once, as the keyboard prints it: ⌘↩ on an Apple keyboard, Ctrl+Enter elsewhere. The
 * card shows it inside its Allow button. approvalKey takes either on any keyboard, so the hint never names a key that
 * doesn't work. `platform` is navigator.platform ("MacIntel" on a Mac, in a browser and in the desktop app alike).
 */
export function allowKeyName(platform: string): string {
  return /^(Mac|iPhone|iPad|iPod)/.test(platform) ? '⌘↩' : 'Ctrl+Enter';
}

/** The tools whose question names what they act on, after a verb: `Edit src/a.ts?`. */
const QUESTION_VERB: Record<string, string> = {
  edit_file: 'Edit',
  write_file: 'Write',
  fetch_url: 'Fetch',
  web_search: 'Search the web for',
  screen: 'Use',
};

/**
 * The card's heading: what the agent wants to do, asked as a question. A command is asked about in the folder it runs
 * in, named by its last part (`Run this in quail?`); the command itself is in the code block under it. A tool the card
 * has no words for is asked about by name, with its label in the code block (approvalCode).
 */
export function approvalQuestion(block: Pick<Approval, 'tool' | 'label'>, folder: string | undefined): string {
  if (block.tool === 'run_command') return folder ? `Run this in ${folder}?` : 'Run this command?';
  if (block.tool === 'exit_plan') return 'Ready to implement this plan?';
  const verb = QUESTION_VERB[block.tool];
  return verb ? `${verb} ${block.label}?` : `Allow ${block.tool}?`;
}

/**
 * What the card's code block shows: a command as it would run, or else the preview (a diff, a plan). A tool the
 * question doesn't name the target of shows its label there when it has no preview. Undefined when there is nothing
 * to show beyond the question.
 */
export function approvalCode(block: Pick<Approval, 'tool' | 'label' | 'preview'>): string | undefined {
  if (block.tool === 'run_command') return block.label;
  if (block.preview) return block.preview;
  const named = block.tool === 'exit_plan' || block.tool in QUESTION_VERB;
  return named ? undefined : block.label;
}

/**
 * Why quail asks even in auto mode, as one sentence in the terminal's words. Reasons have no common grammar (a verb
 * phrase, an "it …" clause, a noun phrase), so the reason follows a colon as given, never rewritten; a full stop is
 * added only when it doesn't already end a sentence.
 */
export function reasonSentence(reason: string): string {
  const said = reason.trim();
  return `Needs your OK even in auto mode: ${said}${/[.!?]$/.test(said) ? '' : '.'}`;
}

/** A row in a split button's menu: an answer in words, or the line that sets Edit apart from the grants. */
export type ApprovalMenuItem = { answer: ButtonAnswer; label: string } | 'divider';

/** One of the card's two split buttons: the answer it gives, and the other answers of its kind under its chevron. */
export interface SplitAction {
  answer: 'yes' | 'no';
  label: string;
  /** The chevron's name, which a screen reader says. */
  moreLabel: string;
  /** What the chevron's menu holds, in the frame's order; empty when there is no chevron. */
  more: ApprovalMenuItem[];
}

/** The word on the button that allows once, by tool: a command runs, a plan is approved, anything else is allowed. */
const ALLOW_WORD: Record<string, string> = { run_command: 'Run', exit_plan: 'Approve' };
/** The word on the button that declines. */
const DECLINE_WORD: Record<string, string> = { run_command: "Don't run", exit_plan: 'Keep planning' };

/**
 * The card's two split buttons, built on approvalButtons so they offer exactly the answers the frame holds: the
 * primary allows once, with the grants (this session, this project) and Edit under its chevron; the secondary
 * declines, with the note under its chevron. A grant reads as the terminal words it, led by the button's own word
 * (`Run, and always allow npm test in this project`). Undefined for a button whose own answer the frame doesn't offer.
 */
export function approvalActions(block: Approval): { allow?: SplitAction; decline?: SplitAction } {
  const buttons = approvalButtons(block);
  const offers = (answer: ButtonAnswer) => buttons.some((b) => b.answer === answer);
  const allowWord = ALLOW_WORD[block.tool] ?? 'Allow';
  const declineWord = DECLINE_WORD[block.tool] ?? 'Decline';
  const grants: ApprovalMenuItem[] = buttons
    .filter((b) => b.answer === 'always' || b.answer === 'project')
    .map((b) => ({ answer: b.answer, label: b.label.replace(/^Yes, and /, `${allowWord}, and `) }));
  const edit: ApprovalMenuItem[] = offers('edit') ? [{ answer: 'edit', label: 'Edit the command first' }] : [];
  const note =
    block.tool === 'exit_plan'
      ? 'Keep planning, and tell Quail what to change'
      : `${declineWord}, and tell Quail what to do instead`;
  return {
    allow: offers('yes')
      ? {
          answer: 'yes',
          label: allowWord,
          moreLabel: `More ways to ${allowWord.toLowerCase()}`,
          more: [...grants, ...(grants.length && edit.length ? ['divider' as const] : []), ...edit],
        }
      : undefined,
    decline: offers('no')
      ? {
          answer: 'no',
          label: declineWord,
          moreLabel: 'More ways to decline',
          more: offers('feedback') ? [{ answer: 'feedback', label: note }] : [],
        }
      : undefined,
  };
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
