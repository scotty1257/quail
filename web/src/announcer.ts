/**
 * What the page tells a screen reader about the conversation on screen while the focus stays where it is: that quail
 * finished, waits for an approval or failed, that an edit was not sent, and that the page is offline. The busy line and
 * the streaming answer say nothing of these, so an owner who can't see the page had to go and look.
 * views/Announcements.tsx draws the words.
 */

import { splitArgs } from '../../src/interaction/approvalargs';
import { type Block, isReplayedTurn } from '../../src/interaction/blocks';
import { clipToWords } from '../../src/interaction/describe';
import { type ExpertAsk, readExpertAsk } from '../../src/interaction/expertask';
import { duration } from '../../src/util/duration';
import { approvalCode, approvalQuestion, askedBy, reasonSentence } from './approval';
import { editArrived, keptLine, messageOf } from './revise';
import type { ConversationState, Conversations, PendingDecision } from './store';
import { type KeptEdit, keptEdits, subscribeUnsent } from './unsent';
import { folderName } from './views/page';

/** One thing said. The id tells two that read the same apart: "Quail finished." after each of two turns. */
export interface Announcement {
  id: number;
  text: string;
}

/** How long the words stay in the page: long enough to be picked up, and gone before anyone browses into them. */
const STAY_MS = 10_000;

/** How much of a reason or a command is said. The rest is on the page. */
const DETAIL_CHARS = 200;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const brief = (text: string): string => clipToWords(oneLine(text), DETAIL_CHARS);

/** What was last seen of the conversation on screen, which what comes next is news against. */
interface Seen {
  /** A turn was running. */
  running: boolean;
  /** The turn that had ended last; none while one runs. */
  ended?: string;
  /** The message that was to go into the running turn (nextIn). */
  next?: string;
}

/**
 * Says each thing once. A page hears of the same turn many times: a reconnect sends it again, a rebuild sends all of
 * them under other ids, and opening an old conversation replays its whole history. So it looks only at a conversation
 * that has caught up with its replay (ConversationState.caughtUp), and says what changed since it last looked. The
 * first look at a conversation says nothing of how its last turn ended: that is history.
 */
export class Announcer {
  private said: readonly Announcement[] = [];
  private count = 0;
  private readonly listeners = new Set<() => void>();
  private sessionId: string | undefined;
  /** Undefined until the first look at the conversation on screen. */
  private seen: Seen | undefined;
  /** The decisions each conversation waited on when last looked at, kept so that coming back to one says nothing new. */
  private readonly waiting = new Map<string, ReadonlySet<string>>();
  /** The edits that were not sent and have been told of. They wait on the page, also when the owner comes back. */
  private readonly told = new WeakSet<KeptEdit>();
  /** What was said of the connection since it dropped; empty while it is up. */
  private readonly outage = new Set<string>();

  constructor(private readonly conversations: Pick<Conversations, 'get' | 'subscribe'>) {
    conversations.subscribe(() => this.look());
    // Later: a conversation the owner leaves keeps the words of an open edit just before the next one is shown.
    subscribeUnsent(() => queueMicrotask(() => this.look()));
  }

  /** What is in the region now, oldest first. */
  readonly view = (): readonly Announcement[] => this.said;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The page now shows this conversation, or none. */
  show(sessionId: string | undefined): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.seen = undefined;
    this.look();
  }

  /** Takes back all that was said, for a page whose owner is signed out: it may hold a command. */
  clear(): void {
    this.said = [];
    this.tell();
  }

  /** The page is offline, in the words it shows. The app's reason can arrive later, and is said too. */
  offline(words: string): void {
    if (this.outage.has(words)) return;
    this.outage.add(words);
    this.say(words);
  }

  /** The connection is up. News only after an outage. */
  online(): void {
    if (this.outage.size === 0) return;
    this.outage.clear();
    this.say('Connected again.');
  }

  private look(): void {
    const id = this.sessionId;
    const state = id === undefined ? undefined : this.conversations.get(id);
    if (id === undefined || !state?.caughtUp) return;
    const before = this.seen;
    const { ended, status } = state;
    // A rebuild closes the last turn it replays, also one that is still running: it runs on while the status is busy.
    // A command that holds the conversation (/compact) is busy too, but no turn started, so the last one stays ended.
    const running = status.busy && (!ended || before?.running === true);
    const next = nextIn(state);
    this.seen = { running, ended: running ? undefined : ended?.turnId, next };
    // A turn that ended for the owner's message is not the end of the work: that message's turn goes on with it.
    if (before && ended && !ended.goesOn && !status.busy && isNews(ended.turnId, before))
      this.say(endWords(state, ended));
    if (before && next !== undefined && next !== before.next) this.say('Your message goes in after this step.');

    const known = this.waiting.get(id);
    this.waiting.set(id, new Set(state.pending.map((p) => p.decisionId)));
    for (const p of state.pending) if (!known?.has(p.decisionId)) this.say(waitingWords(p, status));

    const { blocks } = state.transcript;
    for (const edit of keptEdits(id)) {
      if (this.told.has(edit) || editArrived(edit, blocks)) continue;
      this.told.add(edit);
      this.say(`${keptLine(edit, messageOf(edit, blocks) !== undefined)}. The words are above the message box.`);
    }
  }

  private say(text: string): void {
    const announcement = { id: ++this.count, text };
    this.said = [...this.said, announcement];
    this.tell();
    setTimeout(() => {
      this.said = this.said.filter((a) => a !== announcement);
      this.tell();
    }, STAY_MS);
  }

  private tell(): void {
    for (const fn of this.listeners) fn();
  }
}

/** The waiting message that goes into the running turn, by its id: its place changes as others leave the queue. */
const nextIn = ({ queueNext, queueIds }: ConversationState): string | undefined =>
  queueNext === undefined ? undefined : (queueIds[queueNext] ?? `${queueNext}`);

/**
 * Whether a turn's end is one the page has not told. A rebuild names every turn anew (`saved-1`), so its last turn is
 * news only when a turn was running before it: that one ended while the page was offline.
 */
const isNews = (turnId: string, before: Seen): boolean =>
  turnId !== before.ended && (before.running || !isReplayedTurn(turnId));

/** How a turn ended, in a sentence, with the reason when it did not get to its end. */
function endWords(state: ConversationState, ended: NonNullable<ConversationState['ended']>): string {
  // A rebuild closes every turn as done, also one that was stopped, that failed or that was lost with the engine.
  if (isReplayedTurn(ended.turnId)) return 'Quail is no longer working. Its turn ended while the page was offline.';
  if (ended.outcome === 'interrupted') return 'Quail stopped.';
  const said = state.transcript.blocks.filter((b) => b.turnId === ended.turnId && isOfTheTurn(b));
  const last = said.at(-1);
  const notice = last?.kind === 'notice' ? last : undefined;
  if (ended.outcome === 'error')
    return notice ? `Quail stopped with an error: ${brief(notice.text)}` : 'Quail stopped with an error.';
  // The engine ends a turn as done also when it gave up (the step limit) or never sent the message (a refusal, whose
  // reason is all the turn holds). A notice after an answer is only a remark.
  if (notice && (notice.ends || said.every((b) => b.kind === 'notice'))) return `Quail stopped: ${brief(notice.text)}`;
  if (endsDeclined(said)) return 'Quail stopped.';
  const { phase } = state;
  const hatch = phase.kind === 'idle' ? phase.hatch : undefined;
  return hatch ? `Quail finished in ${duration(hatch.seconds, 'spaced')}.` : 'Quail finished.';
}

/** Whether a block tells how the turn went: not the message, a command's output, or news such as a fact it saved. */
const isOfTheTurn = (b: Block): boolean =>
  b.kind !== 'user' && b.kind !== 'output' && !(b.kind === 'notice' && b.tone !== undefined);

/** The answers that stop a turn (Block.answer). */
const DECLINED: ReadonlySet<string> = new Set(['no', 'expired']);

/**
 * Whether the turn ended on a No, or on an approval that timed out, which counts as one. Either hands the turn back to
 * the owner, and the engine ends it as done. After a subagent's declined call the turn goes on to an answer, and a
 * question that was skipped stops nothing.
 */
function endsDeclined(said: Block[]): boolean {
  const no = said.findLastIndex((b) => b.kind === 'approval' && !b.question && DECLINED.has(b.answer ?? ''));
  return no >= 0 && !said.slice(no).some((b) => b.kind === 'assistant');
}

/**
 * What quail waits for, in the words of its card: the question, which agent asks, why quail asks, and the command or
 * the arguments. Cmd/Ctrl+Enter allows from the message box, so the owner may go by these words alone.
 */
function waitingWords(p: PendingDecision, status: ConversationState['status']): string {
  if (p.question) return `Quail has a question. ${brief(p.question.text)}`;
  const asker = askedBy(p);
  const toExpert = p.tool === 'ask_expert' && p.preview ? readExpertAsk(p.preview) : undefined;
  // Any other preview is a change or a plan, which is long, and the question names its file.
  const code = p.tool === 'run_command' || !p.preview ? approvalCode(p) : undefined;
  return [
    'Quail needs your approval.',
    brief(approvalQuestion(p, status.cwd && folderName(status.cwd))),
    ...(asker ? [`${asker}.`] : []),
    ...(p.reason ? [brief(reasonSentence(p.reason, status.auto))] : []),
    ...(toExpert ? [expertWords(toExpert)] : []),
    ...(code ? [callWords(code === p.args ? argumentWords(code) : lineWords(code))] : []),
  ].join(' ');
}

/** What a call would do, and when that is cut, that it is: the end can be the part that matters (`&& rm -rf build`). */
const callWords = (words: string): string =>
  oneLine(words).length > DETAIL_CHARS ? `${brief(words)} There is more: the rest is on the card.` : oneLine(words);

/** Text of several lines, with each line's end said: unsaid, the next one sounds like the rest of a comment. */
const lineWords = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(', new line, ');

/** Who gets a question to the expert, with which files, and the question. Only that can be cut: the rest leaves too. */
const expertWords = ({ model, files, question }: ExpertAsk): string =>
  [
    `To ${model}, a hosted model.`,
    files.length ? `With these files: ${files.join('. ')}.` : 'With no files.',
    `The question: ${callWords(lineWords(question))}`,
  ].join(' ');

/** The arguments, numbered when there are several, so a line in a value can't sound like another argument. */
function argumentWords(args: string): string {
  const each = splitArgs(args).map(lineWords);
  return each.length === 1 ? each[0] : each.map((arg, i) => `Argument ${i + 1} of ${each.length}, ${arg}`).join('. ');
}
