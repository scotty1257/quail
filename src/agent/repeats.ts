/**
 * The repeated-call guard. A stuck small model makes the same call over and over; normal work repeats calls too
 * (edit, run the tests, edit, run them again). A call counts as a repeat only while nothing changed since it last
 * ran: a successful write or command clears every other call's count, so only its own repeats keep counting.
 * Calls that were refused never ran, and are not recorded.
 */
export class RepeatedCalls {
  private runs = new Map<string, number>();

  /** How often this exact call (tool name + arguments) already ran with nothing changed since. */
  count(name: string, args: unknown): number {
    return this.runs.get(key(name, args)) ?? 0;
  }

  /** Record a call that ran. `changed`: it succeeded and may have changed the project (a write or a command). */
  ran(name: string, args: unknown, changed: boolean) {
    const k = key(name, args);
    const n = (this.runs.get(k) ?? 0) + 1;
    if (changed) this.runs.clear();
    this.runs.set(k, n);
  }
}

const key = (name: string, args: unknown) => `${name}:${JSON.stringify(args)}`;
