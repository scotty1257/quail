import type { Steering } from '../agent/steer';
import type { Think } from '../llm/backend';
import { promptText } from '../util/text';
import type { TurnPins } from './turnpins';

/** What a follow-up waits for before it can be sent. */
export interface Readying {
  /**
   * `images`: the model's server is asked whether the model sees images. `command`: a command's shell part runs, or an
   * MCP server is asked for a prompt, and that writes the message. `hooks`: the UserPromptSubmit hooks run ahead of
   * the turn. Undefined once nothing is left to wait for and only the place is kept, for the command that sends it.
   */
  waitsFor: 'images' | 'command' | 'hooks' | undefined;
  /** Ends the wait: aborted when the follow-up is taken back, or as quail leaves. */
  stop: AbortController;
  /** A message sent again (/retry, /edit): the command has its text, so taken back it leaves none for the input box. */
  again?: boolean;
}

/**
 * What was sent and hasn't started: follow-ups typed while quail is busy, and one that is still being readied, which
 * can take a moment (Readying). Each has its place from the moment it is sent, and keeps everything it was typed with
 * (images, and a custom command's model and think setting), so it runs the same as it would have run at once. The
 * queue drains one item each time quail goes idle: after a turn, a `/compact` or a `!cmd`.
 */
export interface Followup {
  /** What is sent to the model, or the shell command for a `!cmd`. */
  text: string;
  /** What the transcript shows, when it differs from `text`. */
  display?: string;
  /** What was in the input box, so ↑ can take it back to edit. */
  typed?: string;
  /** Picked from the list of actions, not typed: Esc drops it, and leaves what is in the input box alone. */
  picked?: boolean;
  images?: string[];
  /** The owner's own words in the message (StoredMessage.ownWords). */
  ownWords?: string;
  /** The slash command that wrote `text` (StoredMessage.typedLine): a search for it is planned from this alone. */
  typedLine?: string;
  /** Paths in those words that aren't the owner's (StoredMessage.unread). */
  unread?: string[];
  /** What those words name that did not go with it (PreparedMessage), to say under the message once it starts. */
  notAttached?: string;
  model?: string;
  think?: Think;
  /** A `!cmd` typed while busy: run in the shell, not sent to the model. */
  shell?: boolean;
  /** Not ready to be sent yet: it holds its place, and nothing behind it starts, until `settle`. */
  readying?: Readying;
  /** Sent into the running turn (FollowupQueue.sendIn): it was `asked` for, or `taken`, and the turn ends for it. */
  sentIn?: 'asked' | 'taken';
}

/** Why a `!cmd` can't go into the running turn. */
const SHELL_WAITS = "A shell command sends nothing to the model, so it can't go in now: it runs when quail is done.";

/** The run options a follow-up carries into `runTurn`. */
function turnOptions(f: Followup) {
  const { display, typed, picked, images, ownWords, unread, notAttached, typedLine, model, think } = f;
  const steers = f.sentIn === 'taken' || undefined;
  return { display, typed, picked, images, ownWords, unread, notAttached, typedLine, model, think, steers };
}

const asTyped = (f: Followup): string => f.typed ?? f.display ?? f.text;

/** The text to edit of a follow-up that left the queue, if any. What it waited for ends: it won't be sent like this. */
function toEdit(f: Followup | undefined): string | undefined {
  f?.readying?.stop.abort();
  return f && !f.readying?.again ? asTyped(f) : undefined;
}

/** The steering of a queue. `take` is told what a command's file named for the running turn, which goes with the work. */
export interface FollowupSteering extends Steering {
  take: (pins?: TurnPins) => boolean;
}

/** A FIFO of follow-ups with the views the prompt needs. */
export class FollowupQueue {
  private items: Followup[] = [];
  /** The message of the turn that runs, as it was typed, and whether it was picked instead (Followup.picked). */
  private sent?: { typed: string; picked: boolean };

  get length(): number {
    return this.items.length;
  }

  push(f: Followup): void {
    this.items.push(f);
  }

  /** The oldest follow-up, removed: the next to run. Undefined while it is being readied. */
  take(): Followup | undefined {
    return this.readying ? undefined : this.items.shift();
  }

  /** The next to run while it is being readied, so that nothing can start: what it still waits for. */
  get readying(): Readying | undefined {
    return this.items[0]?.readying;
  }

  /**
   * Ends the readying of `place`: `ready` stands where it stood, or nothing when it can't be sent. False when it had
   * been taken back to edit meanwhile, and then nothing changes.
   */
  settle(place: Followup, ready: Followup | undefined): boolean {
    const at = this.items.indexOf(place);
    if (at < 0) return false;
    if (ready && place.sentIn) ready.sentIn = place.sentIn;
    this.items.splice(at, 1, ...(ready ? [ready] : []));
    return true;
  }

  /** Whether taking back what is being readied leaves its text for the input box. */
  get leavesText(): boolean {
    return !this.readying?.again && !this.items[0]?.picked;
  }

  /** The oldest follow-up if it still waits for something, removed, as the text to put back in the input box, if any. */
  takeBack(): string | undefined {
    if (!this.readying?.waitsFor) return undefined;
    const { leavesText } = this;
    const text = toEdit(this.items.shift());
    return leavesText ? text : undefined;
  }

  /**
   * The newest follow-up, removed, as the text to put back in the input box. Not one whose text a command has, nor one
   * that a turn has just ended for.
   */
  recall(): string | undefined {
    const newest = this.items.at(-1);
    return newest?.readying?.again || newest?.sentIn === 'taken' ? undefined : toEdit(this.items.pop());
  }

  /** Every follow-up, removed, oldest first, as the texts to put back in the input box (see recall). */
  recallAll(): string[] {
    const back = this.items.filter((f) => !f.readying?.again);
    this.items = this.items.filter((f) => f.readying?.again);
    return back.flatMap((f) => toEdit(f) ?? []);
  }

  /**
   * Quail is leaving: ends what the follow-ups wait for. They keep their places, to be said as not sent (`waiting`).
   * One that is sent again is left alone: its command would take the stop for the user's, and ask again.
   */
  stop(): void {
    for (const f of this.items) if (!f.readying?.again) f.readying?.stop.abort();
  }

  /**
   * How the oldest stands to the running turn: it `can` be sent in, or was `asked` for and goes in after this step.
   * Undefined when there is no turn (/compact, a `!cmd`), and for a `!cmd`, which has no words for the model.
   */
  get goesIn(): 'can' | 'asked' | undefined {
    const oldest = this.items[0];
    if (oldest?.sentIn) return 'asked';
    return this.sent && oldest && !oldest.shell ? 'can' : undefined;
  }

  /** Sends the oldest into the running turn. Returns why it can't go in, if so; without a turn it does nothing. */
  sendIn(): string | undefined {
    const oldest = this.items[0];
    if (!this.sent || !oldest) return undefined;
    if (oldest.shell) return SHELL_WAITS;
    oldest.sentIn ??= 'asked';
    return undefined;
  }

  /** What the running turn asks at each step. The message keeps its place, from where the next turn starts with it. */
  readonly steering: FollowupSteering = {
    waits: () => this.items[0]?.sentIn === 'asked' && !this.items[0].readying,
    take: ({ model, think }: TurnPins = {}) => {
      if (!this.steering.waits()) return false;
      const [next] = this.items;
      next.sentIn = 'taken';
      // It goes on with the turn's work, so also on the model that a command named for that, unless it names its own.
      if (next.model === undefined && next.think === undefined) Object.assign(next, { model, think });
      return true;
    },
  };

  /** A turn starts with a message that was typed as `typed`, or `picked` from the list of actions. */
  started(typed: string, picked = false): void {
    this.sent = { typed, picked };
  }

  /**
   * The turn has ended. Returns its message, to put back in the input box, when it was `unsent` (Session.unsent), but
   * for a picked one.
   */
  ended(unsent: boolean): string | undefined {
    const { sent } = this;
    this.sent = undefined;
    // It didn't come to a step where it could go in, so it follows as any other.
    for (const f of this.items) if (f.sentIn === 'asked') f.sentIn = undefined;
    return unsent && !sent?.picked ? sent?.typed : undefined;
  }

  /**
   * What was not sent, as it was typed, oldest first: the running turn's message when it is `unsent` (Session.unsent),
   * and the follow-ups.
   */
  waiting(unsent = false): string[] {
    const running = unsent && this.sent ? [this.sent.typed] : [];
    return [...running, ...this.items.map(asTyped)];
  }

  /** One line per waiting follow-up, oldest first; none for one that only keeps its place (Readying). */
  labels(): string[] {
    const shown = this.items.filter((f) => !f.readying || f.readying.waitsFor);
    return shown.map((f) => f.display ?? (f.shell ? `! ${f.text}` : f.text));
  }
}

/**
 * Start the next follow-up, if any is ready, once the current work has unwound: the shell for a `!cmd`, `runTurn` for
 * the rest. Returns whether there was one.
 */
export function drainNext(
  queue: FollowupQueue,
  run: {
    turn: (text: string, opts: ReturnType<typeof turnOptions>) => void;
    shell: (cmd: string) => void;
  },
): boolean {
  const next = queue.take();
  if (!next) return false;
  if (next.shell) run.shell(next.text);
  else run.turn(next.text, turnOptions(next));
  return true;
}

/**
 * What quail says as it exits about follow-ups it never sent, or undefined when there were none: the whole text of
 * each, unshortened, since this is the last place it can be copied from. It goes straight to the terminal, not through
 * Ink, and a text can come from the history or a saved message, so it is read as a paste into the prompt is (promptText).
 */
export function unsentNote(waiting: readonly string[]): string | undefined {
  if (!waiting.length) return undefined;
  // One at a time: a sequence that never ends would take the texts after it too.
  const text = waiting.map(promptText).join('\n');
  return text.includes('\n') ? `not sent:\n${text}` : `not sent: ${text}`;
}
