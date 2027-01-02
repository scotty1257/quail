import { RequestError } from '../connection';
import type { VoiceRequest } from './clip';
import { base64ToBytes, encodeWav, readWav } from './wav';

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

/**
 * voice.synthesize over the connection, as bytes. The engine refuses text whose speech would not fit one frame
 * (`tooLarge`): a long chunk at a slow `[voice] rate`, say. That text is asked for again in two halves, split at the
 * space nearest the middle, and the halves are joined into one WAV, so the answer is still heard whole.
 */
export function synthesizer(request: VoiceRequest): Synthesize {
  const make = async (text: string): Promise<Uint8Array> => {
    try {
      const reply = await request('voice.synthesize', { text });
      if (typeof reply.wav !== 'string') throw new Error('The server sent no speech.');
      return base64ToBytes(reply.wav);
    } catch (e) {
      const halves = e instanceof RequestError && e.code === 'tooLarge' ? splitInHalf(text) : undefined;
      if (!halves) throw e;
      return joinWavs(await make(halves[0]), await make(halves[1]));
    }
  };
  return make;
}

/** `text` cut at the space nearest its middle, or undefined when it is one word and can't be cut. */
function splitInHalf(text: string): [string, string] | undefined {
  const mid = text.length / 2;
  let best = -1;
  for (let i = text.indexOf(' '); i !== -1; i = text.indexOf(' ', i + 1)) {
    if (best === -1 || Math.abs(i - mid) < Math.abs(best - mid)) best = i;
  }
  if (best === -1) return undefined;
  const halves: [string, string] = [text.slice(0, best).trim(), text.slice(best + 1).trim()];
  return halves[0] && halves[1] ? halves : undefined;
}

/** Two WAVs of the same format, one after the other, as one WAV. */
function joinWavs(a: Uint8Array, b: Uint8Array): Uint8Array {
  const first = readWav(a);
  const second = readWav(b);
  const samples = new Int16Array(first.samples.length + second.samples.length);
  samples.set(first.samples);
  samples.set(second.samples, first.samples.length);
  return encodeWav(samples, first.rate);
}

/** The longest an answer waits for the phrase being played: a player that never says it is done can't hold it back. */
export const PHRASE_MAX_MS = 8000;

/**
 * Speaks chunks in order, pulling them from the engine one ahead: chunk N+1 is asked for when N starts playing, never
 * sooner, so a long answer costs the engine only what is heard, and stopping is just not asking again. stop() is
 * immediate: the sink goes quiet and a chunk still being made is thrown away when it comes. A newer speak() stops the
 * older one, but lets a short phrase (playPhrase) finish first. Pure apart from the sink, so the tests drive it with a fake engine and a fake sink.
 */
export class SpeechQueue {
  /** Counts speak() and stop() calls: a run that sees a later count has been replaced or stopped. */
  private run = 0;
  private speaking = false;
  /** The phrase that is playing, until it ends. */
  private phrase?: Promise<void>;

  constructor(
    private readonly synthesize: Synthesize,
    private readonly sink: SpeechSink,
    private readonly onSpeaking: (speaking: boolean) => void = () => {},
  ) {}

  get isSpeaking(): boolean {
    return this.speaking;
  }

  async speak(chunks: readonly string[], onError?: (e: Error) => void): Promise<SpeechOutcome> {
    const phrase = chunks.length > 0 ? this.phrase : undefined;
    if (phrase) this.run += 1;
    else this.stop();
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
      if (phrase) await this.phraseOver(phrase, run);
      if (run !== this.run) return 'stopped';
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

  /** Plays one phrase that is already made. It never cuts off what is being spoken: it is then not played. */
  async playPhrase(wav: Uint8Array): Promise<SpeechOutcome> {
    if (this.speaking) return 'stopped';
    const run = ++this.run;
    this.setSpeaking(true);
    let outcome: SpeechOutcome = 'done';
    const playing = this.sink.play(wav).catch(() => {
      outcome = 'failed';
    });
    this.phrase = playing;
    await playing;
    if (this.phrase === playing) this.phrase = undefined;
    if (run !== this.run) return 'stopped';
    this.setSpeaking(false);
    return outcome;
  }

  stop(): void {
    this.run += 1;
    this.phrase = undefined;
    this.sink.stop();
    this.setSpeaking(false);
  }

  /** Resolves when `phrase` has ended, or was cut off for taking longer than any phrase does. */
  private async phraseOver(phrase: Promise<void>, run: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (run === this.run) this.sink.stop();
        resolve();
      }, PHRASE_MAX_MS);
    });
    await Promise.race([phrase, tooLong]);
    clearTimeout(timer);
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
 * a tap or key, which the mic button and Talk switch are. stop() also holds for a WAV that is still being decoded, which
 * would otherwise start after it, into a mic that has just opened.
 */
export function audioSink(make: () => AudioOut = () => new AudioContext()): SpeechSink {
  let context: AudioOut | undefined;
  let source: AudioBufferSourceNode | undefined;
  let finish: (() => void) | undefined;
  /** Counts play() and stop() calls: a sound that sees a later count does not start. */
  let run = 0;
  const sound = async (wav: Uint8Array, mine: number): Promise<void> => {
    context ??= make();
    const out = context;
    await out.resume();
    if (mine !== run) return;
    const buffer = await out.decodeAudioData(wav.slice().buffer as ArrayBuffer);
    if (mine !== run) return;
    await new Promise<void>((resolve) => {
      const node = out.createBufferSource();
      node.buffer = buffer;
      node.connect(out.destination);
      source = node;
      node.onended = () => {
        if (source === node) source = undefined;
        resolve();
      };
      node.start();
    });
  };
  return {
    play(wav) {
      const stopped = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return Promise.race([sound(wav, ++run), stopped]);
    },
    stop() {
      run += 1;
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
