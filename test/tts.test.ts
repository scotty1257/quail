import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/config/check';
import { voiceOutputCheck } from '../src/doctor/voice';
import { VOICE_LIMITS } from '../src/engine/protocol';
import {
  DEFAULT_KOKORO_VOICE,
  defaultTtsModel,
  KOKORO_URL,
  KOKORO_VOICES,
  MAX_CHUNK,
  pcm16,
  resolveSpeech,
  speechChunks,
  speechRequest,
  speechText,
  wavBytes,
} from '../src/voice/tts';

const voice = (over: Partial<typeof DEFAULTS.voice> = {}) => ({ ...DEFAULTS.voice, ...over });

/** A folder shaped like the Kokoro package, with the files given (all of them by default). */
function fakeKokoro(
  files = ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-gb-en.txt', 'espeak-ng-data/'],
): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'quail-kokoro-')), 'kokoro-int8-multi-lang-v1_0');
  mkdirSync(dir);
  for (const f of files) {
    if (f.endsWith('/')) mkdirSync(join(dir, f));
    else writeFileSync(join(dir, f), 'x');
  }
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('speechChunks', () => {
  it('splits an answer into sentences, after stripping the markdown', () => {
    expect(speechChunks('## Done\n\nI fixed **the bug**. Tests pass! Want more?')).toEqual([
      'Done',
      'I fixed the bug.',
      'Tests pass!',
      'Want more?',
    ]);
  });
  it('does not split after abbreviations such as e.g., i.e. and Dr.', () => {
    expect(speechChunks('Use a flag, e.g. --force, to skip it. Ask Dr. Smith, i.e. the owner. Then stop.')).toEqual([
      'Use a flag, e.g. --force, to skip it.',
      'Ask Dr. Smith, i.e. the owner.',
      'Then stop.',
    ]);
  });
  it('keeps decimals and version numbers whole', () => {
    expect(speechChunks('Version 3.5 is out. It is 2.5 times faster than v1.2.3 was.')).toEqual([
      'Version 3.5 is out.',
      'It is 2.5 times faster than v1.2.3 was.',
    ]);
  });
  it('splits at an ellipsis only when a new sentence follows', () => {
    expect(speechChunks('Well... maybe not. Wait… Then it worked.')).toEqual([
      'Well... maybe not.',
      'Wait…',
      'Then it worked.',
    ]);
  });
  it('reads each list item as its own chunk', () => {
    expect(speechChunks('Three steps:\n\n- install sox\n- download the model\n1. run quail')).toEqual([
      'Three steps:',
      'install sox',
      'download the model',
      'run quail',
    ]);
  });
  it('makes chunks no longer than the protocol lets a client ask to speak', () => {
    expect(MAX_CHUNK).toBe(VOICE_LIMITS.speechChars);
  });
  it('splits a long sentence at commas and semicolons, each chunk at most 200 characters', () => {
    const clause = 'this clause is about forty characters long';
    const long = `${Array.from({ length: 12 }, () => clause).join(', ')}; ${clause}.`;
    const chunks = speechChunks(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long);
  });
  it('splits a long run without punctuation at spaces', () => {
    const chunks = speechChunks(`${'word '.repeat(150)}end.`, 100);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join(' ')).toBe(`${'word '.repeat(150)}end.`);
  });
  it('splits a long first sentence at its first clause, so the first audio comes sooner', () => {
    expect(
      speechChunks('I fixed the failing test in the parser; it wanted three more seconds to finish. Then it passed.'),
    ).toEqual([
      'I fixed the failing test in the parser;',
      'it wanted three more seconds to finish.',
      'Then it passed.',
    ]);
  });
  it('leaves a short first sentence, and later ones, whole', () => {
    expect(speechChunks('Yes, done. Later, a long sentence with a comma, several clauses and more words.')).toEqual([
      'Yes, done.',
      'Later, a long sentence with a comma, several clauses and more words.',
    ]);
  });
  it('gives nothing for an answer that is only code', () => {
    expect(speechChunks('')).toEqual([]);
    expect(speechChunks('   \n ')).toEqual([]);
  });
});

describe('speechText', () => {
  it('reads a minute with a leading zero as "oh" or "o\'clock", which espeak-ng reads as "zero"', () => {
    expect(speechText('It failed at 10:05 and 9:00, not 1:02:03.')).toBe(
      "It failed at 10 oh 5 and 9 o'clock, not 1:02:03.",
    );
  });
  it('leaves other times, numbers, versions, paths and identifiers to espeak-ng, which reads them well', () => {
    const text = 'At 9:41, v1.9.6 took 3.5 s on src/voice/tts.ts in speechChunks (e.g. 20%).';
    expect(speechText(text)).toBe(text);
  });
});

describe('wavBytes', () => {
  it('writes a 16-bit mono WAV header and the samples', () => {
    const wav = wavBytes(new Int16Array([0, 1, -1, 32767]), 24000);
    expect(wav.length).toBe(44 + 8);
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + 8);
    expect(wav.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt32LE(28)).toBe(48000); // byte rate
    expect(wav.readUInt16LE(32)).toBe(2); // block align
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString('latin1', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(8);
    expect(wav.readInt16LE(46)).toBe(1);
    expect(wav.readInt16LE(48)).toBe(-1);
    expect(wav.readInt16LE(50)).toBe(32767);
  });
});

describe('pcm16', () => {
  it('scales floats to 16-bit samples and clips what is out of range', () => {
    expect([...pcm16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]))]).toEqual([
      0, 16384, -16384, 32767, -32767, 32767, -32767,
    ]);
  });
});

describe('speechRequest', () => {
  const plan = {
    model: '/m',
    lexicon: '/m/lexicon-us-en.txt',
    lang: 'en-us' as const,
    voice: 'af_heart',
    sid: 3,
    speed: 1.2,
    threads: 2,
  };
  it('asks sherpa-onnx for samples in a V8-owned buffer, which Electron accepts', () => {
    // The default, an external buffer, is refused by Electron's V8 memory cage ("TTS settlement failed").
    expect(speechRequest(plan, 'Hello.')).toMatchObject({
      text: 'Hello.',
      sid: 3,
      speed: 1.2,
      enableExternalBuffer: false,
    });
  });
  it('keeps going until the signal aborts', () => {
    const c = new AbortController();
    const r = speechRequest(plan, 'Hello.', c.signal);
    expect(r.onProgress()).toBe(true);
    c.abort();
    expect(r.onProgress()).toBe(false);
  });
});

describe('resolveSpeech', () => {
  it('uses af_heart at normal speed from the model folder by default', () => {
    const model = fakeKokoro();
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r).toEqual({
      ok: true,
      plan: {
        model,
        lexicon: join(model, 'lexicon-us-en.txt'),
        lang: 'en-us',
        voice: 'af_heart',
        sid: 3,
        speed: 1,
        threads: 4,
      },
    });
  });
  it('looks for the model in the voice folder when ttsModel is empty', () => {
    expect(defaultTtsModel()).toBe(join(process.env.QUAIL_DATA_DIR as string, 'voice', 'kokoro-int8-multi-lang-v1_0'));
    vi.stubEnv('QUAIL_VOICE_DIR', '/app/voice');
    expect(defaultTtsModel()).toBe('/app/voice/kokoro-int8-multi-lang-v1_0');
  });
  it('uses the British lexicon for a British voice', () => {
    const model = fakeKokoro();
    const r = resolveSpeech(voice({ ttsModel: model, name: 'bm_george', rate: 1.2, threads: 2 }));
    expect(r.ok && r.plan).toMatchObject({
      lexicon: join(model, 'lexicon-gb-en.txt'),
      lang: 'en',
      sid: 26,
      speed: 1.2,
      threads: 2,
    });
  });
  it('maps every English voice to its speaker id', () => {
    expect(KOKORO_VOICES.length).toBe(28);
    expect(KOKORO_VOICES.indexOf(DEFAULT_KOKORO_VOICE)).toBe(3);
    expect(KOKORO_VOICES[0]).toBe('af_alloy');
    expect(KOKORO_VOICES[27]).toBe('bm_lewis');
  });
  it('treats rate 0 and an empty name as the defaults', () => {
    const r = resolveSpeech(voice({ ttsModel: fakeKokoro(), name: '', rate: 0 }));
    expect(r.ok && r.plan).toMatchObject({ voice: 'af_heart', speed: 1 });
  });
  it('lists the voices when the name is not a Kokoro voice', () => {
    const r = resolveSpeech(voice({ ttsModel: fakeKokoro(), name: 'Samantha' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('Samantha');
    expect(r.message).toContain('af_heart');
    expect(r.message).toContain('bm_lewis');
    expect(r.message).toContain('engine = "say"');
  });
  it('says how to download the model when it is missing', () => {
    const r = resolveSpeech(voice());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const dir = join(process.env.QUAIL_DATA_DIR as string, 'voice');
    expect(r.message).toContain(`curl -fL ${KOKORO_URL}`);
    expect(r.message).toContain(`tar -xj -C "${dir}"`);
    expect(r.message).toContain(`mkdir -p "${dir}"`);
  });
  it('names the files a model folder lacks', () => {
    const model = fakeKokoro(['model.int8.onnx', 'tokens.txt']);
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('voices.bin');
    expect(r.message).toContain('lexicon-us-en.txt');
    expect(r.message).toContain('espeak-ng-data');
    expect(r.message).toContain('[voice] ttsModel');
  });
  it('needs espeak-ng-data, which reads the words the lexicon lacks', () => {
    const model = fakeKokoro(['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt']);
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r).toEqual({ ok: false, message: expect.stringContaining('espeak-ng-data') });
  });
  it('needs the lexicon of the chosen voice', () => {
    const model = fakeKokoro(['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'espeak-ng-data/']);
    expect(resolveSpeech(voice({ ttsModel: model })).ok).toBe(true);
    const r = resolveSpeech(voice({ ttsModel: model, name: 'bf_emma' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('lexicon-gb-en.txt');
  });
  it('says speech uses say when the engine is say', () => {
    const r = resolveSpeech(voice({ engine: 'say', ttsModel: fakeKokoro() }));
    expect(r).toEqual({ ok: false, message: expect.stringContaining('engine = "say"') });
  });
});

describe('voice output config', () => {
  const check = (v: Record<string, unknown>) => {
    const raw = { voice: v } as Record<string, unknown>;
    return { issues: validateConfig(raw, DEFAULTS as never), raw: raw.voice as Record<string, unknown> };
  };
  it('defaults to Kokoro with af_heart at speed 1 on 4 threads', () => {
    expect(DEFAULTS.voice).toMatchObject({ engine: 'kokoro', name: 'af_heart', rate: 1, ttsModel: '', threads: 4 });
  });
  it('accepts kokoro and say, nothing else', () => {
    expect(check({ engine: 'say' }).issues).toEqual([]);
    expect(check({ engine: 'espeak' }).issues[0].path).toBe('voice.engine');
  });
  it('checks threads is a whole number from 1 to 16', () => {
    expect(check({ threads: 2 }).issues).toEqual([]);
    expect(check({ threads: 0 }).issues[0].path).toBe('voice.threads');
    expect(check({ threads: 32 }).issues[0].path).toBe('voice.threads');
    expect(check({ threads: 2.5 }).issues[0].path).toBe('voice.threads');
  });
  it('reads rate as a speed with kokoro', () => {
    expect(check({ rate: 1.3 }).issues).toEqual([]);
    const { issues, raw } = check({ rate: 180 });
    expect(issues[0]).toEqual({ path: 'voice.rate', message: expect.stringContaining('speed') });
    expect(raw.rate).toBeUndefined();
  });
  it('reads rate as words per minute with say', () => {
    expect(check({ engine: 'say', rate: 180 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 1 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 20 }).issues[0]).toEqual({
      path: 'voice.rate',
      message: expect.stringContaining('words per minute'),
    });
  });
  it('checks the name is a Kokoro voice with kokoro, and leaves it to say otherwise', () => {
    expect(check({ name: 'bf_emma' }).issues).toEqual([]);
    const { issues, raw } = check({ name: 'Samantha' });
    expect(issues[0]).toEqual({ path: 'voice.name', message: expect.stringContaining('af_heart') });
    expect(raw.name).toBeUndefined();
    expect(check({ engine: 'say', name: 'Samantha' }).issues).toEqual([]);
  });
});

describe('voiceOutputCheck (doctor)', () => {
  it('names the engine and voice when Kokoro is ready', () => {
    const c = voiceOutputCheck({ voice: voice({ ttsModel: fakeKokoro() }) });
    expect(c).toEqual({ name: 'Voice output', status: 'ok', detail: 'kokoro · af_heart' });
  });
  it('is informational, with the download, when the model is missing', () => {
    const c = voiceOutputCheck({ voice: voice() });
    expect(c.status).toBe('ok');
    expect(c.detail).toContain(KOKORO_URL);
  });
  it('warns when a model folder that was set up is broken', () => {
    const model = fakeKokoro(['model.int8.onnx']);
    const c = voiceOutputCheck({ voice: voice({ ttsModel: model }) });
    expect(c.status).toBe('warn');
    rmSync(model, { recursive: true });
  });
  it('says so when the engine is say', () => {
    const c = voiceOutputCheck({ voice: voice({ engine: 'say' }) });
    expect(c.status).toBe('ok');
    expect(c.detail).toContain('say');
  });
});
