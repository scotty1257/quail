import { nextDueAt, PROGRESS_IDLE, type ProgressEvent, type ProgressState, progressStep } from './progress';

/** A phrase that could not start within this long is not said: by then it is no longer about what quail does. */
export const LATEST_START_MS = 4000;

/** Says one phrase, if `wanted` still holds once it is ready to play; resolves when it is over, however it went. */
export type SayPhrase = (text: string, wanted: () => boolean) => Promise<unknown>;

/**
 * Runs the progress phrases: keeps progressStep's state, the one timer it needs, and has its phrases said. It never
 * cuts a phrase that is playing; Talk does that as it leaves `thinking` (talkStep). No timer is left once it is paused.
 */
export class ProgressVoice {
  private state: ProgressState = PROGRESS_IDLE;
  private timer?: ReturnType<typeof setTimeout>;
  /** Counts phrases and what calls them off, so a phrase that is ready late is not said, and its end is not heard. */
  private run = 0;

  constructor(private readonly sayPhrase: SayPhrase) {}

  dispatch(event: ProgressEvent): void {
    if (event.type === 'begin' || event.type === 'pause' || event.type === 'silence') this.run += 1;
    const { state, say } = progressStep(this.state, event);
    this.state = state;
    if (say !== undefined) this.say(say);
    this.plan();
  }

  private say(text: string): void {
    const mine = ++this.run;
    const latest = Date.now() + LATEST_START_MS;
    const over = () => {
      if (mine === this.run) this.dispatch({ type: 'ended', now: Date.now() });
    };
    // A phrase that can't be made is no news for the owner.
    this.sayPhrase(text, () => mine === this.run && Date.now() <= latest).then(over, over);
  }

  private plan(): void {
    clearTimeout(this.timer);
    const due = nextDueAt(this.state);
    if (due === undefined) return;
    this.timer = setTimeout(() => this.dispatch({ type: 'tick', now: Date.now() }), Math.max(0, due - Date.now()));
  }
}
