import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/config/check';
import { voiceOutputCheck } from '../src/doctor/voice';
import { VOICE_LIMITS } from '../src/engine/protocol';
import {
  CARAMEL_TONES,
  CARAMEL_URL,
  CARAMEL_VOICES,
  DEFAULT_CARAMEL_VOICE,
  defaultTtsModel,
  MAX_CHUNK,
  pcm16,
  resolveSpeech,
  speechChunks,
  speechText,
  wavBytes,
} from '../src/voice/tts';

const voice = (over: Partial<typeof DEFAULTS.voice> = {}) => ({ ...DEFAULTS.voice, ...over });

/** A folder shaped like the Caramel-2 repo, with the files given (all of them by default). */
function fakeCaramel(files = ['caramel.py', 'weights/model.safetensors']): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'quail-caramel-')), 'caramel-2');
  for (const f of files) {
    const p = join(dir, f);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, 'x');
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
  it('reads a minute with a leading zero as "oh" or "o\'clock", which Caramel-2 reads as "zero"', () => {
    expect(speechText('It failed at 10:05 and 9:00, not 1:02:03.')).toBe(
      "It failed at 10 oh 5 and 9 o'clock, not 1:02:03.",
    );
  });
  it('leaves other times, numbers, versions, paths and identifiers to Caramel-2, which reads them well', () => {
    const text = 'At 9:41, v1.9.6 took 3.5 s on src/voice/tts.ts in speechChunks (e.g. 20%).';
    expect(speechText(text)).toBe(text);
  });
});

describe('wavBytes', () => {
  it('writes a 16-bit mono WAV header and the samples', () => {
    const wav = wavBytes(new Int16Array([0, 1, -1, 32767]), 48000);
    expect(wav.length).toBe(44 + 8);
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + 8);
    expect(wav.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(48000);
    expect(wav.readUInt32LE(28)).toBe(96000); // byte rate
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

describe('resolveSpeech', () => {
  it('uses the female voice at normal tone from the repo folder by default', () => {
    const model = fakeCaramel();
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r).toEqual({
      ok: true,
      plan: {
        model,
        python: expect.stringMatching(/^\/.*\/python3$/),
        voice: 'caramel-2-female',
        tone: 'normal',
        bestOf: 1,
      },
    });
  });
  it('uses the repo venv python when it exists', () => {
    const model = fakeCaramel();
    mkdirSync(join(model, '.venv/bin'), { recursive: true });
    writeFileSync(join(model, '.venv/bin/python'), 'x');
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r.ok && r.plan.python).toBe(join(model, '.venv/bin/python'));
  });
  it('looks for the repo in the voice folder when ttsModel is empty', () => {
    expect(defaultTtsModel()).toBe(join(process.env.QUAIL_DATA_DIR as string, 'voice', 'caramel-2'));
    vi.stubEnv('QUAIL_VOICE_DIR', '/app/voice');
    expect(defaultTtsModel()).toBe('/app/voice/caramel-2');
  });
  it('uses the male voice and a tone and best-of when set', () => {
    const model = fakeCaramel();
    const r = resolveSpeech(voice({ ttsModel: model, name: 'caramel-2-male', tone: 'happy', bestOf: 4 }));
    expect(r.ok && r.plan).toMatchObject({ voice: 'caramel-2-male', tone: 'happy', bestOf: 4 });
  });
  it('lists the voices when the name is not a Caramel-2 voice', () => {
    const r = resolveSpeech(voice({ ttsModel: fakeCaramel(), name: 'Samantha' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('Samantha');
    expect(r.message).toContain('caramel-2-female');
    expect(r.message).toContain('caramel-2-male');
    expect(r.message).toContain('engine = "say"');
  });
  it('lists the tones when the tone is not a Caramel-2 tone', () => {
    const r = resolveSpeech(voice({ ttsModel: fakeCaramel(), tone: 'whisper' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('whisper');
    expect(r.message).toContain('happy');
  });
  it('says how to set up the model when it is missing', () => {
    const r = resolveSpeech(voice());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const dir = join(process.env.QUAIL_DATA_DIR as string, 'voice');
    expect(r.message).toContain(`git clone ${CARAMEL_URL}`);
    expect(r.message).toContain(`"${dir}/caramel-2"`);
  });
  it('names the files a repo folder lacks', () => {
    const model = fakeCaramel(['caramel.py']);
    const r = resolveSpeech(voice({ ttsModel: model }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('weights/model.safetensors');
    expect(r.message).toContain('[voice] ttsModel');
  });
  it('says speech uses say when the engine is say', () => {
    const r = resolveSpeech(voice({ engine: 'say', ttsModel: fakeCaramel() }));
    expect(r).toEqual({ ok: false, message: expect.stringContaining('engine = "say"') });
  });
});

describe('voice output config', () => {
  const check = (v: Record<string, unknown>) => {
    const raw = { voice: v } as Record<string, unknown>;
    return { issues: validateConfig(raw, DEFAULTS as never), raw: raw.voice as Record<string, unknown> };
  };
  it('defaults to Caramel-2 female at normal tone, one take', () => {
    expect(DEFAULTS.voice).toMatchObject({
      engine: 'caramel',
      name: 'caramel-2-female',
      tone: 'normal',
      bestOf: 1,
      ttsModel: '',
    });
  });
  it('accepts caramel and say, nothing else', () => {
    expect(check({ engine: 'say' }).issues).toEqual([]);
    expect(check({ engine: 'espeak' }).issues[0].path).toBe('voice.engine');
  });
  it('checks bestOf is a whole number from 1 to 4', () => {
    expect(check({ bestOf: 2 }).issues).toEqual([]);
    expect(check({ bestOf: 0 }).issues[0].path).toBe('voice.bestOf');
    expect(check({ bestOf: 5 }).issues[0].path).toBe('voice.bestOf');
    expect(check({ bestOf: 2.5 }).issues[0].path).toBe('voice.bestOf');
  });
  it('reads rate as words per minute with say', () => {
    expect(check({ engine: 'say', rate: 180 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 1 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 20 }).issues[0]).toEqual({
      path: 'voice.rate',
      message: expect.stringContaining('words per minute'),
    });
  });
  it('checks the name is a Caramel-2 voice with caramel, and leaves it to say otherwise', () => {
    expect(check({ name: 'caramel-2-male' }).issues).toEqual([]);
    const { issues, raw } = check({ name: 'Samantha' });
    expect(issues[0]).toEqual({ path: 'voice.name', message: expect.stringContaining('caramel-2-female') });
    expect(raw.name).toBeUndefined();
    expect(check({ engine: 'say', name: 'Samantha' }).issues).toEqual([]);
  });
  it('checks the tone is a Caramel-2 tone with caramel', () => {
    expect(check({ tone: 'excited' }).issues).toEqual([]);
    const { issues, raw } = check({ tone: 'whisper' });
    expect(issues[0]).toEqual({ path: 'voice.tone', message: expect.stringContaining('happy') });
    expect(raw.tone).toBeUndefined();
  });
});

describe('voiceOutputCheck (doctor)', () => {
  it('names the engine and voice when Caramel-2 is ready', () => {
    const c = voiceOutputCheck({ voice: voice({ ttsModel: fakeCaramel() }) });
    expect(c).toEqual({ name: 'Voice output', status: 'ok', detail: 'caramel · caramel-2-female' });
  });
  it('names the tone when it is not normal', () => {
    const c = voiceOutputCheck({ voice: voice({ ttsModel: fakeCaramel(), tone: 'happy' }) });
    expect(c.detail).toBe('caramel · caramel-2-female · happy');
  });
  it('is informational, with the setup, when the model is missing', () => {
    const c = voiceOutputCheck({ voice: voice() });
    expect(c.status).toBe('ok');
    expect(c.detail).toContain(CARAMEL_URL);
  });
  it('warns when a repo folder that was set up is broken', () => {
    const model = fakeCaramel(['caramel.py']);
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
