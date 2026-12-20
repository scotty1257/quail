import { approvalChoices } from '../../src/interaction/approvals';
import type { Block } from '../../src/interaction/blocks';
import { pickedOption } from '../../src/interaction/question';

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
 * One of a question's buttons: an option, which picks it by its number (1 first, as the engine counts them),
 * 'feedback' for "Something else", which opens the text box for the owner's own answer, or 'no' for "Skip".
 */
export interface QuestionButton {
  label: string;
  answer: { pick: number } | 'feedback' | 'no';
}

/**
 * The buttons of a question from ask_user: one per option in the model's order (its recommendation first), then
 * "Something else", then "Skip". As for an approval, an answer the frame does not offer is never shown: the engine
 * would refuse it. Empty for an approval that is not a question.
 */
export function questionButtons(block: Approval): QuestionButton[] {
  if (!block.question) return [];
  const offers = (answer: string) => block.choices.includes(answer);
  const options = offers('pick') ? block.question.options : [];
  return [
    ...options.map((label, i): QuestionButton => ({ label, answer: { pick: i + 1 } })),
    ...(offers('feedback') ? [{ label: 'Something else', answer: 'feedback' } as const] : []),
    ...(offers('no') ? [{ label: 'Skip', answer: 'no' } as const] : []),
  ];
}

/**
 * What sits over the page and closes on Escape: a dialog (the model picker, the image viewer), a menu (Share,
 * Settings) or anything marked `data-keeps-escape` (the map's drawing, where Escape hands the keyboard back). The
 * card's own buttons are not here, so Escape on one still declines; its open More menu is, so Escape closes it.
 */
const ESCAPE_OWNERS = 'dialog, [role="dialog"], [role="menu"], [aria-modal="true"], [data-keeps-escape]';

/**
 * An Astryx tooltip on screen: a popover with the tooltip role. The copy it fades out as it closes is inert, and
 * takes no key.
 */
const OPEN_TOOLTIP = '[role="tooltip"]:popover-open:not([inert])';

/**
 * Whether a tooltip is open on the page of `el`. A tooltip is not around what has the focus (it opens on a hover too),
 * so the page is asked. A browser that can't match `:popover-open` has no Popover API, so it shows no tooltip as one.
 */
function tooltipOpen(el: { ownerDocument?: { querySelector?: (selector: string) => unknown } | null }): boolean {
  const query = el.ownerDocument?.querySelector;
  if (typeof query !== 'function') return false;
  try {
    return query.call(el.ownerDocument, OPEN_TOOLTIP) != null;
  } catch {
    return false;
  }
}

/**
 * Whether Escape pressed on `target` is someone else's: a text field the owner is typing in, anything inside an
 * open dialog, menu or marked element (ESCAPE_OWNERS), or an open tooltip, which Escape closes (Astryx's layers take
 * it top first). The card's listener runs first, in the capture phase, so without this it would decline the approval
 * before the dialog or the tooltip ever saw the key: on a hovered Always allow, the first Escape would say No.
 */
function escapeIsTaken(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const el = target as {
    tagName?: string;
    value?: unknown;
    closest?: (selector: string) => unknown;
    ownerDocument?: { querySelector?: (selector: string) => unknown } | null;
  };
  if ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) return true;
  if (typeof el.closest === 'function' && el.closest(ESCAPE_OWNERS) != null) return true;
  return tooltipOpen(el);
}

/**
 * What a key does on a waiting approval. Enter alone does nothing, so a message typed in a hurry never allows a
 * command; Cmd/Ctrl+Enter allows once and Escape declines, unless it was pressed where Escape means something else
 * (escapeIsTaken). With the Edit or the note form `open` no key answers: the owner has chosen to change the command
 * or to decline with words, so Cmd/Ctrl+Enter must not run the original, and Escape is left to the form. Undefined
 * when the key does nothing.
 *
 * No key answers a question: a key meant for an approval, or for something else on the page, must not pick an option
 * or skip it, so only a press on one of the card's own buttons does. A question is told by what it carries, never by
 * its choices.
 */
export function approvalKey(
  e: { key: string; ctrlKey: boolean; metaKey: boolean; target?: unknown },
  block: Approval,
  open?: 'edit' | 'feedback',
): 'yes' | 'no' | undefined {
  if (block.answer !== undefined || open !== undefined || block.question) return undefined;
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
 * card shows it inside its Allow once button. approvalKey takes either on any keyboard, so the hint never names a key
 * that doesn't work. `platform` is navigator.platform ("MacIntel" on a Mac, in a browser and in the desktop app alike).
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

/**
 * One of the card's buttons: the answer it gives and its short name. The name is only a name ("Always allow" for a
 * grant the terminal words as this session's), so the grant itself is worded as the terminal words it, in `wording`:
 * the button's tooltip and its accessible description.
 */
export interface ApprovalAction {
  answer: ButtonAnswer;
  label: string;
  /** How the terminal words the answer; left out where it says only "Yes" or "No", which the name already says. */
  wording?: string;
}

/** The card's answers: a row of buttons, and the rarer answers in its More menu, in the terminal's words. */
export interface ApprovalActions {
  /** Allow once, Always allow, Edit first and No, in that order, each only when the frame offers its answer. */
  buttons: ApprovalAction[];
  /** The project rule, then the note; empty when the frame offers neither, and the card then draws no More. */
  more: { answer: ButtonAnswer; label: string }[];
}

/** The answers the row holds, in its order, with their short names; the author chose these four. */
const ROW: readonly (readonly [ButtonAnswer, string])[] = [
  ['yes', 'Allow once'],
  ['always', 'Always allow'],
  ['edit', 'Edit first'],
  ['no', 'No'],
];

/**
 * A plan's names for its two yeses: it is not a call to allow once or always. Its "always" approves the plan and
 * switches to auto mode, which "Always allow" would hide; "Yes" approves it and goes on asking.
 */
const PLAN_NAMES: Partial<Record<ButtonAnswer, string>> = { yes: 'Approve', always: 'Auto-approve edits' };

/** The answers the More menu holds, in its order. */
const MORE: readonly ButtonAnswer[] = ['project', 'feedback'];

/**
 * The card's answers, built on approvalButtons so they are exactly the ones the frame offers, labelled as the terminal
 * labels them: a row of short-named buttons in a fixed order (Allow once, Always allow, Edit first, No), each carrying
 * the terminal's wording, and a More menu with the project rule and the note in full.
 */
export function approvalActions(block: Approval): ApprovalActions {
  const offered = new Map(approvalButtons(block).map((b) => [b.answer, b.label]));
  const names = block.tool === 'exit_plan' ? PLAN_NAMES : {};
  const buttons = ROW.flatMap(([answer, name]): ApprovalAction[] => {
    const wording = offered.get(answer);
    if (wording === undefined) return [];
    const label = names[answer] ?? name;
    return [wording === 'Yes' || wording === 'No' ? { answer, label } : { answer, label, wording }];
  });
  const more = MORE.flatMap((answer) => {
    const label = offered.get(answer);
    return label === undefined ? [] : [{ answer, label }];
  });
  return { buttons, more };
}

/**
 * The approvals docked on the composer, in the transcript's order: oldest first, so the newest sits nearest the
 * composer, where the owner types and its key hints show. Every one still waiting is there, and so is one answered
 * from the dock whose card has not yet drawn its answered line (`kept`, by decision): its buttons fold away where
 * they were pressed. The transcript draws every other approval, answered, where its call was.
 */
export function dockedApprovals(blocks: readonly Block[], kept: ReadonlySet<string>): Approval[] {
  return blocks.filter(
    (b): b is Approval => b.kind === 'approval' && (b.answer === undefined || kept.has(b.decisionId)),
  );
}

/** `kept` with `decisionId` in it or out of it; the same set when nothing changes, so React draws nothing again. */
export function keptWith(kept: ReadonlySet<string>, decisionId: string, keep: boolean): ReadonlySet<string> {
  if (kept.has(decisionId) === keep) return kept;
  const next = new Set(kept);
  if (keep) next.add(decisionId);
  else next.delete(decisionId);
  return next;
}

/** What an answered approval's line is read from: how it was answered and, for a question, which option won. */
type Answered = Pick<Approval, 'answer' | 'question' | 'picked'>;

/** How each answer to an approval reads. */
const APPROVAL_TEXT: Record<string, string> = {
  yes: 'Allowed',
  always: 'Allowed for this session',
  project: 'Allowed in this project',
  no: 'Declined',
  feedback: 'Declined with a note',
  edit: 'Allowed after an edit',
  expired: 'Timed out without an answer',
};

/**
 * How each answer to a question reads, a pick apart (it names its option). The same answer means something else
 * here: 'feedback' is the owner's own answer, whose words the block does not carry, and 'no' a skip (or Stop while it
 * waited), after which the model chooses for itself.
 */
const QUESTION_TEXT: Record<string, string> = {
  feedback: 'Answered in your own words',
  no: 'Skipped',
  expired: APPROVAL_TEXT.expired,
};

/** The option a question's pick chose, or undefined for any other answer and for a pick that names no option. */
function chosenOption(block: Answered): string | undefined {
  return block.question && block.answer === 'pick' ? pickedOption(block.question, block.picked) : undefined;
}

/**
 * How an answered approval or question reads once its buttons are gone. "Answered" for an answer the page does not
 * know, and for a pick that names no option: the line never claims a choice the block does not show.
 */
export function answeredText(block: Answered): string {
  const option = chosenOption(block);
  if (option !== undefined) return `Chose: ${option}`;
  const text = block.question ? QUESTION_TEXT : APPROVAL_TEXT;
  return text[block.answer ?? ''] ?? 'Answered';
}

/**
 * The mark before an answered approval's outcome: ✓ when the call went ahead (as asked or edited), ✗ when it didn't
 * (declined, with or without a note, or timed out). For a question, ✓ when the owner answered it (an option or their
 * own words) and ✗ when it timed out; a skip has none, since nothing was refused. None for an answer the page doesn't
 * know.
 */
export function answeredMark(block: Answered): '✓' | '✗' | undefined {
  const answer = block.answer ?? '';
  if (block.question) {
    if (chosenOption(block) !== undefined || answer === 'feedback') return '✓';
    return answer === 'expired' ? '✗' : undefined;
  }
  if (['yes', 'always', 'project', 'edit'].includes(answer)) return '✓';
  if (['no', 'feedback', 'expired'].includes(answer)) return '✗';
  return undefined;
}

/**
 * Whether the newest waiting decision, the card nearest the composer, is a question from ask_user: the page then
 * names a question where it would name an approval (waitingReason).
 */
export function questionWaits(blocks: readonly Block[]): boolean {
  const waiting = blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined);
  return waiting?.kind === 'approval' && waiting.question !== undefined;
}

/**
 * Why the auto and plan switches are off while a decision waits, naming what waits: switching either then would
 * answer an approval by the back door, and must never answer a question.
 */
export function waitingReason(question: boolean): string {
  return question ? 'Answer the waiting question first' : 'Answer the waiting approval first';
}

/**
 * The error to show when decision.answer fails, or undefined when it failed only because the approval was answered
 * meanwhile (another tab, the Mac, a timeout): that frame has already turned the buttons into the answer.
 */
export function answerError(blocks: Block[], decisionId: string, message: string): string | undefined {
  const block = blocks.findLast((b) => b.kind === 'approval' && b.decisionId === decisionId);
  return block?.kind === 'approval' && block.answer !== undefined ? undefined : message;
}
