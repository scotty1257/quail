/**
 * The repeated-call guard. A stuck small model makes the same call over and over; normal work repeats calls too
 * (edit, run the tests, edit, run them again). A call counts as a repeat only while nothing changed since it last
 * ran: a successful write or command clears every other call's count, so only its own repeats keep counting.
 * Calls that were refused never ran, and are not recorded.
 *
 * Two calls that both "change" something can still loop (write the same content, run the tests, write it again…),
 * clearing each other's counts forever. So each exact call also has a per-turn total, which never resets.
 */
export class RepeatedCalls {
  private runs = new Map<string, number>();
  private totals = new Map<string, number>();

  /** Runs of one exact call in a turn before it's stopped however much changed in between. */
  static readonly PER_TURN = 6;

  /** Should this call be stopped as a repeat: twice with nothing changed, or too often this turn. */
  stuck(name: string, args: unknown): boolean {
    const k = key(name, args);
    return (this.runs.get(k) ?? 0) >= 2 || (this.totals.get(k) ?? 0) >= RepeatedCalls.PER_TURN;
  }

  /** Record a call that ran. `changed`: it succeeded and may have changed the project (a write or a command). */
  ran(name: string, args: unknown, changed: boolean) {
    const k = key(name, args);
    const n = (this.runs.get(k) ?? 0) + 1;
    if (changed) this.runs.clear();
    this.runs.set(k, n);
    this.totals.set(k, (this.totals.get(k) ?? 0) + 1);
  }
}

const key = (name: string, args: unknown) => `${name}:${JSON.stringify(args)}`;
