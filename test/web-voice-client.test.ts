import { describe, expect, it } from 'vitest';
import { CAPABILITIES, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { Connection, type MethodParams, type WebSocketLike } from '../web/src/connection';
import type { OpenMic } from '../web/src/voice/capture';
import { APPEND_BYTES, ClipUploader, type VoiceRequest } from '../web/src/voice/clip';
import { voiceErrorText } from '../web/src/voice/errors';
import { listen } from '../web/src/voice/listen';
import { SpeechQueue, type SpeechSink, synthesizer } from '../web/src/voice/player';
import { READ_ALOUD_KEY, readReadAloud } from '../web/src/voice/readaloud';
import { finalAnswer, TALK_IDLE_MS, TALK_OFF, type TalkEvent, type TalkState, talkStep } from '../web/src/voice/talk';
import { readWav, STREAMED_SIZE } from '../web/src/voice/wav';
import { FakeVoiceEngine } from './fake-voice-engine';

const asRequest = (engine: FakeVoiceEngine) => engine.request as unknown as VoiceRequest;
/** `seconds` of a 16 kHz tone, as the resampler hands it over. */
const audio = (seconds: number) =>
  Float32Array.from({ length: Math.round(seconds * 16_000) }, (_, i) => 0.3 * Math.sin(i / 5));
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('a clip on its way to the engine', () => {
  it('starts, appends as it records, and finishes with the words', async () => {
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine) });
    for (let i = 0; i < 25; i++) clip.push(audio(0.2));
    await settle();
    // 5 s in 0.2 s pieces: an append every 2 s, so two have gone before finish.
    expect(engine.methods().filter((m) => m === 'voice.transcribe.append')).toHaveLength(2);
    expect(await clip.finish()).toBe('hello quail');
    expect(engine.methods()).toEqual([
      'voice.transcribe.start',
      'voice.transcribe.append',
      'voice.transcribe.append',
      'voice.transcribe.append',
      'voice.transcribe.finish',
    ]);
    expect(engine.lastClip?.rate).toBe(16_000);
    expect(engine.lastClip?.channels).toBe(1);
    expect(engine.lastClip?.bits).toBe(16);
    expect(engine.lastClip?.samples.length).toBe(5 * 16_000);
  });

  it('sends the header once, first, with its sizes marked unknown', async () => {
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine) });
    clip.push(audio(3));
    await clip.finish();
    const appends = engine.calls.filter((c) => c.method === 'voice.transcribe.append').map((c) => c.params.data);
    const first = Buffer.from(appends[0] as string, 'base64');
    expect(first.subarray(0, 4).toString()).toBe('RIFF');
    expect(first.readUInt32LE(40)).toBe(STREAMED_SIZE);
    for (const later of appends.slice(1))
      expect(
        Buffer.from(later as string, 'base64')
          .subarray(0, 4)
          .toString(),
      ).not.toBe('RIFF');
  });

  it('cuts appends to fit a frame: at most 512 KiB of base64 each', async () => {
    expect(Math.ceil(APPEND_BYTES / 3) * 4).toBeLessThanOrEqual(512 * 1024);
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine), appendEveryMs: 60_000, appendBytes: 3000 });
    clip.push(audio(1));
    await clip.finish();
    const sizes = engine.calls
      .filter((c) => c.method === 'voice.transcribe.append')
      .map((c) => String(c.params.data).length);
    expect(sizes.length).toBe(Math.ceil((44 + 32_000) / 3000));
    for (const n of sizes) expect(n).toBeLessThanOrEqual(4000);
    expect(engine.lastClip?.samples.length).toBe(16_000);
    // A whole minute's appends, at the real size, each fit one request frame.
    const frame = JSON.stringify({
      kind: 'request',
      requestId: 'r99',
      method: 'voice.transcribe.append',
      params: { clipId: 'c1', data: 'A'.repeat(Math.ceil(APPEND_BYTES / 3) * 4) },
    });
    expect(Buffer.byteLength(frame)).toBeLessThan(MAX_FRAME_BYTES);
  });

  it('stops at 60 seconds: push says full and the rest is dropped', async () => {
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine) });
    expect(clip.push(audio(59))).toBe('ok');
    expect(clip.push(audio(2))).toBe('full');
    await clip.finish();
    expect(engine.lastClip?.samples.length).toBe(60 * 16_000);
  });

  it('cancels a tap too short to be speech and gives no words', async () => {
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine) });
    clip.push(audio(0.1));
    expect(await clip.finish()).toBe('');
    expect(engine.methods()).toEqual(['voice.transcribe.start', 'voice.transcribe.cancel']);
  });

  it('cancel tells the engine to drop the clip and sends nothing more', async () => {
    const engine = new FakeVoiceEngine();
    const clip = new ClipUploader({ request: asRequest(engine) });
    clip.push(audio(1));
    await clip.cancel();
    clip.push(audio(3));
    await settle();
    expect(engine.methods()).toEqual(['voice.transcribe.start', 'voice.transcribe.cancel']);
    expect(engine.clips.size).toBe(0);
  });

  it("rejects finish with the engine's sentence when an append failed, and does not finish", async () => {
    const engine = new FakeVoiceEngine();
    engine.failing.add('voice.transcribe.append');
    const clip = new ClipUploader({ request: asRequest(engine) });
    clip.push(audio(3));
    await expect(clip.finish()).rejects.toThrow('voice.transcribe.append failed.');
    expect(engine.methods()).not.toContain('voice.transcribe.finish');
  });

  it('rejects when the engine cannot start a clip', async () => {
    const engine = new FakeVoiceEngine();
    engine.failing.add('voice.transcribe.start');
    const clip = new ClipUploader({ request: asRequest(engine) });
    clip.push(audio(1));
    await expect(clip.finish()).rejects.toThrow('voice.transcribe.start failed.');
  });
});

/** A sink that plays nothing and lets the test say when each chunk has finished. */
function fakeSink() {
  const played: number[] = [];
  let finish: (() => void) | undefined;
  const sink: SpeechSink = {
    play: (wav) => {
      played.push(wav.length);
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    stop: () => {
      finish?.();
      finish = undefined;
    },
  };
  return { sink, played, end: () => finish?.() };
}

describe('speech too long for one frame', () => {
  it('is asked for again in halves, split at a space, and played as one WAV', async () => {
    const engine = new FakeVoiceEngine();
    engine.maxSpeechChars = 20;
    const text = 'one two three four five six seven eight nine';
    const wav = await synthesizer(asRequest(engine))(text);
    const asked = engine.calls.map((c) => c.params.text as string);
    expect(asked[0]).toBe(text);
    const made = asked.filter((t) => t.length <= 20);
    expect(made.join(' ')).toBe(text);
    // The fake makes 10 samples a character: the halves together, without the spaces they were split at.
    expect(readWav(wav).samples.length).toBe(made.join('').length * 10);
    expect(readWav(wav).rate).toBe(24_000);
  });
  it('gives up on a word that is still too long, saying so', async () => {
    const engine = new FakeVoiceEngine();
    engine.maxSpeechChars = 3;
    await expect(synthesizer(asRequest(engine))('abcdefgh')).rejects.toThrow('more speech than one frame');
  });
});

describe('the speech player', () => {
  it('asks for one chunk ahead while one plays, never more', async () => {
    const engine = new FakeVoiceEngine();
    const { sink, played, end } = fakeSink();
    const queue = new SpeechQueue(synthesizer(asRequest(engine)), sink);
    const done = queue.speak(['One.', 'Two two.', 'Three three three.']);
    await settle();
    expect(played).toHaveLength(1);
    expect(engine.calls.map((c) => c.params.text)).toEqual(['One.', 'Two two.']);
    end();
    await settle();
    expect(played).toHaveLength(2);
    expect(engine.calls.map((c) => c.params.text)).toEqual(['One.', 'Two two.', 'Three three three.']);
    end();
    await settle();
    end();
    expect(await done).toBe('done');
    expect(queue.isSpeaking).toBe(false);
  });

  it('stops at once: the sink goes quiet and nothing more is asked for or played', async () => {
    const engine = new FakeVoiceEngine();
    const { sink, played } = fakeSink();
    const states: boolean[] = [];
    const queue = new SpeechQueue(synthesizer(asRequest(engine)), sink, (s) => states.push(s));
    const done = queue.speak(['One.', 'Two.', 'Three.']);
    await settle();
    queue.stop();
    expect(await done).toBe('stopped');
    await settle();
    expect(played).toHaveLength(1);
    expect(engine.calls).toHaveLength(2);
    expect(states).toEqual([true, false]);
  });

  it('throws away a chunk that arrives after stop', async () => {
    const engine = new FakeVoiceEngine();
    engine.hold = true;
    const { sink, played } = fakeSink();
    const queue = new SpeechQueue(synthesizer(asRequest(engine)), sink);
    const done = queue.speak(['One.']);
    await settle();
    queue.stop();
    engine.release();
    expect(await done).toBe('stopped');
    expect(played).toEqual([]);
  });

  it('a newer answer replaces the one being spoken', async () => {
    const engine = new FakeVoiceEngine();
    const { sink } = fakeSink();
    const queue = new SpeechQueue(synthesizer(asRequest(engine)), sink);
    const first = queue.speak(['Old.', 'Older.']);
    await settle();
    const second = queue.speak(['New.']);
    expect(await first).toBe('stopped');
    await settle();
    expect(queue.isSpeaking).toBe(true);
    queue.stop();
    expect(await second).toBe('stopped');
  });

  it('says failed, with the reason, when the engine cannot speak a chunk', async () => {
    const engine = new FakeVoiceEngine();
    engine.failing.add('Bad.');
    const { sink, end } = fakeSink();
    const queue = new SpeechQueue(synthesizer(asRequest(engine)), sink);
    const errors: string[] = [];
    const done = queue.speak(['Good.', 'Bad.'], (e) => errors.push(e.message));
    await settle();
    end();
    expect(await done).toBe('failed');
    expect(errors).toEqual(['Speech failed.']);
  });
});

describe('the Talk loop', () => {
  const step = (state: TalkState, ...events: TalkEvent[]) => {
    const effects: string[] = [];
    let s = state;
    for (const e of events) {
      const next = talkStep(s, e);
      s = next.state;
      effects.push(
        ...next.effects.filter((f) => f.type !== 'announce').map((f) => ('text' in f ? `${f.type}:${f.text}` : f.type)),
      );
    }
    return { state: s, effects };
  };

  it('listens, writes down, sends, speaks the answer and listens again', () => {
    const r = step(
      TALK_OFF,
      { type: 'switch', on: true, now: 0 },
      { type: 'speechStart', now: 1000 },
      { type: 'speechEnd' },
      { type: 'transcribed', text: ' what time is it ' },
      { type: 'turnEnded', answer: 'It is noon.' },
      { type: 'spoken' },
    );
    expect(r.effects).toEqual(['listen', 'transcribe', 'send:what time is it', 'speak:It is noon.', 'listen']);
    expect(r.state.phase).toBe('listening');
  });

  it('listens again when nothing was said, and when the answer has no words to speak', () => {
    const listening = step(TALK_OFF, { type: 'switch', on: true, now: 0 }).state;
    expect(step(listening, { type: 'speechEnd' }, { type: 'transcribed', text: '  ' }).effects).toEqual([
      'transcribe',
      'listen',
    ]);
    const thinking = step(listening, { type: 'speechEnd' }, { type: 'transcribed', text: 'hi' }).state;
    expect(step(thinking, { type: 'turnEnded', answer: '' })).toMatchObject({
      state: { phase: 'listening' },
      effects: ['stopSpeaking', 'listen'],
    });
  });

  it('waits for a running turn before it listens', () => {
    const r = step(TALK_OFF, { type: 'switch', on: true, busy: true, now: 0 });
    expect(r).toMatchObject({ state: { phase: 'thinking' }, effects: [] });
  });

  it('stops speaking and listens on Esc or a tap', () => {
    const speaking: TalkState = { phase: 'speaking', heardAt: 0 };
    expect(step(speaking, { type: 'interrupt' })).toMatchObject({
      state: { phase: 'listening' },
      effects: ['stopSpeaking', 'listen'],
    });
  });

  it('keeps the mic closed while quail speaks: speech events then change nothing', () => {
    const speaking: TalkState = { phase: 'speaking', heardAt: 0 };
    expect(step(speaking, { type: 'speechEnd' }, { type: 'noSpeech', now: 999_999 })).toEqual({
      state: speaking,
      effects: [],
    });
  });

  it('pauses for an approval and goes on once it is answered', () => {
    const thinking: TalkState = { phase: 'thinking', heardAt: 0 };
    const paused = step(thinking, { type: 'approval', waiting: true });
    expect(paused.state.phase).toBe('paused');
    expect(step(paused.state, { type: 'turnEnded', answer: 'x' }).effects).toEqual(['listen']);
    const resumed = step(paused.state, { type: 'approval', waiting: false }, { type: 'turnEnded', answer: 'Done.' });
    expect(resumed.effects).toEqual(['speak:Done.']);
    const listening: TalkState = { phase: 'listening', heardAt: 0 };
    expect(step(listening, { type: 'approval', waiting: true }).effects).toEqual(['stopListening']);
  });

  it('starts a fresh clip after a silence, and turns off after two minutes without speech', () => {
    const listening: TalkState = { phase: 'listening', heardAt: 0 };
    expect(step(listening, { type: 'noSpeech', now: 8000 }).effects).toEqual(['stopListening', 'listen']);
    const off = talkStep(listening, { type: 'noSpeech', now: TALK_IDLE_MS });
    expect(off.state.phase).toBe('off');
    expect(off.effects).toContainEqual({ type: 'announce', text: 'Talk turned off after two minutes without speech.' });
    // Speech moves the two minutes on.
    const heard = step(listening, { type: 'speechStart', now: 100_000 }, { type: 'noSpeech', now: TALK_IDLE_MS });
    expect(heard.state.phase).toBe('listening');
  });

  it('turns off when the conversation is left, closing what is open', () => {
    expect(step({ phase: 'listening', heardAt: 0 }, { type: 'switch', on: false, now: 0 }).effects).toEqual([
      'stopListening',
    ]);
    expect(step({ phase: 'speaking', heardAt: 0 }, { type: 'switch', on: false, now: 0 }).effects).toEqual([
      'stopSpeaking',
    ]);
    expect(step(TALK_OFF, { type: 'switch', on: false, now: 0 }).effects).toEqual([]);
  });

  it('is paused at once when a card already waits as Talk comes on, or as the words are written down', () => {
    const on = step(TALK_OFF, { type: 'switch', on: true, busy: true, waiting: true, now: 0 });
    expect(on).toMatchObject({ state: { phase: 'paused' }, effects: [] });
    expect(step(on.state, { type: 'approval', waiting: false }).state.phase).toBe('thinking');
    const transcribing: TalkState = { phase: 'transcribing', heardAt: 0 };
    const said = step(transcribing, { type: 'transcribed', text: 'hi', waiting: true });
    expect(said).toMatchObject({ state: { phase: 'paused' }, effects: ['send:hi'] });
    const unsaid = step(transcribing, { type: 'transcribed', text: ' ', waiting: true });
    expect(unsaid).toMatchObject({ state: { phase: 'paused' }, effects: [] });
  });

  it('cuts off what quail says while it thinks on every way out but the answer, before the mic opens', () => {
    const thinking: TalkState = { phase: 'thinking', heardAt: 0 };
    expect(step(thinking, { type: 'turnEnded', answer: '' }).effects).toEqual(['stopSpeaking', 'listen']);
    expect(step(thinking, { type: 'approval', waiting: true }).effects).toEqual(['stopSpeaking']);
    expect(step(thinking, { type: 'switch', on: false, now: 0 }).effects).toEqual(['stopSpeaking']);
    expect(step(thinking, { type: 'failed', message: 'No.' }).effects).toEqual(['stopSpeaking']);
    expect(step(thinking, { type: 'turnEnded', answer: 'Noon.' }).effects).toEqual(['speak:Noon.']);
    expect(step(thinking, { type: 'interrupt' })).toEqual({ state: thinking, effects: ['silenceProgress'] });
  });

  it('turns off on a failure and says why', () => {
    const r = talkStep({ phase: 'listening', heardAt: 0 }, { type: 'failed', message: 'No mic.' });
    expect(r.state.phase).toBe('off');
    expect(r.effects).toEqual([
      { type: 'stopListening' },
      { type: 'announce', text: 'Talk is off.' },
      { type: 'announce', text: 'No mic.' },
    ]);
  });

  it('announces each new phase politely', () => {
    expect(talkStep(TALK_OFF, { type: 'switch', on: true, now: 0 }).effects).toContainEqual({
      type: 'announce',
      text: 'Listening.',
    });
  });
});

describe('the final answer of a turn', () => {
  it("is the turn's last answer with words, not another turn's", () => {
    const blocks = [
      { kind: 'assistant', turnId: 't1', text: 'Old.' },
      { kind: 'user', turnId: 't2', text: 'q' },
      { kind: 'assistant', turnId: 't2', text: 'Let me look.' },
      { kind: 'tool', turnId: 't2' },
      { kind: 'assistant', turnId: 't2', text: 'It is **noon**.' },
      { kind: 'assistant', turnId: 't2', text: '' },
    ];
    expect(finalAnswer(blocks, 't2')).toBe('It is **noon**.');
    expect(finalAnswer(blocks, 't3')).toBe('');
  });
});

describe('voice error sentences', () => {
  it('says where to allow the microphone when it was refused', () => {
    expect(voiceErrorText({ name: 'NotAllowedError', message: 'Permission denied' })).toBe(
      "Quail can't use the microphone. Allow it in System Settings ▸ Privacy & Security ▸ Microphone (Quail app) or in the browser's site settings.",
    );
  });

  it("says when there is no microphone, and passes the engine's own sentence on", () => {
    expect(voiceErrorText({ name: 'NotFoundError' })).toMatch(/no microphone/);
    expect(voiceErrorText(new Error('The clip is longer than a minute.'))).toBe('The clip is longer than a minute.');
    expect(voiceErrorText(undefined)).toBe('Voice stopped working. Try again.');
  });
});

describe('the Read answers aloud setting', () => {
  it('is on only when this device stored on', () => {
    const storage = (v: string | null) => ({ getItem: (k: string) => (k === READ_ALOUD_KEY ? v : null) });
    expect(readReadAloud(storage('on'))).toBe(true);
    expect(readReadAloud(storage('off'))).toBe(false);
    expect(readReadAloud(storage(null))).toBe(false);
    expect(readReadAloud(undefined)).toBe(false);
    expect(
      readReadAloud({
        getItem: () => {
          throw new Error('blocked');
        },
      }),
    ).toBe(false);
  });
});

describe('what the connection knows the engine offers', () => {
  const manual = (): WebSocketLike => ({
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
  });
  const ready = (capabilities: string[]) =>
    JSON.stringify({
      kind: 'ready',
      protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
      engine: { version: 'test' },
      capabilities,
      limits: { maxFrameBytes: MAX_FRAME_BYTES },
    });

  it('reads the capabilities from ready before the page hears it is ready', () => {
    const socket = manual();
    const connection = new Connection({ url: 'wss://x/ws', socket: () => socket, schedule: () => {} });
    const seen: boolean[] = [];
    connection.onState((s) => {
      if (s === 'ready') seen.push(connection.offers('voice'));
    });
    expect(connection.offers('voice')).toBe(false);
    connection.connect();
    socket.onopen?.();
    socket.onmessage?.({ data: ready([...CAPABILITIES]) });
    expect(seen).toEqual([true]);
  });

  it('hides voice from an engine that does not offer it', () => {
    const socket = manual();
    const connection = new Connection({ url: 'wss://x/ws', socket: () => socket, schedule: () => {} });
    connection.connect();
    socket.onopen?.();
    socket.onmessage?.({ data: ready(['session', 'turn', 'hub']) });
    expect(connection.offers('hub')).toBe(true);
    expect(connection.offers('voice')).toBe(false);
  });

  it('lets a message say it was spoken', () => {
    const params: MethodParams<'turn.submit'> = { sessionId: 's1', text: 'hi', spoken: true };
    expect(params.spoken).toBe(true);
  });
});

describe('listening through a microphone', () => {
  /** A fake mic at 48 kHz: the test feeds frames through `say`. */
  function fakeMic() {
    let feed: ((s: Float32Array) => void) | undefined;
    const state = { closed: false };
    const open: OpenMic = async (onFrame) => {
      feed = onFrame;
      return { rate: 48_000, close: () => (state.closed = true) };
    };
    const say = (ms: number, loud: boolean) => {
      for (let t = 0; t < ms; t += 40) {
        const f = Float32Array.from({ length: 1920 }, (_, i) => (loud ? 0.3 : 0.001) * Math.sin(i / 7));
        feed?.(f);
      }
    };
    return { open, say, state };
  }

  it('hears the end of speech, then finishes with the words and closes the mic', async () => {
    const engine = new FakeVoiceEngine();
    const mic = fakeMic();
    const heard: string[] = [];
    const levels: number[] = [];
    const listening = await listen(
      asRequest(engine),
      { onSpeech: (e) => heard.push(e), onLevel: (l) => levels.push(l) },
      { open: mic.open, detector: { noSpeechMs: 8000 } },
    );
    mic.say(400, false);
    mic.say(1000, true);
    mic.say(1000, false);
    expect(heard).toEqual(['start', 'end']);
    expect(Math.max(...levels)).toBeGreaterThan(0.5);
    expect(await listening.finish()).toBe('hello quail');
    expect(mic.state.closed).toBe(true);
    expect(engine.lastClip?.samples.length).toBeCloseTo(2.4 * 16_000, -2);
  });

  it('starts no clip when the microphone is refused', async () => {
    const engine = new FakeVoiceEngine();
    const refused: OpenMic = async () => {
      throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    };
    await expect(listen(asRequest(engine), {}, { open: refused })).rejects.toThrow('Permission denied');
    expect(engine.calls).toEqual([]);
  });

  it('cancel closes the mic and drops the clip', async () => {
    const engine = new FakeVoiceEngine();
    const mic = fakeMic();
    const listening = await listen(asRequest(engine), {}, { open: mic.open });
    mic.say(1000, true);
    await listening.cancel();
    expect(mic.state.closed).toBe(true);
    expect(engine.methods()).toEqual(['voice.transcribe.start', 'voice.transcribe.cancel']);
  });
});
