import type { Think } from '../llm/backend';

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
  /** The owner's own words in the message (StoredMessage.ownWords). */
  ownWords?: string;
  /** What the saved conversation shows for a prompt a command wrote (StoredMessage.label). */
  label?: string;
  model?: string;
  think?: Think;
  /** A `!cmd` typed while busy: run in the shell, not sent to the model. */
  shell?: boolean;
}

/** The run options a follow-up carries into `runTurn`. */
function turnOptions(f: Followup) {
  const { display, images, ownWords, label, model, think } = f;
  return { display, images, ownWords, label, model, think };
}

const asTyped = (f: Followup): string => f.typed ?? f.display ?? f.text;

/** A FIFO of follow-ups with the views the prompt needs. */
export class FollowupQueue {
  private items: Followup[] = [];
  /** What was typed and is still made ready (see `ready`), oldest first. */
  private readying: { typed: string }[] = [];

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
    return f && asTyped(f);
  }

  /**
   * What `work` makes of a typed line: a command's text once its shell part has run, a message once its pictures are
   * checked. Until then the line counts as waiting, so quitting meanwhile says it was not sent.
   */
  async ready<T>(typed: string, work: () => Promise<T>): Promise<T> {
    const line = { typed };
    this.readying.push(line);
    try {
      return await work();
    } finally {
      this.readying = this.readying.filter((other) => other !== line);
    }
  }

  /** What was not sent, as it was typed: what is still made ready, then the follow-ups, each oldest first. */
  waiting(): string[] {
    return [...this.readying.map((line) => line.typed), ...this.items.map(asTyped)];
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
