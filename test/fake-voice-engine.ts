import { decodeFrame, VOICE_LIMITS } from '../src/desktop/protocol';
import { RequestError } from '../web/src/connection';
import { base64ToBytes, bytesToBase64, encodeWav, readWav } from '../web/src/voice/wav';

/**
 * The engine's side of the voice methods (protocol 1.5), as the browser client sees it: every request is checked
 * against the protocol's own schemas (decodeFrame), clips are kept per id and read back as WAV on finish, and
 * synthesize answers a 24 kHz WAV whose length follows the text. Until the engine serves voice, the client's tests run
 * against this.
 */
export class FakeVoiceEngine {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  readonly clips = new Map<string, Uint8Array[]>();
  /** The last finished clip, as read back. */
  lastClip?: ReturnType<typeof readWav>;
  /** What finish answers. */
  transcript = 'hello quail';
  /** Methods that fail with `unavailable`, and synthesize texts that do. */
  failing = new Set<string>();
  /** Synthesize waits for release() when held, so a test can see what is asked for while a chunk plays. */
  hold = false;
  /** When set, synthesize refuses longer text as tooLarge, as the engine does when its WAV would not fit a frame. */
  maxSpeechChars?: number;
  private waiting: (() => void)[] = [];
  private nextClip = 0;

  request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method, params }));
    if (!decoded.ok) throw new RequestError('invalid', decoded.message);
    this.calls.push({ method, params });
    if (this.failing.has(method)) throw new RequestError('unavailable', `${method} failed.`);
    switch (method) {
      case 'voice.transcribe.start': {
        const clipId = `c${++this.nextClip}`;
        this.clips.set(clipId, []);
        return { clipId };
      }
      case 'voice.transcribe.append': {
        const clip = this.clip(params.clipId);
        clip.push(base64ToBytes(params.data as string));
        const bytes = clip.reduce((n, b) => n + b.length, 0);
        if (bytes - 44 > VOICE_LIMITS.maxSeconds * VOICE_LIMITS.sampleRate * 2) {
          throw new RequestError('tooLarge', 'The clip is longer than a minute.');
        }
        return {};
      }
      case 'voice.transcribe.finish': {
        const parts = this.clip(params.clipId);
        this.clips.delete(params.clipId as string);
        const all = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
        let at = 0;
        for (const p of parts) {
          all.set(p, at);
          at += p.length;
        }
        this.lastClip = readWav(all);
        return { text: this.transcript };
      }
      case 'voice.transcribe.cancel':
        this.clips.delete(params.clipId as string);
        return {};
      case 'voice.synthesize': {
        if (this.hold) await new Promise<void>((resolve) => this.waiting.push(resolve));
        if (this.failing.has(params.text as string)) throw new RequestError('unavailable', 'Speech failed.');
        if (this.maxSpeechChars !== undefined && (params.text as string).length > this.maxSpeechChars) {
          throw new RequestError('tooLarge', 'That text makes more speech than one frame holds.');
        }
        return { wav: bytesToBase64(encodeWav(new Int16Array((params.text as string).length * 10), 24_000)) };
      }
      default:
        throw new RequestError('invalid', `The fake engine does not serve ${method}.`);
    }
  };

  /** Lets every held synthesize answer. */
  release(): void {
    for (const fn of this.waiting.splice(0)) fn();
  }

  /** The methods called, in order. */
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }

  private clip(id: unknown): Uint8Array[] {
    const clip = this.clips.get(id as string);
    if (!clip) throw new RequestError('notFound', 'There is no clip with that id.');
    return clip;
  }
}
