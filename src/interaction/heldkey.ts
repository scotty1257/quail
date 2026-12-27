/**
 * How long a key must have been quiet for its next press to be a new one, where a key held down comes as the same press
 * again and again with nothing to say so and nobody knows how fast: from the desktop app's menu, and in a terminal
 * until the Mac's keyboard settings are read (src/ui/keypace.ts). The first repeat comes about half a second after the
 * press, unless those settings say later, and the others many times a second.
 */
export const LET_GO_MS = 700;

/** How a keyboard repeats a key held down: the wait before the first repeat and the time between them, in ms. */
export interface KeyPace {
  first: number;
  every: number;
}

/** How much later than it was sent a lone repeat may be read. Read later still, it mostly has the next one with it. */
const LATE_MS = 100;

/** Where the pace isn't known, whatever comes within LET_GO_MS may be a repeat. */
export const UNKNOWN_PACE: KeyPace = { first: LET_GO_MS - LATE_MS, every: LET_GO_MS - LATE_MS };

/**
 * Whether a second press within a second can be told from a key held down at this pace. A held key leaves gaps of two
 * lengths, `every` and once `first`; one well between them is of a second press. With a short wait before the first
 * repeat there is no room between them, and where the pace isn't known any gap may be a repeat's.
 */
export const tellsPresses = (pace: KeyPace): boolean => pace.first - LATE_MS > pace.every + LATE_MS;

/**
 * What a caller knows of a key besides the time. It was pressed just now (`new`), or it is held down: its first press
 * may be among what was just heard (`repeat`), or was before that, as the keyboard itself says (`held`).
 */
export type Told = 'repeat' | 'new' | 'held';

/**
 * Tells a new press from the repeats of a key held down, by the time between them. The times are the caller's, from
 * performance.now(): the Mac's own clock can be set back, and a held key would then look like a new press.
 */
export class KeyPresses {
  pace = UNKNOWN_PACE;
  /**
   * Whether the key noted last was pressed then, as far as its gap tells (tellsPresses). `note` waits until no repeat
   * could be that late, so two presses close together are one to it, and it is right for what must not happen by
   * accident. This is for what the owner sees and can undo, where a press that does nothing is the greater harm.
   */
  isPressed = false;
  /** The last key: when it went down, when it was last heard, and whether it was surely a repeat then. */
  private last = {
    name: '',
    down: Number.NEGATIVE_INFINITY,
    heard: Number.NEGATIVE_INFINITY,
    repeating: false,
  };

  /**
   * Notes that the key `name` was heard at `now`, and says whether that was a new press: by the time since it was last
   * heard, unless the caller knows better.
   */
  note(name: string, now: number, told?: Told): boolean {
    const { last, pace } = this;
    if (told === 'held') {
      // However late it is heard, and also when the press never was: the last key to go down stays the last.
      this.last = { ...last, name, heard: Math.max(last.heard, now), repeating: true };
      this.isPressed = false;
      return false;
    }
    const quiet = now - last.heard;
    const held =
      name === last.name && told !== 'new' && (told === 'repeat' || quiet < Math.max(pace.first, pace.every) + LATE_MS);
    const repeating = held && (told === 'repeat' || quiet < pace.every + LATE_MS);
    // Too late for one repeat after another. The first one comes after the press alone, and not much sooner than it says.
    this.isPressed = !held || (!repeating && (last.repeating || quiet < pace.first - LATE_MS));
    // Never back: the menu's times come from the Mac's clock, and after one that was too early the next repeat of a
    // held key would seem to come after a long quiet.
    const heard = Math.max(last.heard, now);
    this.last = { name, down: this.wentDown(now, { held, repeating, told }), heard, repeating };
    return !held;
  }

  private wentDown(now: number, key: { held: boolean; repeating: boolean; told?: Told }): number {
    const { last, pace } = this;
    // First heard with its repeats, it went down at least the wait before them earlier.
    if (!key.held) return key.told === 'repeat' ? Math.max(last.heard, now - pace.first) : now;
    if (key.repeating || last.repeating) return last.down;
    // Too late for a repeat of a repeat, so the one before was a press, though it came too soon to be told from the
    // first repeat. This one may be its first repeat, or another press: the key went down then, or since.
    return last.heard;
  }

  /** When the last key went down, however often it has repeated since: the earliest it can have been. */
  get down(): number {
    return this.last.down;
  }
}
