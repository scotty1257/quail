/** One call quail turned down without running it. */
export interface RefusedCall {
  tool: string;
  /** What the model was told, or a short form of it: the same words again mean it is stuck on the same thing. */
  told: string;
  /** Why, in a few words, for the person reading the notice. */
  why: string;
  /** For bad arguments: what was sent, as JSON. A model that sends something else is still looking for what fits. */
  sent?: string;
}

/** A turn that gets nowhere: how many of its last steps ran nothing, and what kept failing in them. */
export interface RefusedSteps {
  steps: number;
  /** "read_file (bad arguments: path: Required)", each once, the latest few. */
  calls: string[];
}

/** How many failing calls the notice names. */
const NAMED = 3;

/**
 * Steps in a row in which every call was refused. A refusal costs a step and changes nothing, and a small model that
 * is stuck on one reads the same answer and makes the same call again: with no other model to turn to, one did so for
 * all 30 steps of a turn (#349). One refusal, or several, followed by a call that runs is normal work.
 *
 * Only refusals quail makes on its own count. What the owner answered (a declined call, changes to a plan) does not:
 * they are there, and decide themselves how often to say no.
 */
export class RefusedStreak {
  /** Steps in a row refused in the same words that end the turn: the first answer did not help, nor did the second. */
  static readonly SAME = 3;

  /** Steps in a row refused for any reason that end it: a model that tries other things gets longer to find one. */
  static readonly ANY = 6;

  private steps: RefusedCall[][] = [];
  private step: RefusedCall[] = [];
  private same = 0;

  /** A call of the current step was refused. */
  add(call: RefusedCall) {
    this.step.push(call);
  }

  /** The step is over, having made `calls` calls. Says what kept failing when the turn should end here. */
  endStep(calls: number): RefusedSteps | undefined {
    const step = this.step;
    this.step = [];
    if (step.length < calls || !step.length) {
      this.reset();
      return undefined;
    }
    const last = this.steps.at(-1);
    this.same = last && words(last) === words(step) ? this.same + 1 : 1;
    this.steps.push(step);
    if (this.same >= RefusedStreak.SAME) return { steps: this.same, calls: named(step) };
    if (this.steps.length >= RefusedStreak.ANY) return { steps: this.steps.length, calls: named(this.steps.flat()) };
    return undefined;
  }

  /** Start again: something new came into the turn (advice, another model), and it gets its own tries. */
  reset() {
    this.steps = [];
    this.step = [];
    this.same = 0;
  }
}

/**
 * What the owner reads when such steps end the turn. In a headless run nobody can answer, so it says to run it again,
 * which the owner can't do with what quail started itself (`unasked`).
 */
export function refusedStepsNotice(
  { steps, calls }: RefusedSteps,
  o: { interactive?: boolean; unasked?: boolean },
): string {
  const next = o.interactive
    ? 'Send a message that says what to do differently, or try another model with /model.'
    : o.unasked
      ? 'Switch to another model with /model.'
      : 'Run it again with different instructions or another model.';
  return `Stopped the turn: the model's last ${steps} steps made no call that could run. What kept failing: ${calls.join(', ')}. ${next}`;
}

/** The line of a refusal that says what was wrong ("- path: Required"), short enough for a notice. */
export function firstIssue(told: string): string {
  const lines = told.split('\n');
  const line = lines.find((l) => l.startsWith('- '))?.slice(2) ?? lines[0];
  return line.trim().replace(/\.$/, '').slice(0, 120);
}

const words = (step: RefusedCall[]) => JSON.stringify(step.map((c) => [c.tool, c.told, c.sent]));

const named = (calls: RefusedCall[]) => [...new Set(calls.map((c) => `${c.tool} (${c.why})`))].slice(-NAMED);
