import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/desktop/channel';
import { SessionHub } from '../src/desktop/hub';
import type { Frame } from '../src/desktop/protocol/frames';
import { PROTOCOL, VOICE_LIMITS } from '../src/desktop/protocol/version';
import { CLIP_IDLE_MS, checkClipWav, MAX_CLIP_BYTES, type VoiceEngine } from '../src/desktop/voice';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;

let temp = '';
let root = '';
let hub: SessionHub;
let nextRequest = 0;

/** A fake whisper and Kokoro that record what they were asked, and can be held until a test lets them go. */
function fakeEngine() {
  const heard: { wav: string; bytes: Buffer; signal: AbortSignal }[] = [];
  const said: { text: string; signal: AbortSignal }[] = [];
  let running = 0;
  const state = { warmed: 0, mostAtOnce: 0, hold: false, fail: '' };
  const waiting: (() => void)[] = [];
  /** Settles when the test lets held calls go, or rejects when the call's signal aborts. */
  const held = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (!state.hold) return resolve();
      waiting.push(resolve);
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  const engine: VoiceEngine = {
    transcribe: async (wav, signal) => {
      heard.push({ wav, bytes: readFileSync(wav), signal });
      running += 1;
      state.mostAtOnce = Math.max(state.mostAtOnce, running);
      try {
        await held(signal);
        if (state.fail) throw new Error(state.fail);
        return `heard ${heard.length}`;
      } finally {
        running -= 1;
      }
    },
    synthesize: async (text, signal) => {
      said.push({ text, signal });
      await held(signal);
      return new Uint8Array(Buffer.from(`RIFF:${text}`));
    },
    warm: () => {
      state.warmed += 1;
    },
  };
  const release = () => {
    for (const go of waiting.splice(0)) go();
  };
  return { engine, heard, said, state, release };
}

let fake = fakeEngine();

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'quail-voice-hub-')));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-voice-root-')));
  // os.tmpdir() reads TMPDIR when called: each test's clips land where it can list them.
  vi.stubEnv('TMPDIR', temp);
  fake = fakeEngine();
  hub = new SessionHub({ config: structuredClone(DEFAULTS) as Config, roots: [root], voice: fake.engine });
});
afterEach(async () => {
  await hub.closeAll();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** The clip folders in this test's temp folder. */
const clipDirs = () => readdirSync(temp).filter((d) => d.startsWith('quail-clip-'));

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  /** Sends a request without waiting for its reply (handle settles only when the reply has gone). */
  function start(method: string, params: Record<string, unknown>) {
    nextRequest += 1;
    const frame = { kind: 'request', requestId: `r${nextRequest}`, method, params } as RequestFrame;
    const done = conn.handle(frame).then(() => {
      const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
      if (!reply) throw new Error(`no reply for ${method}`);
      return reply;
    });
    return done;
  }
  const call = (method: string, params: Record<string, unknown>) => start(method, params);
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }
  const refusal = async (method: string, params: Record<string, unknown>) => {
    const reply = await call(method, params);
    return reply.ok ? undefined : reply.error;
  };
  return { conn, frames, call, result, refusal, start };
}

/** A 16-bit WAV's header as a browser streams it: the sizes are 0xFFFFFFFF, since it can't know them yet. */
function wavHeader(o: { rate?: number; channels?: number; bits?: number; format?: number } = {}): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(0xffffffff, 4);
  h.write('WAVEfmt ', 8, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(o.format ?? 1, 20);
  h.writeUInt16LE(o.channels ?? 1, 22);
  h.writeUInt32LE(o.rate ?? 16_000, 24);
  h.writeUInt32LE((o.rate ?? 16_000) * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(o.bits ?? 16, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(0xffffffff, 40);
  return h;
}

/** `seconds` of a quiet tone at 16 kHz. */
const samples = (seconds: number) => Buffer.alloc(Math.round(seconds * 16_000) * 2, 1);

const b64 = (b: Buffer) => b.toString('base64');

/** Starts a clip and sends `wav` in pieces of at most 384 KiB (512 KiB of base64). */
async function sendClip(c: ReturnType<typeof client>, wav: Buffer): Promise<string> {
  const { clipId } = (await c.result('voice.transcribe.start', {})) as { clipId: string };
  for (let at = 0; at < wav.length; at += 384 * 1024) {
    await c.result('voice.transcribe.append', { clipId, data: b64(wav.subarray(at, at + 384 * 1024)) });
  }
  return clipId;
}

/** Waits until `ready` holds, giving promises and the event loop a turn between looks. */
async function until(ready: () => boolean, what: string) {
  for (let i = 0; i < 500; i++) {
    if (ready()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('voice capability', () => {
  it('is offered when the hub has a voice, and warms the speech model as a client attaches', () => {
    expect(hub.capabilities()).toContain('voice');
    expect(fake.state.warmed).toBe(0);
    client();
    expect(fake.state.warmed).toBe(1);
  });

  it('is left out, and voice.* refused as unavailable, when the hub has none', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: structuredClone(DEFAULTS) as Config, roots: [root], voice: false });
    expect(hub.capabilities()).not.toContain('voice');
    expect(hub.capabilities()).toContain('hub');
    const c = client();
    expect((await c.refusal('voice.transcribe.start', {}))?.code).toBe('unavailable');
    expect((await c.refusal('voice.synthesize', { text: 'hi' }))?.code).toBe('unavailable');
    expect(clipDirs()).toEqual([]);
  });

  it('is left out when whisper.cpp or the models are missing (the real lookup)', async () => {
    await hub.closeAll();
    vi.stubEnv('PATH', '/nonexistent');
    hub = new SessionHub({ config: structuredClone(DEFAULTS) as Config, roots: [root] });
    expect(hub.capabilities()).not.toContain('voice');
    expect(hub.voiceOff()).toMatch(/whisper\.cpp/);
  });

  /** A FramePort over memory, for the ready frame and the sign-in check. */
  function port() {
    const posted: Record<string, unknown>[] = [];
    let onMessage: (text: string) => void = () => {};
    const state = { closed: '' };
    const p: FramePort = {
      post: (text) => posted.push(JSON.parse(text)),
      onMessage: (fn) => {
        onMessage = fn;
      },
      onClose: () => {},
      close: (reason) => {
        state.closed = reason ?? 'closed';
      },
    };
    const hello = {
      kind: 'hello',
      protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
      client: { name: 't', version: '0' },
      requires: [],
    };
    return { p, posted, state, send: (f: unknown) => onMessage(JSON.stringify(f)), hello };
  }

  it("puts the hub's capabilities in the ready frame, voice included", () => {
    const m = port();
    serveChannel(m.p, hub, { operator: false });
    m.send(m.hello);
    const ready = m.posted.find((f) => f.kind === 'ready') as { capabilities: string[] };
    expect(ready.capabilities).toContain('voice');
  });

  it('serves voice to a signed-in browser as it serves turns, and to nobody once signed out', async () => {
    let signedIn = true;
    const m = port();
    serveChannel(m.p, hub, { operator: false, signedIn: () => signedIn });
    m.send(m.hello);
    m.send({ kind: 'request', requestId: 'a', method: 'voice.synthesize', params: { text: 'hello' } });
    await until(() => m.posted.some((f) => f.requestId === 'a'), 'the reply');
    expect(m.posted.find((f) => f.requestId === 'a')).toMatchObject({ ok: true });
    signedIn = false;
    m.send({ kind: 'request', requestId: 'b', method: 'voice.synthesize', params: { text: 'hello again' } });
    expect(m.state.closed).toBe('Signed out.');
    expect(fake.said.map((s) => s.text)).toEqual(['hello']);
  });

  it('refuses an append bigger than the protocol allows before the hub sees it', async () => {
    const m = port();
    serveChannel(m.p, hub, { operator: false });
    m.send(m.hello);
    const data = 'A'.repeat(VOICE_LIMITS.chunkChars + 4);
    m.send({ kind: 'request', requestId: 'big', method: 'voice.transcribe.append', params: { clipId: 'x', data } });
    await until(() => m.posted.some((f) => f.requestId === 'big'), 'the reply');
    expect(m.posted.find((f) => f.requestId === 'big')).toMatchObject({ ok: false });
  });
});

describe('transcription', () => {
  it('takes a streamed clip in pieces, hands whisper a WAV with true sizes, answers the text and removes the clip', async () => {
    const c = client();
    const audio = samples(1.5);
    const clipId = await sendClip(c, Buffer.concat([wavHeader(), audio]));
    expect(clipDirs()).toHaveLength(1);
    expect(await c.result('voice.transcribe.finish', { clipId })).toEqual({ text: 'heard 1' });
    const wav = fake.heard[0].bytes;
    expect(wav.length).toBe(44 + audio.length);
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(40)).toBe(audio.length);
    expect(existsSync(dirname(fake.heard[0].wav))).toBe(false);
    expect(clipDirs()).toEqual([]);
    expect((await c.refusal('voice.transcribe.finish', { clipId }))?.code).toBe('notFound');
  });

  it("refuses an unknown clip, and another client's clip as if it did not exist", async () => {
    const a = client();
    const b = client();
    expect((await a.refusal('voice.transcribe.append', { clipId: 'nope', data: 'AAAA' }))?.code).toBe('notFound');
    const clipId = await sendClip(a, wavHeader());
    expect((await b.refusal('voice.transcribe.append', { clipId, data: 'AAAA' }))?.code).toBe('notFound');
    expect((await b.refusal('voice.transcribe.finish', { clipId }))?.code).toBe('notFound');
    expect((await b.refusal('voice.transcribe.cancel', { clipId }))?.code).toBe('notFound');
    // Still a's, untouched.
    await a.result('voice.transcribe.append', { clipId, data: b64(samples(0.1)) });
    expect(await a.result('voice.transcribe.finish', { clipId })).toEqual({ text: 'heard 1' });
  });

  it('refuses a piece over the limit even if it got past the schema', async () => {
    const c = client();
    const { clipId } = (await c.result('voice.transcribe.start', {})) as { clipId: string };
    const data = 'A'.repeat(VOICE_LIMITS.chunkChars + 4);
    expect((await c.refusal('voice.transcribe.append', { clipId, data }))?.code).toBe('tooLarge');
  });

  it('drops a clip that goes past 60 seconds of audio', async () => {
    const c = client();
    const clipId = await sendClip(c, Buffer.concat([wavHeader(), samples(59.5)]));
    const over = await c.refusal('voice.transcribe.append', { clipId, data: b64(samples(1)) });
    expect(over?.code).toBe('tooLarge');
    expect(over?.message).toContain('60 seconds');
    expect(clipDirs()).toEqual([]);
    expect((await c.refusal('voice.transcribe.finish', { clipId }))?.code).toBe('notFound');
  });

  it('takes exactly 60 seconds', async () => {
    const c = client();
    const clipId = await sendClip(c, Buffer.concat([wavHeader(), samples(60)]));
    expect(MAX_CLIP_BYTES).toBeGreaterThanOrEqual(44 + samples(60).length);
    expect(await c.result('voice.transcribe.finish', { clipId })).toEqual({ text: 'heard 1' });
  });

  it('lets a client have two clips open, not three', async () => {
    const a = client();
    await a.result('voice.transcribe.start', {});
    await a.result('voice.transcribe.start', {});
    expect((await a.refusal('voice.transcribe.start', {}))?.code).toBe('busy');
    // Another client has its own two.
    await client().result('voice.transcribe.start', {});
  });

  it.each([
    ['not a WAV', Buffer.concat([Buffer.from('ID3 not a wav at all, just bytes'), samples(0.1)])],
    ['44.1 kHz', Buffer.concat([wavHeader({ rate: 44_100 }), samples(0.1)])],
    ['stereo', Buffer.concat([wavHeader({ channels: 2 }), samples(0.1)])],
    ['8-bit', Buffer.concat([wavHeader({ bits: 8 }), samples(0.1)])],
    ['float', Buffer.concat([wavHeader({ format: 3 }), samples(0.1)])],
  ])('refuses a clip that is %s, without running whisper', async (_, wav) => {
    const c = client();
    const clipId = await sendClip(c, wav);
    const refused = await c.refusal('voice.transcribe.finish', { clipId });
    expect(refused).toEqual({ code: 'invalid', message: 'The clip is not a 16 kHz mono 16-bit WAV. Record it again.' });
    expect(fake.heard).toEqual([]);
    expect(clipDirs()).toEqual([]);
  });

  it('refuses a clip with no audio after its header', async () => {
    const c = client();
    const clipId = await sendClip(c, wavHeader());
    expect((await c.refusal('voice.transcribe.finish', { clipId }))?.message).toMatch(/no audio/);
  });

  it('says when whisper fails, and still removes the clip', async () => {
    fake.state.fail = 'whisper.cpp failed: bad model';
    const c = client();
    const clipId = await sendClip(c, Buffer.concat([wavHeader(), samples(0.5)]));
    const refused = await c.refusal('voice.transcribe.finish', { clipId });
    expect(refused?.code).toBe('unavailable');
    expect(refused?.message).toContain('bad model');
    expect(clipDirs()).toEqual([]);
  });

  it('cancel drops a clip, and stops one being transcribed', async () => {
    const c = client();
    const idle = await sendClip(c, wavHeader());
    expect(await c.result('voice.transcribe.cancel', { clipId: idle })).toEqual({});
    expect(clipDirs()).toEqual([]);
    fake.state.hold = true;
    const clipId = await sendClip(c, Buffer.concat([wavHeader(), samples(0.5)]));
    const finishing = c.start('voice.transcribe.finish', { clipId });
    await until(() => fake.heard.length === 1, 'whisper to start');
    await c.result('voice.transcribe.cancel', { clipId });
    expect(fake.heard[0].signal.aborted).toBe(true);
    expect((await finishing).ok === false && (await finishing)).toMatchObject({ error: { code: 'cancelled' } });
    expect(clipDirs()).toEqual([]);
  });

  it('runs one transcription at a time, the rest waiting their turn', async () => {
    fake.state.hold = true;
    const a = client();
    const b = client();
    const clip = Buffer.concat([wavHeader(), samples(0.5)]);
    const first = a.start('voice.transcribe.finish', { clipId: await sendClip(a, clip) });
    const second = b.start('voice.transcribe.finish', { clipId: await sendClip(b, clip) });
    await until(() => fake.heard.length === 1, 'whisper to start');
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.heard).toHaveLength(1);
    fake.release();
    await first;
    await until(() => fake.heard.length === 2, 'the second clip');
    fake.release();
    expect((await second).ok).toBe(true);
    expect(fake.state.mostAtOnce).toBe(1);
  });

  it('a client that leaves takes its clips with it: the audio is removed and whisper stopped', async () => {
    fake.state.hold = true;
    const a = client();
    const other = client();
    await sendClip(a, wavHeader());
    const kept = await sendClip(other, wavHeader());
    const clipId = await sendClip(a, Buffer.concat([wavHeader(), samples(0.5)]));
    const finishing = a.start('voice.transcribe.finish', { clipId });
    await until(() => fake.heard.length === 1, 'whisper to start');
    expect(clipDirs()).toHaveLength(3);
    a.conn.detach();
    expect(fake.heard[0].signal.aborted).toBe(true);
    expect(clipDirs()).toHaveLength(1);
    expect((await finishing).ok).toBe(false);
    // The other client's clip is still there.
    await other.result('voice.transcribe.append', { clipId: kept, data: b64(samples(0.1)) });
  });

  it('drops a clip that has had no append for two minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const c = client();
    const clipId = await sendClip(c, wavHeader());
    vi.advanceTimersByTime(CLIP_IDLE_MS - 1000);
    await c.result('voice.transcribe.append', { clipId, data: b64(samples(0.1)) });
    vi.advanceTimersByTime(CLIP_IDLE_MS - 1000);
    expect(clipDirs()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(clipDirs()).toEqual([]);
    expect((await c.refusal('voice.transcribe.append', { clipId, data: 'AAAA' }))?.code).toBe('notFound');
  });

  it('removes every clip when the server stops', async () => {
    const c = client();
    await sendClip(c, wavHeader());
    await hub.closeAll();
    expect(clipDirs()).toEqual([]);
  });
});

describe('speech', () => {
  it('answers the WAV in base64', async () => {
    const c = client();
    const { wav } = (await c.result('voice.synthesize', { text: 'Hello there.' })) as { wav: string };
    expect(Buffer.from(wav, 'base64').toString()).toBe('RIFF:Hello there.');
  });

  it('refuses more than 300 characters', async () => {
    const c = client();
    const text = 'a'.repeat(VOICE_LIMITS.speechChars + 1);
    expect((await c.refusal('voice.synthesize', { text }))?.code).toBe('tooLarge');
    expect(fake.said).toEqual([]);
  });

  it('refuses speech too big for one frame', async () => {
    fake.engine.synthesize = async () => new Uint8Array(1024 * 1024);
    const c = client();
    expect((await c.refusal('voice.synthesize', { text: 'a long one' }))?.code).toBe('tooLarge');
  });

  it("stops a client's pending speech when it leaves", async () => {
    fake.state.hold = true;
    const c = client();
    const pending = c.start('voice.synthesize', { text: 'Wait for it.' });
    await until(() => fake.said.length === 1, 'speech to start');
    c.conn.detach();
    expect(fake.said[0].signal.aborted).toBe(true);
    expect((await pending).ok).toBe(false);
  });
});

describe('checkClipWav', () => {
  it('keeps a finished WAV as it is, skipping chunks it does not need', () => {
    const list = Buffer.concat([Buffer.from('LIST', 'latin1'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0')]);
    const header = wavHeader();
    const audio = samples(0.01);
    const fmtPart = header.subarray(0, 36);
    const data = Buffer.concat([Buffer.from('data', 'latin1'), Buffer.alloc(4)]);
    data.writeUInt32LE(audio.length, 4);
    const wav = Buffer.concat([fmtPart, list, data, audio]);
    const checked = checkClipWav(wav);
    expect(checked.ok && checked.wav.length).toBe(wav.length);
  });

  it('cuts a stray odd byte off a streamed clip', () => {
    const checked = checkClipWav(Buffer.concat([wavHeader(), samples(0.01), Buffer.from([7])]));
    expect(checked.ok && checked.wav.readUInt32LE(40)).toBe(samples(0.01).length);
  });

  it('refuses data before a format chunk, and a chunk that runs past the end', () => {
    const noFmt = Buffer.concat([Buffer.from('RIFF\xff\xff\xff\xffWAVEdata\x04\0\0\0', 'latin1'), samples(0.001)]);
    expect(checkClipWav(noFmt).ok).toBe(false);
    const runaway = Buffer.from('RIFF\xff\xff\xff\xffWAVELIST\xff\xff\0\0', 'latin1');
    expect(checkClipWav(runaway).ok).toBe(false);
  });
});
