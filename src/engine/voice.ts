import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config';
import { shutdown as quailShutdown, type Shutdown } from '../shutdown';
import { guardAudioDir, releaseAudioDir, resolveTranscription, transcribe } from '../voice/dictate';
import { resolveSpeech, synthesize, warmSpeech, wavBytes } from '../voice/tts';
import type { ErrorCode } from './protocol/errors';
import type { VoiceRequest } from './protocol/frames';
import type { MethodResult } from './protocol/results';
import { MAX_FRAME_BYTES, VOICE_LIMITS } from './protocol/version';

/**
 * The session hub's speech in and out (protocol 1.5, capability `voice`): the owner's device records and plays, and
 * the engine transcribes with whisper.cpp and speaks with Caramel-2, both on the engine's machine. A clip arrives as base64
 * pieces into a private temp folder, belongs to the client that started it, and is removed when it is finished,
 * cancelled, left idle, or its client goes away.
 */

/** What the hub needs to hear and speak. The real one wraps whisper.cpp and Caramel-2; the tests pass fakes. */
export interface VoiceEngine {
  /** The words in a 16 kHz mono 16-bit WAV at `wav`. `signal` stops whisper. */
  transcribe(wav: string, signal: AbortSignal): Promise<string>;
  /** One chunk of text as a WAV file's bytes. `signal` stops it. */
  synthesize(text: string, signal: AbortSignal): Promise<Uint8Array>;
  /** Start loading the speech model, so the first sentence isn't slow. */
  warm(): void;
}

/**
 * The engine's voice, when both halves work with its config: whisper.cpp and a whisper model (no recorder: the
 * audio comes from the device), and the Caramel-2 model. Otherwise why not, in the words the terminal uses.
 */
export function resolveVoiceEngine(config: Config): { ok: true; engine: VoiceEngine } | { ok: false; why: string } {
  const heard = resolveTranscription(config.voice);
  if (!heard.ok) return { ok: false, why: heard.message };
  const said = resolveSpeech(config.voice);
  if (!said.ok) return { ok: false, why: said.message };
  return {
    ok: true,
    engine: {
      transcribe: (wav, signal) => transcribe(heard.plan, wav, signal),
      synthesize: async (text, signal) => {
        const speech = await synthesize(said.plan, text, { signal });
        return wavBytes(speech.pcm, speech.sampleRate);
      },
      warm: () => warmSpeech(said.plan),
    },
  };
}

const WAV_HEADER_BYTES = 44;

/**
 * The most bytes one clip may hold: VOICE_LIMITS.maxSeconds of 16 kHz 16-bit mono, its 44-byte header, and 1 KiB
 * for an encoder that adds a chunk of its own (LIST) or rounds up.
 */
export const MAX_CLIP_BYTES = WAV_HEADER_BYTES + VOICE_LIMITS.sampleRate * 2 * VOICE_LIMITS.maxSeconds + 1024;

/** A clip that gets no append for this long is dropped: a tab that closed mid-clip must not leave audio behind. */
export const CLIP_IDLE_MS = 2 * 60_000;

/** Clips one client may have open at once: one being recorded while the last is transcribed. */
export const MAX_OPEN_CLIPS = 2;

/** The longest base64 WAV a synthesize reply may carry: a frame, less room for the reply around it. */
const MAX_WAV_CHARS = MAX_FRAME_BYTES - 1024;

/** A voice request's answer, as a reply carries it. */
export type VoiceServed =
  | { ok: true; result: MethodResult<VoiceRequest['method']> }
  | { ok: false; error: { code: ErrorCode; message: string } };

interface Clip {
  id: string;
  /** The hub's id of the client that started it; no other client may touch it. */
  owner: number;
  dir: string;
  file: string;
  bytes: number;
  idle?: NodeJS.Timeout;
  /** Set once finish has taken the clip: aborting it stops the transcription. */
  finishing?: AbortController;
}

/**
 * Every client's clips and pending speech. Transcriptions run one at a time (whisper.cpp uses every core it is given);
 * speech is serialised by tts.ts. Security: a clip id is 128 random bits, and a clip answers only to the client that
 * started it, so another tab can neither read nor disturb it; an id that is not this client's is "no such clip".
 */
export class VoiceService {
  private readonly clips = new Map<string, Clip>();
  private readonly speaking = new Map<number, Set<AbortController>>();
  private transcriptions: Promise<unknown> = Promise.resolve();
  private readonly idleMs: number;
  private readonly shutdown: Shutdown;

  constructor(
    private readonly engine: VoiceEngine,
    o: { idleMs?: number; shutdown?: Shutdown } = {},
  ) {
    this.idleMs = o.idleMs ?? CLIP_IDLE_MS;
    this.shutdown = o.shutdown ?? quailShutdown;
  }

  /** Start loading the speech model. */
  warm(): void {
    try {
      this.engine.warm();
    } catch {
      // Warming is a head start only; the first synthesize loads the model if this could not.
    }
  }

  /** Serves one voice request from client `owner`. Never throws. */
  async serve(owner: number, frame: VoiceRequest): Promise<VoiceServed> {
    try {
      switch (frame.method) {
        case 'voice.transcribe.start':
          return this.start(owner);
        case 'voice.transcribe.append':
          return this.append(owner, frame.params.clipId, frame.params.data);
        case 'voice.transcribe.finish':
          return await this.finish(owner, frame.params.clipId);
        case 'voice.transcribe.cancel':
          return this.cancel(owner, frame.params.clipId);
        case 'voice.synthesize':
          return await this.speak(owner, frame.params.text);
      }
    } catch (e) {
      return refuse('unavailable', `The server could not do that: ${messageOf(e)}`);
    }
  }

  /** The client went away: its clips are dropped (a transcription is stopped) and its pending speech is stopped. */
  dropClient(owner: number): void {
    for (const clip of [...this.clips.values()]) if (clip.owner === owner) this.drop(clip);
    for (const speech of this.speaking.get(owner) ?? []) speech.abort();
    this.speaking.delete(owner);
  }

  /** The server is stopping: every clip is dropped and every pending speech stopped. */
  closeAll(): void {
    for (const owner of new Set([...[...this.clips.values()].map((c) => c.owner), ...this.speaking.keys()])) {
      this.dropClient(owner);
    }
  }

  private start(owner: number): VoiceServed {
    const open = [...this.clips.values()].filter((c) => c.owner === owner).length;
    if (open >= MAX_OPEN_CLIPS) {
      return refuse('busy', `${MAX_OPEN_CLIPS} voice clips are already open. Finish or cancel one, then start again.`);
    }
    const dir = mkdtempSync(join(tmpdir(), 'quail-clip-'));
    guardAudioDir(dir, this.shutdown);
    const file = join(dir, 'clip.wav');
    writeFileSync(file, '', { mode: 0o600 });
    const clip: Clip = { id: randomBytes(16).toString('hex'), owner, dir, file, bytes: 0 };
    this.clips.set(clip.id, clip);
    this.keepAlive(clip);
    return ok<'voice.transcribe.start'>({ clipId: clip.id });
  }

  private append(owner: number, clipId: string, data: string): VoiceServed {
    const clip = this.clipOf(owner, clipId);
    if (!clip) return NO_SUCH_CLIP;
    if (clip.finishing) return refuse('busy', 'That clip is being transcribed. Start a new one to say more.');
    if (data.length > VOICE_LIMITS.chunkChars) {
      return refuse(
        'tooLarge',
        `A piece of a clip is at most ${VOICE_LIMITS.chunkChars} characters. Send smaller ones.`,
      );
    }
    const bytes = Buffer.from(data, 'base64');
    if (clip.bytes + bytes.length > MAX_CLIP_BYTES) {
      this.drop(clip);
      return refuse(
        'tooLarge',
        `A clip holds at most ${VOICE_LIMITS.maxSeconds} seconds of audio, so this one was dropped. Record a shorter one.`,
      );
    }
    appendFileSync(clip.file, bytes);
    clip.bytes += bytes.length;
    this.keepAlive(clip);
    return ok<'voice.transcribe.append'>({});
  }

  private async finish(owner: number, clipId: string): Promise<VoiceServed> {
    const clip = this.clipOf(owner, clipId);
    if (!clip) return NO_SUCH_CLIP;
    if (clip.finishing) return refuse('busy', 'That clip is being transcribed already.');
    const controller = new AbortController();
    clip.finishing = controller;
    clearTimeout(clip.idle);
    try {
      const checked = checkClipWav(readFileSync(clip.file));
      if (!checked.ok) return refuse('invalid', checked.message);
      writeFileSync(clip.file, checked.wav);
      const text = await this.oneAtATime(() => {
        controller.signal.throwIfAborted();
        return this.engine.transcribe(clip.file, controller.signal);
      });
      if (controller.signal.aborted) return CANCELLED;
      return ok<'voice.transcribe.finish'>({ text });
    } catch (e) {
      if (controller.signal.aborted) return CANCELLED;
      return refuse('unavailable', `The clip could not be transcribed: ${messageOf(e)}`);
    } finally {
      this.drop(clip);
    }
  }

  private cancel(owner: number, clipId: string): VoiceServed {
    const clip = this.clipOf(owner, clipId);
    if (!clip) return NO_SUCH_CLIP;
    this.drop(clip);
    return ok<'voice.transcribe.cancel'>({});
  }

  private async speak(owner: number, text: string): Promise<VoiceServed> {
    if (text.length > VOICE_LIMITS.speechChars) {
      return refuse('tooLarge', `Send at most ${VOICE_LIMITS.speechChars} characters to speak at a time.`);
    }
    const controller = new AbortController();
    const mine = this.speaking.get(owner) ?? new Set();
    mine.add(controller);
    this.speaking.set(owner, mine);
    try {
      const wav = Buffer.from(await this.engine.synthesize(text, controller.signal)).toString('base64');
      if (controller.signal.aborted) return CANCELLED;
      if (wav.length > MAX_WAV_CHARS) {
        return refuse('tooLarge', 'That text makes more speech than one frame holds. Send a shorter piece.');
      }
      return ok<'voice.synthesize'>({ wav });
    } catch (e) {
      if (controller.signal.aborted) return CANCELLED;
      return refuse('unavailable', `The speech could not be made: ${messageOf(e)}`);
    } finally {
      mine.delete(controller);
      if (mine.size === 0 && this.speaking.get(owner) === mine) this.speaking.delete(owner);
    }
  }

  /** The clip with this id, only if `owner` started it. */
  private clipOf(owner: number, clipId: string): Clip | undefined {
    const clip = this.clips.get(clipId);
    return clip?.owner === owner ? clip : undefined;
  }

  /** (Re)starts the clip's idle timer. */
  private keepAlive(clip: Clip): void {
    clearTimeout(clip.idle);
    clip.idle = setTimeout(() => this.drop(clip), this.idleMs);
    clip.idle.unref();
  }

  /** Forgets a clip, stops its transcription and removes its audio. */
  private drop(clip: Clip): void {
    clearTimeout(clip.idle);
    clip.finishing?.abort();
    if (this.clips.get(clip.id) === clip) this.clips.delete(clip.id);
    releaseAudioDir(clip.dir);
  }

  /** Runs transcriptions one after another, whatever their clients. */
  private oneAtATime<T>(run: () => Promise<T>): Promise<T> {
    const result = this.transcriptions.then(run, run);
    this.transcriptions = result.catch(() => {});
    return result;
  }
}

const NOT_WAV = 'The clip is not a 16 kHz mono 16-bit WAV. Record it again.';

/**
 * Checks a finished clip is a 16 kHz mono 16-bit PCM WAV and gives it back with true sizes. A streamed clip's header
 * could not know its length, so its RIFF and data sizes are 0xFFFFFFFF (protocol 1.5): the data is then what arrived,
 * cut to whole samples, and the header is rewritten to say so, so whisper.cpp reads exactly the audio that came.
 */
export function checkClipWav(buf: Buffer): { ok: true; wav: Buffer } | { ok: false; message: string } {
  const no = { ok: false as const, message: NOT_WAV };
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return no;
  let format = false;
  for (let at = 12; at + 8 <= buf.length; ) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'data') {
      if (!format) return no;
      const arrived = (buf.length - body) & ~1;
      const length = size > arrived ? arrived : size & ~1;
      if (length === 0) return { ok: false, message: 'The clip holds no audio. Record it again.' };
      const wav = Buffer.from(buf.subarray(0, body + length));
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt32LE(length, at + 4);
      return { ok: true, wav };
    }
    if (size > buf.length - body) return no;
    if (id === 'fmt ') {
      if (size < 16) return no;
      const pcm = buf.readUInt16LE(body) === 1;
      const mono = buf.readUInt16LE(body + 2) === 1;
      const rate = buf.readUInt32LE(body + 4) === VOICE_LIMITS.sampleRate;
      const bits = buf.readUInt16LE(body + 14) === 16;
      if (!(pcm && mono && rate && bits)) return no;
      format = true;
    }
    at = body + size + (size & 1);
  }
  return no;
}

const NO_SUCH_CLIP: VoiceServed = {
  ok: false,
  error: { code: 'notFound', message: 'No voice clip has that id. Start a new one.' },
};

const CANCELLED: VoiceServed = { ok: false, error: { code: 'cancelled', message: 'The voice request was cancelled.' } };

function refuse(code: ErrorCode, message: string): VoiceServed {
  return { ok: false, error: { code, message } };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** An ok reply to the voice method named as M, checked against its declared result; every call names M. */
function ok<M extends VoiceRequest['method'] = never>(result: NoInfer<MethodResult<M>>): VoiceServed {
  return { ok: true, result };
}
