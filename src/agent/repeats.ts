/**
 * The repeated-call guard. A stuck small model makes the same call over and over; normal work repeats calls too
 * (edit, run the tests, edit, run them again). A call counts as a repeat only while nothing changed since it last
 * ran: a successful write or command clears every other call's count, so only its own repeats keep counting.
 * Calls that were refused never ran, and are not recorded.
 *
 * Two calls that both "change" something can still loop (write the same content, run the tests, write it again…),
 * clearing each other's counts forever. So each exact call also has a per-turn total, which never resets, except for
 * calls that re-read what changes (a screen look after each click), which a change resets.
 */
export class RepeatedCalls {
  private runs = new Map<string, number>();
  private totals = new Map<string, number>();
  /** Calls recorded with `rereads`, whose totals a change resets. */
  private rereaders = new Set<string>();

  /** Consecutive polls of a running job that returned nothing new, per exact call; new output clears them. */
  private idle = new Map<string, number>();

  /** Idle polls in a row before one more is stopped: each is a near-empty model step. */
  static readonly MAX_IDLE = 10;

  /** Runs of one exact call in a turn before it's stopped however much changed in between. */
  static readonly PER_TURN = 6;

  /** Should this call be stopped as a repeat: twice with nothing changed, or too often this turn. */
  stuck(name: string, args: unknown): boolean {
    const k = key(name, args);
    return (
      (this.idle.get(k) ?? 0) >= RepeatedCalls.MAX_IDLE ||
      (this.runs.get(k) ?? 0) >= 2 ||
      (this.totals.get(k) ?? 0) >= RepeatedCalls.PER_TURN
    );
  }

  /**
   * Record a call that ran. `changed`: it succeeded and may have changed the project (a write or a command).
   * `rereads`: it reads what other calls change (ToolDef.rereads), so its per-turn total starts again after a change.
   * `progressed`: its own answer moved on (new output from a running job), so even this exact call starts counting
   * again; it also counts as a change for the others. `idle`: that progress was only "still running", with no new
   * output; too many of those in a row are stopped (MAX_IDLE).
   */
  ran(name: string, args: unknown, changed: boolean, rereads = false, progressed = false, idle = false) {
    const k = key(name, args);
    if (progressed && idle) this.idle.set(k, (this.idle.get(k) ?? 0) + 1);
    else if (progressed) this.idle.delete(k);
    const n = progressed ? 1 : (this.runs.get(k) ?? 0) + 1;
    changed ||= progressed;
    if (changed) {
      this.runs.clear();
      for (const r of this.rereaders) this.totals.delete(r);
    }
    this.runs.set(k, n);
    this.totals.set(k, (this.totals.get(k) ?? 0) + 1);
    if (rereads) this.rereaders.add(k);
  }
}

const key = (name: string, args: unknown) => `${name}:${JSON.stringify(args)}`;
