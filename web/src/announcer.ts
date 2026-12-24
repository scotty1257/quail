/**
 * What the page tells a screen reader about the conversation on screen while the focus stays where it is: that quail
 * finished, waits for an approval or failed, and that the page is offline. The busy line and the streaming answer say
 * nothing of these, so an owner who can't see the page had to go and look. views/Announcements.tsx draws the words.
 */

import { isReplayedTurn } from '../../src/interaction/blocks';
import { clipToWords } from '../../src/interaction/describe';
import { duration } from '../../src/util/duration';
import { approvalCode, approvalQuestion, askedBy } from './approval';
import type { ConversationState, Conversations, PendingDecision } from './store';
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

const brief = (text: string): string => clipToWords(text.replace(/\s+/g, ' ').trim(), DETAIL_CHARS);

/** What was last seen of the conversation on screen, which what comes next is news against. */
interface Seen {
  /** A turn was running. */
  running: boolean;
  /** The turn that had ended last; none while one runs. */
  ended?: string;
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
  /** What was said of the connection since it dropped; empty while it is up. */
  private readonly outage = new Set<string>();

  constructor(private readonly conversations: Pick<Conversations, 'get' | 'subscribe'>) {
    conversations.subscribe(() => this.look());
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
    this.seen = { running, ended: running ? undefined : ended?.turnId };
    if (before && ended && !status.busy && isNews(ended.turnId, before)) this.say(endWords(state, ended));

    const known = this.waiting.get(id);
    this.waiting.set(id, new Set(state.pending.map((p) => p.decisionId)));
    for (const p of state.pending) if (!known?.has(p.decisionId)) this.say(waitingWords(p, status.cwd));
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

/**
 * Whether a turn's end is one the page has not told. A rebuild names every turn anew (`saved-1`), so its last turn is
 * news only when a turn was running before it: that one ended while the page was offline.
 */
const isNews = (turnId: string, before: Seen): boolean =>
  turnId !== before.ended && (before.running || !isReplayedTurn(turnId));

/** How a turn ended, in a sentence, with the reason when it did not get to its end. */
function endWords(state: ConversationState, ended: NonNullable<ConversationState['ended']>): string {
  if (ended.outcome === 'interrupted') return 'Quail stopped.';
  const said = state.transcript.blocks.filter(
    (b) => b.turnId === ended.turnId && b.kind !== 'user' && b.kind !== 'output',
  );
  const last = said.at(-1);
  const notice = last?.kind === 'notice' ? last : undefined;
  if (ended.outcome === 'error')
    return notice ? `Quail stopped with an error: ${brief(notice.text)}` : 'Quail stopped with an error.';
  // The engine ends a turn as done also when it gave up (the step limit) or never sent the message (a refusal, whose
  // reason is all the turn holds). A notice after an answer is only a remark.
  if (notice && (notice.ends || said.every((b) => b.kind === 'notice'))) return `Quail stopped: ${brief(notice.text)}`;
  const { phase } = state;
  const hatch = phase.kind === 'idle' ? phase.hatch : undefined;
  return hatch ? `Quail finished in ${duration(hatch.seconds, 'spaced')}.` : 'Quail finished.';
}

/** What quail waits for, in the words of its card: the question, which agent asks, and the command or the arguments. */
function waitingWords(p: PendingDecision, cwd: string | undefined): string {
  if (p.question) return `Quail has a question. ${brief(p.question.text)}`;
  const asker = askedBy(p);
  // A change or a plan is long, and the question names its file.
  const code = p.tool === 'run_command' || !p.preview ? approvalCode(p) : undefined;
  return [
    'Quail needs your approval.',
    brief(approvalQuestion(p, cwd && folderName(cwd))),
    ...(asker ? [`${asker}.`] : []),
    ...(code ? [brief(code)] : []),
  ].join(' ');
}
