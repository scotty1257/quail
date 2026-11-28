import type { TelemetryRecord } from '../telemetry';
import { isLooping } from './think';

/** Why the watchdog cut a request short. */
export type Trip = NonNullable<TelemetryRecord['watchdog']>;

/**
 * One model request's watchdog. Its stall timer restarts with every streamed chunk, so a long but healthy generation
 * is never cut off while a server that stops answering is; the streamed text is also checked for a runaway loop.
 * Pass `signal` (the caller's signal combined with the watchdog's) to the request, and call `stop` when it ends.
 */
export class Watchdog {
  readonly signal: AbortSignal;
  /** Why the request was cut short, once it was. The decode cap is set by the caller: the server ends that request. */
  tripped?: Trip;
  private readonly cancel = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private streamed = '';
  private checkedAt = 0;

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
   * '' for a chunk with nothing to show (a tool call's arguments streaming in), which still counts as progress.
   */
  progress(text: string) {
    this.arm();
    this.streamed += text;
    if (this.streamed.length - this.checkedAt <= 400) return;
    this.checkedAt = this.streamed.length;
    if (isLooping(this.streamed)) this.trip('loop');
  }

  /** The request ended (answered, failed or cancelled). */
  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  private trip(why: Trip) {
    this.tripped ??= why;
    this.cancel.abort();
  }

  private arm() {
    if (this.stallSec <= 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.trip('timeout'), this.stallSec * 1000);
  }
}
