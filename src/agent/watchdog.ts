import type { TelemetryRecord } from '../telemetry';
import { isLooping } from './think';

/** Why the watchdog cut a request short. */
export type Trip = NonNullable<TelemetryRecord['watchdog']>;

/** How many stall limits in a row a server may spend only signalling that it is alive before quail gives up on it. */
const WAITING_STALLS = 3;

/**
 * One model request's watchdog. Its stall timer restarts with every streamed chunk, so a long but healthy generation
 * is never cut off while a server that stops answering is; the streamed text and tool-call arguments are also checked
 * for a runaway loop.
 * Pass `signal` (the caller's signal combined with the watchdog's) to the request, and call `stop` when it ends.
 */
export class Watchdog {
  readonly signal: AbortSignal;
  /** Why the request was cut short, once it was. The decode cap is set by the caller: the server ends that request. */
  tripped?: Trip;
  /** Set when it was cut short after this many seconds of nothing but signals that the server is alive (`waiting`). */
  waitedSec?: number;
  private readonly cancel = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private streamed = '';
  private checkedAt = 0;
  private args = '';
  private argsCheckedAt = 0;
  private lastProgress = Date.now();

  /** `stallSec` ≤ 0 turns the stall timer off. */
  constructor(
    private readonly stallSec: number,
    signal?: AbortSignal,
  ) {
    this.signal = signal ? AbortSignal.any([signal, this.cancel.signal]) : this.cancel.signal;
    this.arm();
  }

  /**
   * A chunk of the reply arrived: restart the stall timer, and cancel a reply that keeps repeating itself. `text` is
   * the text or thinking that arrived, '' for a chunk with nothing to show, which still counts as progress. `args` is
   * tool-call argument text: it gets the stricter test of repeatsExactly, because a file the model writes may
   * legitimately say the same thing many times where prose would not. So may a table or a grid in the text.
   */
  progress(text: string, args = '') {
    this.lastProgress = Date.now();
    this.arm();
    this.streamed += text;
    this.args += args;
    if (this.streamed.length - this.checkedAt > 400) {
      this.checkedAt = this.streamed.length;
      if (saysItAgain(this.streamed)) this.trip('loop');
    }
    if (this.args.length - this.argsCheckedAt > 400) {
      this.argsCheckedAt = this.args.length;
      if (repeatsExactly(this.args)) this.trip('loop');
    }
  }

  /**
   * The server said it is alive and sent nothing of the reply: restart the stall timer, but wait no longer than
   * WAITING_STALLS stall limits after the last piece of the reply. With `forRoom` the request waits for its turn at the
   * server, which has a limit of its own (onceThereIsRoom): the model gets all of its time after that.
   */
  waiting(forRoom = false) {
    if (forRoom) return this.progress('');
    const limitSec = this.stallSec * WAITING_STALLS;
    // Not below 0: the clock may be past the limit (the Mac slept), and Node prints a warning for a negative wait.
    const left = Math.max(0, this.lastProgress + limitSec * 1000 - Date.now());
    if (left > this.stallSec * 1000) return this.arm();
    this.arm(left, () => {
      this.waitedSec = Math.round(limitSec * 10) / 10;
    });
  }

  /** The request ended (answered, failed or cancelled). */
  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  private trip(why: Trip) {
    this.tripped ??= why;
    this.cancel.abort();
  }

  private arm(ms = this.stallSec * 1000, onTimeout?: () => void) {
    if (this.stallSec <= 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      onTimeout?.();
      this.trip('timeout');
    }, ms);
  }
}

/**
 * Whether a reply keeps saying the same thing. Sentences that come back are a loop after about 1,000 characters
 * (isLooping). Blank table rows and grids of zeros come back just as often in an answer that is fine (#350), so a
 * stretch with hardly any words in it has to pass repeatsExactly, as a file does.
 */
function saysItAgain(text: string): boolean {
  return isWordy(text.slice(-200)) ? isLooping(text) : repeatsExactly(text) || comesBackThroughout(text);
}

/**
 * Whether the last 200 characters came back all through the last `run`, in each quarter of it: numbered blank rows
 * (`| 17 |   |   |`) never repeat exactly, but so long a stretch of them is a runaway too.
 */
function comesBackThroughout(text: string, run = 8000): boolean {
  if (text.length < run) return false;
  const tail = text.slice(-200);
  const quarter = run / 4;
  // The last quarter holds the tail itself.
  return [4, 3, 2].every((q) => text.slice(-q * quarter, -(q - 1) * quarter).includes(tail));
}

/**
 * Whether a stretch of text says something: at least two different words, and letters for 40% of it or more, not
 * counting markup tags and literal values. Repeated sentences, lists and lines of code measured 56% to 91%; blank
 * tables, records and forms 0% to 33%. A grid of `TBD` is all letters, but only one word.
 */
function isWordy(text: string): boolean {
  const said = text.replace(CUT_TAG, '').replace(TAGS, '').replace(LITERALS, '');
  const words = said.match(/\p{L}+/gu) ?? [];
  const letters = words.reduce((n, w) => n + w.length, 0);
  // The first and the last word may be halves of one.
  return letters >= text.length * 0.4 && new Set(words.slice(1, -1)).size > 1;
}

/** Markup tags, and one whose end hasn't arrived. `x < 3` is not one. */
const TAGS = /<\/?\p{L}[^<>]*(?:>|$)/gu;

/** What a grid or a record holds where nothing is filled in yet: a board of True and False says no more than one of 0. */
const LITERALS = /\b(?:true|false|null|none|nil|undefined|nan)\b/gi;

/** What is left of a tag at the start of a stretch cut out of the text. An arrow (`=>`, `->`) doesn't end one. */
const CUT_TAG = /^[^<>]*(?<![=-])>/;

/**
 * Whether the last `run` characters of `text` are one block of at most a quarter of that length, repeated exactly:
 * a tool call writing the same thing over and over. isLooping is too eager for file content: streamed as write_file
 * arguments, it tripped on 3 of about 1,300 text files in quail's own tree (pixel art whose blank rows repeat, JSON
 * records sharing long fields). This test tripped on none of those nor of 21,595 files under node_modules, even at
 * 2,000 characters; only degenerate data (a long all-zero table, identical records) repeats that exactly. At 8,000
 * characters, about 2,000 tokens, a runaway call is cut long before the 32,768-token decode cap.
 */
export function repeatsExactly(text: string, run = 8000): boolean {
  if (text.length < run) return false;
  return smallestPeriod(text.slice(-run)) * 4 <= run;
}

/** The length of the shortest block that `s` repeats (all of `s` when nothing repeats), by the KMP prefix function. */
function smallestPeriod(s: string): number {
  const prefix = new Int32Array(s.length);
  for (let i = 1, k = 0; i < s.length; i++) {
    while (k && s.charCodeAt(i) !== s.charCodeAt(k)) k = prefix[k - 1];
    if (s.charCodeAt(i) === s.charCodeAt(k)) k++;
    prefix[i] = k;
  }
  return s.length - prefix[s.length - 1];
}
