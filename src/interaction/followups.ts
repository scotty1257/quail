/** What a follow-up waits for before it can be sent. */
export interface Readying {
  /**
   * `images`: the model's server is asked whether the model sees images. `command`: a command's shell part runs, or an
   * MCP server is asked for a prompt, and that writes the message.
   */
  waitsFor: 'images' | 'command';
  /** Ends the wait: aborted when the follow-up is taken back, or as quail leaves. */
  stop: AbortController;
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
  images?: string[];
  /** The owner's own words in the message (StoredMessage.ownWords). */
  ownWords?: string;
  /** The slash command that wrote `text`: a search for it is planned from this, never from the text. */
  line?: string;
  /** Paths in those words that aren't the owner's (StoredMessage.unread). */
  unread?: string[];
  model?: string;
  think?: boolean;
  /** A `!cmd` typed while busy: run in the shell, not sent to the model. */
  shell?: boolean;
  /** Not ready to be sent yet: it holds its place, and nothing behind it starts, until `settle`. */
  readying?: Readying;
}

/** The run options a follow-up carries into `runTurn`. */
function turnOptions(f: Followup) {
  const { display, images, ownWords, unread, line, model, think } = f;
  return { display, images, ownWords, unread, line, model, think };
}

const asTyped = (f: Followup): string => f.typed ?? f.display ?? f.text;

/** The text to edit of a follow-up that left the queue. What it waited for ends: it won't be sent like this. */
function toEdit(f: Followup | undefined): string | undefined {
  f?.readying?.stop.abort();
  return f && asTyped(f);
}

/** A FIFO of follow-ups with the views the prompt needs. */
export class FollowupQueue {
  private items: Followup[] = [];

  get length(): number {
    return this.items.length;
  }

  push(f: Followup): void {
    this.items.push(f);
  }

  /** The oldest follow-up, removed: the next to run. Undefined while it is being readied. */
  take(): Followup | undefined {
    return this.waitsFor ? undefined : this.items.shift();
  }

  /** What the next to run still waits for, so that nothing can start; undefined when it is ready. */
  get waitsFor(): Readying['waitsFor'] | undefined {
    return this.items[0]?.readying?.waitsFor;
  }

  /**
   * Ends the readying of `place`: `ready` stands where it stood, or nothing when it can't be sent. False when it had
   * been taken back to edit meanwhile, and then nothing changes.
   */
  settle(place: Followup, ready: Followup | undefined): boolean {
    const at = this.items.indexOf(place);
    if (at < 0) return false;
    this.items.splice(at, 1, ...(ready ? [ready] : []));
    return true;
  }

  /** The oldest follow-up if it is still being readied, removed, as the text to put back in the input box. */
  takeBack(): string | undefined {
    return this.waitsFor && toEdit(this.items.shift());
  }

  /** The newest follow-up, removed, as the text to put back in the input box. */
  recall(): string | undefined {
    return toEdit(this.items.pop());
  }

  /** Quail is leaving: ends what the follow-ups wait for. They keep their places, to be said as not sent (`waiting`). */
  stop(): void {
    for (const f of this.items) f.readying?.stop.abort();
  }

  /** What was not sent, as it was typed, oldest first. */
  waiting(): string[] {
    return this.items.map(asTyped);
  }

  /** One line per waiting follow-up, oldest first. */
  labels(): string[] {
    return this.items.map((f) => f.display ?? (f.shell ? `! ${f.text}` : f.text));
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
 * each, unshortened, since this is the last place it can be copied from. Control characters a paste brought in are left
 * out: this goes straight to the terminal, not through Ink.
 */
export function unsentNote(waiting: readonly string[]): string | undefined {
  if (!waiting.length) return undefined;
  const text = waiting.join('\n').replace(/[^\P{Cc}\n\t]/gu, '');
  return text.includes('\n') ? `not sent:\n${text}` : `not sent: ${text}`;
}
