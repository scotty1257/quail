import { VOICE_LIMITS } from '../../../src/desktop/protocol/version';
import type { Connection } from '../connection';
import { bytesToBase64, floatToInt16, pcmBytes, wavHeader } from './wav';

/** The part of the connection voice uses: requests only, so a test hands it a fake engine. */
export type VoiceRequest = Pick<Connection, 'request'>['request'];

/** The most raw bytes one append carries: whole base64 groups of three, within the frame's limit. */
export const APPEND_BYTES = Math.floor(VOICE_LIMITS.chunkChars / 4) * 3;

/** A clip shorter than this is a tap on the button, not speech: it is cancelled and gives no words. */
const MIN_CLIP_MS = 250;

export interface ClipOptions {
  request: VoiceRequest;
  /** How much audio waits before it is sent: sending as it goes means finish has little left to send. */
  appendEveryMs?: number;
  /** The most audio a clip holds; past it, push answers 'full' and drops the rest. */
  maxSeconds?: number;
  /** The most raw bytes in one append (APPEND_BYTES); the tests make it small. */
  appendBytes?: number;
}

/**
 * One clip on its way to the engine: voice.transcribe.start, then appends of the 16 kHz WAV every ~2 s while it is
 * recorded (the header first, with its sizes marked unknown since the length is not known yet), then finish, which
 * sends what is left and answers the words. Requests go one after another in order; the first failure is kept and
 * finish rejects with it. Samples come in at 16 kHz as floats (the resampler's output).
 */
export class ClipUploader {
  private readonly o: Required<ClipOptions>;
  private readonly clipId: Promise<string>;
  /** The appends, one after another. */
  private chain: Promise<void>;
  private failure?: Error;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;
  private samples = 0;
  private headerSent = false;
  private closed = false;

  constructor(o: ClipOptions) {
    this.o = { appendEveryMs: 2000, maxSeconds: VOICE_LIMITS.maxSeconds, appendBytes: APPEND_BYTES, ...o };
    this.clipId = this.o.request('voice.transcribe.start', {}).then((r) => {
      if (typeof r.clipId !== 'string' || r.clipId === '') throw new Error('The server did not start a clip.');
      return r.clipId;
    });
    this.chain = this.clipId.then(
      () => {},
      (e: Error) => {
        this.failure ??= e;
      },
    );
  }

  /** Seconds of audio taken so far. */
  get seconds(): number {
    return this.samples / VOICE_LIMITS.sampleRate;
  }

  /** Adds 16 kHz samples. 'full' once the clip holds maxSeconds: the caller stops and finishes. */
  push(samples: Float32Array): 'ok' | 'full' {
    if (this.closed) return 'full';
    const room = this.o.maxSeconds * VOICE_LIMITS.sampleRate - this.samples;
    const taken = samples.length > room ? samples.subarray(0, Math.max(0, room)) : samples;
    if (taken.length) {
      this.pending.push(floatToInt16(taken));
      this.pendingSamples += taken.length;
      this.samples += taken.length;
    }
    if (this.pendingSamples >= (this.o.appendEveryMs / 1000) * VOICE_LIMITS.sampleRate) this.flush();
    return this.samples >= this.o.maxSeconds * VOICE_LIMITS.sampleRate ? 'full' : 'ok';
  }

  /**
   * Sends the rest and asks for the words. A clip too short to hold speech is cancelled and gives ''. Rejects with the
   * first request that failed.
   */
  async finish(): Promise<string> {
    if (this.closed) throw new Error('This clip is already finished.');
    if ((this.samples / VOICE_LIMITS.sampleRate) * 1000 < MIN_CLIP_MS) {
      await this.cancel();
      return '';
    }
    this.flush();
    this.closed = true;
    await this.chain;
    if (this.failure) throw this.failure;
    const reply = await this.o.request('voice.transcribe.finish', { clipId: await this.clipId });
    return typeof reply.text === 'string' ? reply.text.trim() : '';
  }

  /** Drops the clip: nothing more is sent, and the engine is told to forget it. Never rejects. */
  async cancel(): Promise<void> {
    this.closed = true;
    this.pending = [];
    this.pendingSamples = 0;
    const clipId = await this.clipId.catch(() => undefined);
    if (clipId) await this.o.request('voice.transcribe.cancel', { clipId }).catch(() => {});
  }

  /** Queues what is waiting as appends, in pieces that fit one request. */
  private flush(): void {
    if (this.closed) return;
    const pcm = new Int16Array(this.pendingSamples);
    let at = 0;
    for (const part of this.pending) {
      pcm.set(part, at);
      at += part.length;
    }
    this.pending = [];
    this.pendingSamples = 0;
    const body = pcmBytes(pcm);
    const bytes = this.headerSent ? body : concat(wavHeader(VOICE_LIMITS.sampleRate), body);
    this.headerSent = true;
    for (let i = 0; i < bytes.length; i += this.o.appendBytes) {
      const data = bytesToBase64(bytes.subarray(i, i + this.o.appendBytes));
      this.chain = this.chain.then(async () => {
        if (this.failure) return;
        try {
          await this.o.request('voice.transcribe.append', { clipId: await this.clipId, data });
        } catch (e) {
          this.failure = e as Error;
        }
      });
    }
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
