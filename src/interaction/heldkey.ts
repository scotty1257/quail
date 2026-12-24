/**
 * How long a key must have been quiet for its next press to be a new one, where a key held down comes as the same press
 * again and again with nothing to say so: in a terminal, and from the desktop app's menu. The first repeat comes about
 * half a second after the press, unless the Mac's keyboard settings say later, and the others many times a second.
 */
export const LET_GO_MS = 700;

/**
 * Tells a new press from the repeats of a key held down, by the time between them. The times are the caller's, from
 * performance.now(): the Mac's own clock can be set back, and a held key would then look like a new press.
 */
export class KeyPresses {
  private last = { name: '', down: Number.NEGATIVE_INFINITY, heard: Number.NEGATIVE_INFINITY };

  /** Notes that the key `name` was heard at `now`, and says whether that was a new press. */
  note(name: string, now: number): boolean {
    const held = name === this.last.name && now - this.last.heard < LET_GO_MS;
    this.last = { name, down: held ? this.last.down : now, heard: now };
    return !held;
  }

  /** When the last key went down, however often it has repeated since. */
  get down(): number {
    return this.last.down;
  }
}
