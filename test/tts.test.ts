import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/config/check';
import { voiceOutputCheck } from '../src/doctor/voice';
import { VOICE_LIMITS } from '../src/engine/protocol';
import { cmdSay } from '../src/interaction/slash/general';
import {
  closeSpeech,
  defaultTtsModel,
  defaultVoiceClip,
  MAX_CHUNK,
  pcm16,
  QWEN_MODEL_ID,
  QWEN_SAMPLE_RATE,
  qwenVenv,
  resolveSpeech,
  speechChunks,
  speechText,
  wavBytes,
} from '../src/voice/tts';
import { closedFolder, fakeQwenModel, qwenVoice, tempDir } from './helpers';

const voice = (over: Partial<typeof DEFAULTS.voice> = {}) => ({ ...DEFAULTS.voice, ...over });

/** Where quail's own voice is in this checkout (not by cwd, which a test may stub). */
const CHECKOUT_VOICE = join(__dirname, '..', 'assets', 'voice');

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
  it('reads a minute with a leading zero as "oh" or "o\'clock", as it is said aloud', () => {
    expect(speechText('It failed at 10:05 and 9:00, not 1:02:03.')).toBe(
      "It failed at 10 oh 5 and 9 o'clock, not 1:02:03.",
    );
  });
  it('leaves other times, numbers, versions, paths and identifiers to the voice', () => {
    const text = 'At 9:41, v1.9.6 took 3.5 s on src/voice/tts.ts in speechChunks (e.g. 20%).';
    expect(speechText(text)).toBe(text);
  });
});

describe('wavBytes', () => {
  it('writes a 16-bit mono WAV header and the samples', () => {
    const wav = wavBytes(new Int16Array([0, 1, -1, 32767]), QWEN_SAMPLE_RATE);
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

describe('voice output config', () => {
  const check = (v: Record<string, unknown>) => {
    const raw = { voice: v } as Record<string, unknown>;
    return { issues: validateConfig(raw, DEFAULTS as never), raw: raw.voice as Record<string, unknown> };
  };
  it('defaults to quail’s own Qwen3-TTS voice at 1.06', () => {
    expect(DEFAULTS.voice).toMatchObject({ engine: 'qwen', name: '', speed: 1.06, ttsModel: '' });
    expect(DEFAULTS.voice).not.toHaveProperty('tone');
    expect(DEFAULTS.voice).not.toHaveProperty('bestOf');
  });
  it('accepts qwen and say, nothing else', () => {
    expect(check({ engine: 'say' }).issues).toEqual([]);
    expect(check({ engine: 'qwen' }).issues).toEqual([]);
    expect(check({ engine: 'espeak' }).issues[0].path).toBe('voice.engine');
  });
  it('checks speed is a number from 0.8 to 1.3', () => {
    expect(check({ speed: 0.8 }).issues).toEqual([]);
    expect(check({ speed: 1.3 }).issues).toEqual([]);
    expect(check({ speed: 0.5 }).issues[0].path).toBe('voice.speed');
    expect(check({ speed: 2 }).issues[0].path).toBe('voice.speed');
  });
  it('warns of tone and bestOf as of any unknown setting', () => {
    expect(check({ tone: 'happy', bestOf: 2 }).issues.map((i) => [i.path, i.message.slice(0, 15)])).toEqual([
      ['voice.tone', 'unknown setting'],
      ['voice.bestOf', 'unknown setting'],
    ]);
  });
  it('reads rate as words per minute with say', () => {
    expect(check({ engine: 'say', rate: 180 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 1 }).issues).toEqual([]);
    expect(check({ engine: 'say', rate: 20 }).issues[0]).toEqual({
      path: 'voice.rate',
      message: expect.stringContaining('words per minute'),
    });
  });
  it('leaves the name to resolveSpeech with qwen, and to say with say', () => {
    expect(check({ name: '~/voices/me.wav' }).issues).toEqual([]);
    expect(check({ name: 'Samantha' }).issues).toEqual([]);
    expect(check({ engine: 'say', name: 'Samantha' }).issues).toEqual([]);
  });
});

/** A voice clip in a folder of its own, with `transcript` beside it unless that is undefined. */
function voiceClip(transcript: string | undefined): string {
  const dir = tempDir('clip');
  writeFileSync(join(dir, 'mine.wav'), 'x');
  if (transcript !== undefined) writeFileSync(join(dir, 'mine.txt'), transcript);
  return join(dir, 'mine.wav');
}

const refused = (over: Partial<typeof DEFAULTS.voice> = {}): string => {
  const r = resolveSpeech(voice(over));
  if (r.ok) throw new Error('expected a refusal');
  return r.message;
};

describe('resolveSpeech', () => {
  it('resolves the default voice when the model and venv are set up', () => {
    const set = qwenVoice();
    const clip = join(CHECKOUT_VOICE, 'refined.wav');
    expect(defaultVoiceClip()).toBe(clip);
    expect(resolveSpeech(voice())).toEqual({
      ok: true,
      plan: {
        model: set.model,
        python: set.python,
        sox: set.sox,
        refAudio: clip,
        refText: readFileSync(join(CHECKOUT_VOICE, 'refined.txt'), 'utf8').trim(),
        speed: 1.06,
      },
    });
  });
  it('looks for the model and the venv in the voice folder', () => {
    expect(defaultTtsModel()).toBe(join(process.env.QUAIL_DATA_DIR as string, 'voice', 'qwen3-tts', 'model'));
    vi.stubEnv('QUAIL_VOICE_DIR', '/app/voice');
    expect(defaultTtsModel()).toBe('/app/voice/qwen3-tts/model');
    expect(qwenVenv()).toBe('/app/voice/qwen3-tts/.venv');
  });
  it('takes a model folder from [voice] ttsModel', () => {
    qwenVoice();
    const model = fakeQwenModel();
    const r = resolveSpeech(voice({ ttsModel: model, speed: 1.2 }));
    expect(r.ok && r.plan).toMatchObject({ model, speed: 1.2 });
  });
  it('uses [voice] name as a clip with its transcript beside it', () => {
    qwenVoice();
    const clip = voiceClip('  Said like this.\n');
    const r = resolveSpeech(voice({ name: clip }));
    expect(r.ok && r.plan).toMatchObject({ refAudio: clip, refText: 'Said like this.' });
  });
  it('refuses a voice clip without its transcript', () => {
    qwenVoice();
    for (const transcript of [undefined, ' \n']) {
      const clip = voiceClip(transcript);
      const message = refused({ name: clip });
      expect(message).toContain('[voice] name');
      expect(message).toContain(clip.replace(/wav$/, 'txt'));
    }
  });
  it('refuses a voice clip that is not there, and never uses its own instead', () => {
    qwenVoice();
    const clip = voiceClip('Words.');
    rmSync(clip);
    expect(refused({ name: clip })).toContain(`can't read the voice clip ${clip}`);
    expect(refused({ name: 'Samantha' })).toContain('[voice] name = "Samantha"');
  });
  it('says how to set up the model when it is missing', () => {
    const message = refused();
    const dir = join(process.env.QUAIL_DATA_DIR as string, 'voice', 'qwen3-tts');
    expect(message).toContain(`uv venv --python 3.12 "${dir}/.venv"`);
    expect(message).toContain('mlx-audio==0.6.13');
    expect(message).toContain(`hf" download ${QWEN_MODEL_ID} --local-dir "${dir}/model"`);
  });
  it('says how to set up the venv when only the model is there', () => {
    const set = qwenVoice();
    rmSync(set.python);
    expect(refused()).toContain('uv venv');
  });
  it('names the files a model folder lacks', () => {
    qwenVoice();
    const message = refused({ ttsModel: fakeQwenModel(['config.json']) });
    expect(message).toContain('model.safetensors, speech_tokenizer/model.safetensors');
    expect(message).toContain('[voice] ttsModel');
  });
  it('needs sox', () => {
    qwenVoice();
    vi.stubEnv('PATH', closedFolder());
    expect(refused()).toContain('brew install sox');
  });
  it('refuses a speed outside 0.8–1.3', () => {
    qwenVoice();
    for (const speed of [0.7, 1.4, Number.NaN]) expect(refused({ speed })).toContain('[voice] speed');
    for (const speed of [0.8, 1.3]) expect(resolveSpeech(voice({ speed })).ok).toBe(true);
  });
  it('says speech uses say when the engine is say', () => {
    expect(refused({ engine: 'say' })).toContain('engine = "say"');
  });
});

describe('/say', () => {
  it('names Qwen3-TTS and the voice it reads with', () => {
    qwenVoice();
    const notice = vi.fn();
    const session = { config: { voice: voice() } };
    cmdSay({ host: { session: () => session, notice }, arg: 'on' } as never);
    closeSpeech();
    expect(notice).toHaveBeenCalledWith(
      'Reading answers aloud with Qwen3-TTS (refined) — /say stop silences one, /say turns it off',
      'ok',
    );
  });
});

describe('voiceOutputCheck (doctor)', () => {
  it('names the engine and voice when Qwen3-TTS is ready', () => {
    qwenVoice();
    const c = voiceOutputCheck({ voice: voice() });
    expect(c).toEqual({ name: 'Voice output', status: 'ok', detail: 'qwen · refined' });
  });
  it('names the voice by its clip, and the speed when it is not the usual one', () => {
    qwenVoice();
    const c = voiceOutputCheck({ voice: voice({ name: voiceClip('Words.'), speed: 1.1 }) });
    expect(c.detail).toBe('qwen · mine · speed 1.1');
  });
  it('is informational, with the setup, when the model is missing', () => {
    const c = voiceOutputCheck({ voice: voice() });
    expect(c.status).toBe('ok');
    expect(c.detail).toContain(QWEN_MODEL_ID);
  });
  it('warns when a setting someone made never works', () => {
    qwenVoice();
    expect(voiceOutputCheck({ voice: voice({ ttsModel: fakeQwenModel(['config.json']) }) }).status).toBe('warn');
    expect(voiceOutputCheck({ voice: voice({ name: '/nowhere.wav' }) }).status).toBe('warn');
    expect(voiceOutputCheck({ voice: voice({ speed: 2 }) }).status).toBe('warn');
  });
  it('says so when the engine is say', () => {
    const c = voiceOutputCheck({ voice: voice({ engine: 'say' }) });
    expect(c.status).toBe('ok');
    expect(c.detail).toContain('say');
  });
});
