import { isImeKeyEvent } from '@astryxdesign/core/utils';
import { APPROVAL_GRACE_MS, approvalChoices } from '../../src/interaction/approvals';
import type { Block } from '../../src/interaction/blocks';
import { DIFF_TOOLS } from '../../src/interaction/changepreview';
import { KeyPresses, LET_GO_MS } from '../../src/interaction/heldkey';
import { type Picks, pickedOption, pickedOptions } from '../../src/interaction/question';
import { inOneLine } from '../../src/util/text';
import { toolRowVerb } from './activity';

type Approval = Extract<Block, { kind: 'approval' }>;
/** What an act for the owner would do, as an approval carries it (EffectShown). */
type EffectShown = NonNullable<Approval['shown']>;
type FileShown = NonNullable<EffectShown['files']>[number];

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
 * A label in the web app's spelling of the name: the terminal writes "quail", the web app "Quail". Of an approval's
 * labels only the decline one passes through here: a grant's can quote a command or rule, which must show as it is.
 */
export const webName = (label: string): string => label.replace(/\bquail\b/g, 'Quail');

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
  const labels = new Map<string, string>(choices.map((c) => [c.answer, inOneLine(c.label)]));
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

/** What the card of a question that takes several options draws beside Send. */
export interface QuestionBoxes {
  /** A box to tick for each, in the model's order: its place, 1 first, is the number the engine knows it by. */
  options: readonly string[];
  /** Whether "Something else", a box with a text field under it, follows them. */
  somethingElse: boolean;
  skip: boolean;
}

/**
 * The boxes of a question that takes several options, or undefined for one that takes one (questionButtons) and for
 * an approval. As there, an answer the frame does not offer is never shown.
 */
export function questionBoxes(block: Approval): QuestionBoxes | undefined {
  if (!block.question?.multiple) return undefined;
  const offers = (answer: string) => block.choices.includes(answer);
  return {
    options: offers('picks') ? block.question.options : [],
    somethingElse: offers('feedback'),
    skip: offers('no'),
  };
}

/** What the owner has ticked on a question's card, before it is sent. */
export interface Ticks {
  /** The numbers of the ticked options, 1 first. */
  options: readonly number[];
  somethingElse: boolean;
  /** The words typed under "Something else". Unticking it keeps them, for when it is ticked again. */
  words: string;
}

/** How a card starts: the model's recommendation comes first in the list, and is never ticked for the owner. */
export const NOTHING_TICKED: Ticks = { options: [], somethingElse: false, words: '' };

/** `ticks` with the option `number` ticked or not. */
export function withOption(ticks: Ticks, number: number, on: boolean): Ticks {
  const others = ticks.options.filter((n) => n !== number);
  return { ...ticks, options: on ? [...others, number].sort((a, b) => a - b) : others };
}

/**
 * The answer Send gives: the ticked options with the owner's words beside them, or the words alone as 'feedback', as
 * "Something else" sends them for any question. Words count only while "Something else" is ticked. Undefined while
 * there is nothing to send, when Send is off.
 */
export function ticksAnswer(ticks: Ticks): { picks: Picks } | { feedback: string } | undefined {
  const words = ticks.somethingElse ? ticks.words.trim() : '';
  if (ticks.options.length > 0) return { picks: { options: [...ticks.options], ...(words ? { words } : {}) } };
  return words ? { feedback: words } : undefined;
}

/**
 * What sits over the page and closes on Escape: a dialog (the model picker, the image viewer), a menu (Share,
 * Settings) or anything marked `data-keeps-escape` (the map's drawing, where Escape hands the keyboard back). The
 * card's own buttons are not here, so Escape on one still declines; its open More menu is, so Escape closes it.
 */
const ESCAPE_OWNERS = 'dialog, [role="dialog"], [role="menu"], [aria-modal="true"], [data-keeps-escape]';

/**
 * What the browser itself knows to be open, wherever the focus is: a popover (a menu such as the card's More, the
 * model picker, the context's breakdown, a tooltip) and a dialog element. The copy a popover fades out as it closes is
 * inert, and takes no key.
 */
const OPEN_LAYERS = [':popover-open:not([inert])', 'dialog[open]:not([inert])'];

/**
 * A dialog drawn in the page (a command's question, Compare), which is there only while it is open. One in a popover
 * or a dialog element stays in the page while that is shut, so OPEN_LAYERS speaks for it.
 */
const PAGE_DIALOG = '[role="dialog"]';
const SPOKEN_FOR = '[popover], dialog, [inert]';

/** The part of a document the card asks what is open. */
interface AskedPage {
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): Iterable<{ closest(selector: string): unknown }>;
}

/** Whether `page` has a match. A browser that can't read `:popover-open` has no Popover API, so nothing is open so. */
function finds(page: AskedPage, selector: string): boolean {
  try {
    return page.querySelector(selector) !== null;
  } catch (e) {
    if ((e as Error).name === 'SyntaxError') return false;
    throw e;
  }
}

/**
 * Whether anything is open over the page. It need not be around what has the focus: a tooltip opens on a hover, and a
 * menu opened with the pointer can leave the focus in the message box.
 */
function layerOpen(page: AskedPage): boolean {
  if (OPEN_LAYERS.some((selector) => finds(page, selector))) return true;
  return [...page.querySelectorAll(PAGE_DIALOG)].some((dialog) => dialog.closest(SPOKEN_FOR) === null);
}

/**
 * Whether Escape pressed on `target` is someone else's: a text field the owner is typing in, anything inside an
 * open dialog, menu or marked element (ESCAPE_OWNERS), or whatever is open over the page, which Escape closes
 * (Astryx's layers take it top first). The card's listener runs first, in the capture phase, so without this it would
 * decline the approval before the menu or the tooltip ever saw the key: with More open, Escape would say No.
 */
function escapeIsTaken(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const el = target as {
    tagName?: string;
    value?: unknown;
    closest?: (selector: string) => unknown;
    ownerDocument?: AskedPage | null;
  };
  if ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) return true;
  if (typeof el.closest === 'function' && el.closest(ESCAPE_OWNERS) != null) return true;
  return el.ownerDocument != null && layerOpen(el.ownerDocument);
}

/** What approvalKey reads of a key event. */
type PressedKey = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey'> &
  Partial<Pick<KeyboardEvent, 'repeat' | 'isComposing' | 'keyCode'>> & { target?: unknown };

/**
 * What a key does on a waiting approval. Enter alone does nothing, so a message typed in a hurry never allows a
 * command; Cmd/Ctrl+Enter allows once and Escape declines, unless it was pressed where Escape means something else
 * (escapeIsTaken). A key that only repeats while held answers nothing: the press that closed a menu must not go on to
 * decline, and the one that allowed a call must not go on to allow the next, before anyone has seen it. Nor does one
 * that ends an input method's composition, which in Safari leaves the message box empty before the key comes. With the
 * Edit or the note form `open` no key answers: the owner has chosen to change the command or to decline with words, so
 * Cmd/Ctrl+Enter must not run the original, and Escape is left to the form. Undefined when the key does nothing.
 *
 * No key answers a question: a key meant for an approval, or for something else on the page, must not pick an option
 * or skip it, so only a press on one of the card's own buttons does. A question is told by what it carries, never by
 * its choices.
 */
export function approvalKey(e: PressedKey, block: Approval, open?: 'edit' | 'feedback'): 'yes' | 'no' | undefined {
  if (e.repeat || block.answer !== undefined || open !== undefined || block.question) return undefined;
  if (isImeKeyEvent(e)) return undefined;
  if (e.key === 'Escape' && block.choices.includes('no')) return escapeIsTaken(e.target) ? undefined : 'no';
  if (isAllowKey(e) && block.choices.includes('yes')) return 'yes';
  return undefined;
}

/** When each waiting card was drawn, by its decision, on the page's clock. */
const drawnAt = new Map<string, number>();

/** When the card that asks for `decisionId` was drawn; Infinity until a frame has shown it, and once it is answered. */
export const cardDrawnAt = (decisionId: string): number => drawnAt.get(decisionId) ?? Number.POSITIVE_INFINITY;

/** Notes when the waiting card for `decisionId` is drawn. Returns the stop, for when it waits no more. */
export function watchDrawn(decisionId: string): () => void {
  const stop = onceDrawn((at) => drawnAt.set(decisionId, at));
  return () => {
    stop();
    drawnAt.delete(decisionId);
  };
}

/** Calls `then` with the page's time once what is on the page now has been drawn. Returns the stop. */
export function onceDrawn(then: (at: number) => void): () => void {
  const frame = requestAnimationFrame(() => then(performance.now()));
  return () => cancelAnimationFrame(frame);
}

/**
 * Whether a key or a button was pressed with the card already in sight, by the event's own time: the page may have
 * been busy drawing the card at the press, and handles it only afterwards. `shownAt` is when the card was drawn.
 */
export const pressedInSight = (e: { timeStamp: number }, shownAt: number): boolean =>
  e.timeStamp - shownAt >= APPROVAL_GRACE_MS;

/**
 * Keeps a held Cmd/Ctrl+Enter from the app's menu for as long as the window lives, whether a card is up or not: the
 * same key is the accelerator of its Allow Once, which would allow each approval as it arrives. Returns the stop.
 */
export function keepHeldAllowFromMenu(page: Pick<Window, 'addEventListener' | 'removeEventListener'>): () => void {
  const take = (e: KeyboardEvent) => {
    if (e.repeat && isAllowKey(e)) e.preventDefault();
  };
  page.addEventListener('keydown', take, { capture: true });
  return () => page.removeEventListener('keydown', take, { capture: true });
}

/**
 * Whether the app menu's Allow Once may allow the call `decisionId`, asked as each of its commands arrives. `at` is
 * when the menu was used, not when the page heard of it (menuPressTime): a page that stood still hears a held key's
 * repeats all at once and late, when the first of them would look like a new press. Without a time it can trust
 * (undefined) it allows nothing.
 * The menu gets Cmd/Ctrl+Enter whenever the page does not, such as with the focus in a mockup's frame, and says
 * nothing of whether the key only repeats. So the command has to come from a new press, told by the time since the
 * one before, and the card has to have been in sight for longer than a held key's repeats are apart: with nothing to
 * allow, the menu's item is off, and the first repeat to arrive looks like a new press.
 */
export function allowFromMenu(): (decisionId: string | undefined, at: number | undefined) => boolean {
  const presses = new KeyPresses();
  return (decisionId, at) => {
    if (at === undefined) return false;
    const pressed = presses.note('allowOnce', at);
    return pressed && decisionId !== undefined && at - cardDrawnAt(decisionId) >= LET_GO_MS;
  };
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

/** Whether the page runs on an Apple device, whose shortcuts are on ⌘: `platform` is navigator.platform. */
export const isApple = (platform: string): boolean => /^(Mac|iPhone|iPad|iPod)/.test(platform);

/**
 * The name of the key that allows once, as the keyboard prints it: ⌘↩ on an Apple keyboard, Ctrl+Enter elsewhere. The
 * card shows it inside its Allow once button. approvalKey takes either on any keyboard, so the hint never names a key
 * that doesn't work. `platform` is navigator.platform ("MacIntel" on a Mac, in a browser and in the desktop app alike).
 */
export function allowKeyName(platform: string): string {
  return isApple(platform) ? '⌘↩' : 'Ctrl+Enter';
}

/** The tools whose question names what they act on, after a verb: `Edit src/a.ts?`. */
const QUESTION_VERB: Record<string, string> = {
  edit_file: 'Edit',
  write_file: 'Write',
  fetch_url: 'Fetch',
  web_search: 'Search the web for',
  screen: 'Use',
  browser: 'In the browser,',
};

/**
 * The card's heading: what the agent wants to do, asked as a question. A command is asked about in the folder it runs
 * in, named by its last part (`Run this in quail?`); the command itself is in the code block under it. One that keeps
 * running in the background is asked about as that, here and not beside the reason, which a phone's keyboard hides. A
 * tool the card has no words for is asked about by name, with its label in the code block (approvalCode).
 */
export function approvalQuestion(
  block: Pick<Approval, 'tool' | 'label' | 'background' | 'shown'>,
  folder: string | undefined,
): string {
  // What an act for the owner would do names itself, as the terminal's box does: "Add an event: Dentist".
  if (block.shown) return block.shown.title;
  if (block.tool === 'run_command')
    return `Run this ${folder ? `in ${folder}` : 'command'}${block.background ? ' and keep it running in the background' : ''}?`;
  if (block.tool === 'exit_plan') return 'Ready to implement this plan?';
  if (block.tool === 'ask_expert') return 'Ask the expert?';
  const verb = QUESTION_VERB[block.tool];
  // The page would draw a line break in a name as a space, which is another name.
  return verb ? `${verb} ${inOneLine(block.label)}?` : `Allow ${block.tool}?`;
}

/**
 * What the card's code block shows: a command as it would run, or else the preview (a diff, a plan), or else every
 * argument the call would send, unless the question already names the only one. Without any of those (an engine older
 * than protocol 1.25 sends no arguments), a tool the question doesn't name the target of shows its label. Undefined
 * when there is nothing to show beyond the question.
 */
export function approvalCode(
  block: Pick<Approval, 'tool' | 'label' | 'preview' | 'args' | 'shown'>,
): string | undefined {
  if (block.tool === 'run_command') return block.label;
  if (block.shown) return shownText(block.shown);
  if (block.preview) return block.preview;
  const named = block.tool === 'exit_plan' || block.tool in QUESTION_VERB;
  if (block.args && !(named && isOnlyArgument(block.args, block.label))) return block.args;
  return named ? undefined : block.label || undefined;
}

/** A file's size as the owner reads it beside its name. */
const sizeSaid = (bytes: number): string =>
  bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;

/** A file that goes along, on its row: "plan.pdf, 120 KB, in /Users/ana/Documents". */
export const shownFile = ({ name, path, size }: FileShown): string =>
  `${name}, ${sizeSaid(size)}, in ${path.slice(0, path.lastIndexOf('/')) || '/'}`;

/**
 * What an act would do as plain lines, for a screen reader and the copy of a card: each row as `label: value`, each file,
 * then the text and how each text file begins. All of it: the engine wrote out what can't be seen already.
 */
export function shownText({ rows, body, files = [] }: EffectShown): string {
  const lines = [...rows.map(({ label, value }) => `${label}: ${value}`), ...files.map((f) => `File: ${shownFile(f)}`)];
  const starts = files.flatMap((f) => (f.start === undefined ? [] : [`The file ${f.name} begins:\n${f.start}`]));
  return [lines.join('\n'), ...(body === undefined ? [] : [body]), ...starts].filter(Boolean).join('\n\n');
}

/** Whether the arguments (one to a line, `name: value`) are a single one, whose value is the label. */
const isOnlyArgument = (args: string, label: string): boolean => args.slice(args.indexOf(': ') + 2) === label;

/**
 * Whether a preview has more under what is in view: further down its own scroll, or under the buttons the dock holds
 * on its edge, which cover the box's last `covered` pixels. Give or take the fraction of a pixel a zoomed page leaves.
 */
export const hasMoreBelow = (
  box: Pick<Element, 'scrollHeight' | 'clientHeight' | 'scrollTop'>,
  covered: number,
): boolean => box.scrollHeight - box.clientHeight - box.scrollTop > 1 || covered > 1;

/** Which subagent asks, as a sentence under the question; undefined for the conversation's own call. */
export const askedBy = (block: Pick<Approval, 'agent'>): string | undefined =>
  block.agent && `Asked by the ${block.agent} agent`;

/**
 * What a card shows under its question: a plan as Markdown, a change as a diff, a call's arguments each as a block,
 * what an act for the owner would do as its rows and its text (`shown`, with `text` the same in plain lines), anything
 * else as plain code.
 */
export interface ApprovalPreview {
  kind: 'plan' | 'diff' | 'args' | 'shown' | 'code';
  text: string;
  shown?: EffectShown;
}

/** The card's preview (approvalCode), with how to draw it. Undefined when there is nothing to show. */
export function approvalPreview(
  block: Pick<Approval, 'tool' | 'label' | 'preview' | 'args' | 'shown'>,
): ApprovalPreview | undefined {
  const text = approvalCode(block);
  if (text === undefined) return undefined;
  if (block.shown && block.tool !== 'run_command') return { kind: 'shown', text, shown: block.shown };
  if (block.tool === 'exit_plan') return { kind: 'plan', text };
  if (text === block.args) return { kind: 'args', text };
  return { kind: block.preview && DIFF_TOOLS.has(block.tool) ? 'diff' : 'code', text };
}

/**
 * The app's name where a reason speaks of it: what quail can or could not do, did, keeps or has ("quail's project
 * settings"). A reason can also name a folder, a file or a program called quail ("quail leads to …", "quail runs the
 * project's code", "quail/.git"), which must show as it is, so the name is told by the words after it.
 */
const NAMED_IN_REASON =
  /(?<![\w/.~@:=$'"`-])quail(?='s\b| (?:can(?:not|'t)?|could(?:n't)?|did(?:n't)?|does(?:n't)?|will|won't|would(?:n't)?|never|itself|kept|keeps|found|left|stopped|waited|in a project folder)\b)/g;

/**
 * Why quail asks, as one sentence in the terminal's words, which names auto mode only while it is on (`auto`): off,
 * quail asks before most calls anyway. Reasons have no common grammar (a verb phrase, an "it …" clause, a noun
 * phrase), so the reason follows a colon as given, but for the app's name; a full stop is added only when it doesn't
 * already end a sentence.
 */
export function reasonSentence(reason: string, auto: boolean): string {
  const said = inOneLine(reason.trim()).replace(NAMED_IN_REASON, 'Quail');
  return `Needs your OK${auto ? ' even in auto mode' : ''}: ${said}${/[.!?]$/.test(said) ? '' : '.'}`;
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
  /**
   * Allow once, Always allow, Edit first and No, in that order, each only when the frame offers its answer, and the
   * project rule or the note when it alone would be under More.
   */
  buttons: ApprovalAction[];
  /** The project rule, then the note, when the frame offers both; else empty, and the card draws no More. */
  more: { answer: ButtonAnswer; label: string }[];
}

/**
 * The answers the row can hold, in its order, with their short names. The project rule and the note (MORE) are in it
 * only when one of them is offered without the other: a menu of one is a click for nothing.
 */
const ROW: readonly (readonly [ButtonAnswer, string])[] = [
  ['yes', 'Allow once'],
  ['always', 'Always allow'],
  ['project', 'Allow in this project'],
  ['edit', 'Edit first'],
  ['no', 'No'],
  ['feedback', 'No, with a note'],
];

/**
 * A plan's own names: it is not a call to allow once or always. Its "always" approves the plan and switches to auto
 * mode, which "Always allow" would hide; "Yes" approves it and goes on asking. Its note keeps planning.
 */
const PLAN_NAMES: Partial<Record<ButtonAnswer, string>> = {
  yes: 'Approve',
  always: 'Auto-approve edits',
  feedback: 'Change the plan',
};

/** The answers the More menu holds, in its order. */
const MORE: readonly ButtonAnswer[] = ['project', 'feedback'];

/**
 * The card's answers, built on approvalButtons so they are exactly the ones the frame offers, labelled as the terminal
 * labels them: a row of short-named buttons in a fixed order (ROW), each carrying the terminal's wording, and a More
 * menu with the project rule and the note in full when both are offered.
 */
export function approvalActions(block: Approval): ApprovalActions {
  const offered = new Map(approvalButtons(block).map((b) => [b.answer, b.label]));
  const names = block.tool === 'exit_plan' ? PLAN_NAMES : {};
  const rarer = MORE.filter((answer) => offered.has(answer));
  const inMenu = rarer.length > 1 ? rarer : [];
  const buttons = ROW.flatMap(([answer, name]): ApprovalAction[] => {
    if (inMenu.includes(answer)) return [];
    const wording = offered.get(answer);
    if (wording === undefined) return [];
    const label = names[answer] ?? name;
    return [wording === 'Yes' || wording === 'No' ? { answer, label } : { answer, label, wording }];
  });
  const more = inMenu.map((answer) => ({ answer, label: offered.get(answer) ?? TERMINAL_WORDING[answer] }));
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

/**
 * What was asked, as an answered card's one line says it: the call in the words of a row that has yet to run
 * ("Edit src/store.js", "Run npm test") or the question itself. Undefined for a plan, whose answer names it ("Plan
 * approved, edits ask first").
 */
export function answeredAsk(block: Pick<Approval, 'tool' | 'label' | 'question'>): string | undefined {
  if (block.question) return block.question.text;
  if (block.tool === 'exit_plan') return undefined;
  return `${toolRowVerb(block.tool, 'unrun', block.label)} ${inOneLine(block.label)}`.trim();
}

/**
 * What an answered approval's line is read from: how it was answered, for which tool (a plan's answers agree to
 * something else) and, for a question, which option won or which were ticked.
 */
type Answered = Pick<Approval, 'answer' | 'question' | 'picked' | 'picks' | 'tool'>;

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
 * How each answer to a plan reads, as the terminal says it (src/ui/turn.tsx, and the summaries in
 * src/agent/toolrunner.ts): its "always" turns auto mode on.
 */
const PLAN_TEXT: Record<string, string> = {
  yes: 'Plan approved, edits ask first',
  always: 'Plan approved, auto mode on',
  no: 'Plan rejected',
  feedback: 'Plan changes requested',
  expired: APPROVAL_TEXT.expired,
};

/**
 * How each answer to a question reads, a pick and ticks apart (they name their options). The same answer means
 * something else here: 'feedback' is the owner's own answer, whose words the card shows under its line, and 'no' a
 * skip (or Stop while it waited), after which the model chooses for itself.
 */
const QUESTION_TEXT: Record<string, string> = {
  feedback: 'Answered in your own words',
  no: 'Skipped',
  expired: APPROVAL_TEXT.expired,
};

/**
 * The options an answer to a question chose, in the question's order: the one a pick names, or every one that was
 * ticked. Undefined for any other answer, and when the numbers name no option.
 */
function chosenOptions(block: Answered): string[] | undefined {
  if (!block.question) return undefined;
  if (block.answer === 'picks') return pickedOptions(block.question, block.picks);
  const option = block.answer === 'pick' ? pickedOption(block.question, block.picked) : undefined;
  return option === undefined ? undefined : [option];
}

/**
 * How an answered approval or question reads once its buttons are gone. "Answered" for an answer the page does not
 * know, and for a pick or ticks that name no option: the line never claims a choice the block does not show.
 */
export function answeredText(block: Answered): string {
  const options = chosenOptions(block);
  if (options) return `Chose: ${options.join('; ')}`;
  const text = block.question ? QUESTION_TEXT : block.tool === 'exit_plan' ? PLAN_TEXT : APPROVAL_TEXT;
  return text[block.answer ?? ''] ?? 'Answered';
}

/**
 * The mark before an answered approval's outcome: ✓ when the call went ahead (as asked or edited), ✗ when it didn't
 * (declined, with or without a note, or timed out). For a question, ✓ when the owner answered it (options or their
 * own words) and ✗ when it timed out; a skip has none, since nothing was refused. None for an answer the page doesn't
 * know.
 */
export function answeredMark(block: Answered): '✓' | '✗' | undefined {
  const answer = block.answer ?? '';
  if (block.question) {
    if (chosenOptions(block) || answer === 'feedback') return '✓';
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
