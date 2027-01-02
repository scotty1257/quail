import type { Synthesize } from './player';

/**
 * The speech of short phrases, kept so that one plays at once the next time. They are made one at a time, as the engine
 * makes speech in order: an answer then waits for one phrase at the most.
 */
export class PhraseStore {
  private made = new Map<string, Uint8Array>();
  private engine?: string;
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly synthesize: Synthesize) {}

  /**
   * Which start of the engine the phrases are for. Another one may have another voice (every voice setting takes effect
   * as the engine starts), so what was made before is forgotten, and what the old one never answered is waited for no
   * more.
   */
  forEngine(engine: string | undefined): void {
    if (engine === this.engine) return;
    this.engine = engine;
    this.made = new Map();
    this.last = Promise.resolve();
  }

  /** The speech for `text`, made now if need be: undefined when it is not `wanted` any more once its turn comes. */
  async get(text: string, wanted: () => boolean): Promise<Uint8Array | undefined> {
    return this.made.get(text) ?? this.make(text, wanted);
  }

  /** Makes the phrases that are missing for as long as they are `wanted`, and stops at the first that fails. */
  async warm(texts: readonly string[], wanted: () => boolean): Promise<void> {
    try {
      for (const text of texts) {
        if (!wanted()) return;
        await this.get(text, wanted);
      }
    } catch {
      // Tried again the next time Talk listens.
    }
  }

  private make(text: string, wanted: () => boolean): Promise<Uint8Array | undefined> {
    const making = this.last.then(async () => {
      // Kept now: an engine that starts meanwhile gets a new map, and this phrase does not go in it.
      const { made } = this;
      const ready = made.get(text);
      if (ready || !wanted()) return ready;
      const wav = await this.synthesize(text);
      made.set(text, wav);
      return wav;
    });
    this.last = making.catch(() => {});
    return making;
  }
}
