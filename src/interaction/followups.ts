/**
 * Follow-ups typed while quail is busy. Each keeps everything it was typed with (images, and a custom command's
 * model and think setting), so it runs the same as it would have run at once. The queue drains one item each
 * time quail goes idle: after a turn, a `/compact` or a `!cmd`.
 */
export interface Followup {
  /** What is sent to the model, or the shell command for a `!cmd`. */
  text: string;
  /** What the transcript shows, when it differs from `text`. */
  display?: string;
  /** What was in the input box, so ↑ can take it back to edit. */
  typed?: string;
  images?: string[];
  /** The message is the owner's own words (StoredMessage.ownWords). */
  ownWords?: boolean;
  model?: string;
  think?: boolean;
  /** A `!cmd` typed while busy: run in the shell, not sent to the model. */
  shell?: boolean;
}

/** The run options a follow-up carries into `runTurn`. */
function turnOptions(f: Followup) {
  return { display: f.display, images: f.images, ownWords: f.ownWords, model: f.model, think: f.think };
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

  /** The oldest follow-up, removed: the next to run. */
  take(): Followup | undefined {
    return this.items.shift();
  }

  /** The newest follow-up, removed, as the text to put back in the input box. */
  recall(): string | undefined {
    const f = this.items.pop();
    return f ? (f.typed ?? f.display ?? f.text) : undefined;
  }

  /** One line per waiting follow-up, oldest first. */
  labels(): string[] {
    return this.items.map((f) => f.display ?? (f.shell ? `! ${f.text}` : f.text));
  }
}

/**
 * Start the next follow-up, if any, once the current work has unwound: the shell for a `!cmd`, `runTurn` for
 * the rest. Returns whether one was started.
 */
export function drainNext(
  queue: FollowupQueue,
  run: { turn: (text: string, opts: ReturnType<typeof turnOptions>) => void; shell: (cmd: string) => void },
): boolean {
  const next = queue.take();
  if (!next) return false;
  if (next.shell) run.shell(next.text);
  else run.turn(next.text, turnOptions(next));
  return true;
}
