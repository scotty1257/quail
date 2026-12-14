import type { VoiceRequest } from './clip';
import { base64ToBytes } from './wav';

/** Where speech is heard: plays one WAV and resolves when it has finished or was stopped. */
export interface SpeechSink {
  play(wav: Uint8Array): Promise<void>;
  /** Stops what is playing at once; its play() resolves. */
  stop(): void;
}

/** Makes one chunk of speech: voice.synthesize, as WAV bytes. */
export type Synthesize = (text: string) => Promise<Uint8Array>;

/** How speaking a list of chunks ended. */
export type SpeechOutcome = 'done' | 'stopped' | 'failed';

/** voice.synthesize over the connection, as bytes. */
export function synthesizer(request: VoiceRequest): Synthesize {
  return async (text) => {
    const reply = await request('voice.synthesize', { text });
    if (typeof reply.wav !== 'string') throw new Error('The server sent no speech.');
    return base64ToBytes(reply.wav);
  };
}

/**
 * Speaks chunks in order, pulling them from the engine one ahead: chunk N+1 is asked for when N starts playing, never
 * sooner, so a long answer costs the engine only what is heard, and stopping is just not asking again. stop() is
 * immediate: the sink goes quiet and a chunk still being made is thrown away when it comes. A newer speak() stops the
 * older one. Pure apart from the sink, so the tests drive it with a fake engine and a fake sink.
 */
export class SpeechQueue {
  /** Counts speak() and stop() calls: a run that sees a later count has been replaced or stopped. */
  private run = 0;
  private speaking = false;

  constructor(
    private readonly synthesize: Synthesize,
    private readonly sink: SpeechSink,
    private readonly onSpeaking: (speaking: boolean) => void = () => {},
  ) {}

  get isSpeaking(): boolean {
    return this.speaking;
  }

  async speak(chunks: readonly string[], onError?: (e: Error) => void): Promise<SpeechOutcome> {
    this.stop();
    const run = this.run;
    if (chunks.length === 0) return 'done';
    this.setSpeaking(true);
    const fetch = (i: number) => {
      const made = this.synthesize(chunks[i]);
      // A chunk fetched ahead and then dropped (stop) must not surface as an unhandled rejection.
      made.catch(() => {});
      return made;
    };
    let next: Promise<Uint8Array> | undefined = fetch(0);
    try {
      for (let i = 0; next; i++) {
        const wav = await next;
        if (run !== this.run) return 'stopped';
        next = i + 1 < chunks.length ? fetch(i + 1) : undefined;
        await this.sink.play(wav);
        if (run !== this.run) return 'stopped';
      }
      return 'done';
    } catch (e) {
      if (run !== this.run) return 'stopped';
      onError?.(e as Error);
      return 'failed';
    } finally {
      if (run === this.run) this.setSpeaking(false);
    }
  }

  stop(): void {
    this.run += 1;
    this.sink.stop();
    this.setSpeaking(false);
  }

  private setSpeaking(speaking: boolean): void {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    this.onSpeaking(speaking);
  }
}

/** The browser's AudioContext, the part the sink uses. */
interface AudioOut {
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
  createBufferSource(): AudioBufferSourceNode;
  resume(): Promise<void>;
  readonly destination: AudioDestinationNode;
}

/**
 * A sink on an AudioContext. The WAV is decoded from its bytes (decodeAudioData), so no blob: URL or media element is
 * involved and the page's CSP needs no media-src. The context is made on first use; browsers let it start only after
 * a tap or key, which the mic button and Talk switch are.
 */
export function audioSink(make: () => AudioOut = () => new AudioContext()): SpeechSink {
  let context: AudioOut | undefined;
  let source: AudioBufferSourceNode | undefined;
  let finish: (() => void) | undefined;
  return {
    async play(wav) {
      context ??= make();
      await context.resume();
      const buffer = await context.decodeAudioData(wav.slice().buffer as ArrayBuffer);
      await new Promise<void>((resolve) => {
        const node = context?.createBufferSource();
        if (!node || !context) return resolve();
        node.buffer = buffer;
        node.connect(context.destination);
        source = node;
        finish = resolve;
        node.onended = () => {
          if (source === node) source = undefined;
          resolve();
        };
        node.start();
      });
    },
    stop() {
      try {
        source?.stop();
      } catch {
        // Not started or already ended.
      }
      source = undefined;
      finish?.();
      finish = undefined;
    },
  };
}
