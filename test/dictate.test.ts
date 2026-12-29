import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/config/check';
import { voiceCheck } from '../src/doctor/voice';
import { Shutdown } from '../src/shutdown';
import {
  cleanTranscript,
  defaultVoiceModel,
  ffmpegArgs,
  findExecutable,
  MODEL_URL,
  recorderArgs,
  resolveTranscription,
  resolveVoice,
  soxArgs,
  startRecording,
  transcribe,
  whisperArgs,
} from '../src/voice/dictate';
import { closedFolder } from './helpers';

const voice = (over: Partial<typeof DEFAULTS.voice> = {}) => ({ ...DEFAULTS.voice, ...over });

/** A folder of fake executables, put first on PATH (with /bin and /usr/bin for sh and sleep). */
function fakeBin(scripts: Record<string, string>): string {
  const dir = closedFolder();
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  vi.stubEnv('PATH', `${dir}:/bin:/usr/bin`);
  return dir;
}

/** A model file that exists, at a path set in the config. */
function fakeModel(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'quail-model-')), 'ggml-base.en.bin');
  writeFileSync(path, 'lmgg model');
  return path;
}

// A recorder that writes a WAV-sized file to the path it is given and records until it is signalled. It traps the
// signals first and writes rec.ready last, so a test that waits for rec.ready (see `started`) never stops it before
// it has a file: a SIGINT that lands while a loaded machine is still starting the script kills it with no WAV.
const FAKE_REC = [
  "trap 'exit 0' INT TERM",
  'for a; do case "$a" in *.wav) out="$a";; esac; done',
  'echo "$@" > "$(dirname "$0")/rec.args"',
  'head -c 2000 /dev/zero > "$out"',
  ': > "$(dirname "$0")/rec.ready"',
  'while :; do sleep 0.05; done',
].join('\n');
const FAKE_WHISPER = [
  'echo "$@" > "$(dirname "$0")/whisper.args"',
  'echo " [BLANK_AUDIO]"',
  'echo " Fix the failing test"',
  'echo " in src/app.ts."',
].join('\n');

/**
 * Wait until a fake program in `dir` has written its `<name>.ready` marker. The bound is generous because a full
 * parallel run can take seconds to start a shell script; a fixed delay instead stops the program before it is ready.
 */
async function started(dir: string, name: string): Promise<void> {
  const marker = join(dir, `${name}.ready`);
  const deadline = Date.now() + 10_000;
  while (!existsSync(marker)) {
    if (Date.now() > deadline) throw new Error(`${name} did not start within 10 s`);
    await new Promise((res) => setTimeout(res, 10));
  }
}

/** A shutdown whose terminal is not a TTY, so running it writes nothing. */
const QUIET = { stdin: {}, stdout: { write: () => true } };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('argument builders', () => {
  it('records 16 kHz mono 16-bit with sox, stopping itself at the limit', () => {
    expect(soxArgs('/t/a.wav', 60)).toEqual([
      '-q',
      '-c',
      '1',
      '-r',
      '16000',
      '-b',
      '16',
      '/t/a.wav',
      'trim',
      '0',
      '60',
    ]);
  });
  it('records from the default microphone with ffmpeg on macOS and Linux', () => {
    const mac = ffmpegArgs('/t/a.wav', 30, 'darwin');
    expect(mac.slice(mac.indexOf('-f'), mac.indexOf('-f') + 4)).toEqual(['-f', 'avfoundation', '-i', ':default']);
    expect(mac).toContain('-t');
    expect(mac.at(-1)).toBe('/t/a.wav');
    expect(ffmpegArgs('/t/a.wav', 30, 'linux')).toContain('alsa');
  });
  it('picks the builder for the recorder', () => {
    expect(recorderArgs('sox', '/t/a.wav', 5, 'darwin')[0]).toBe('-q');
    expect(recorderArgs('ffmpeg', '/t/a.wav', 5, 'darwin')).toContain('avfoundation');
  });
  it('asks whisper.cpp for plain text, with the language unless it is auto', () => {
    expect(whisperArgs('/m.bin', '/t/a.wav', 'en')).toEqual([
      '-m',
      '/m.bin',
      '-f',
      '/t/a.wav',
      '-nt',
      '-np',
      '-l',
      'en',
    ]);
    expect(whisperArgs('/m.bin', '/t/a.wav', 'auto')).toEqual([
      '-m',
      '/m.bin',
      '-f',
      '/t/a.wav',
      '-nt',
      '-np',
      '-l',
      'auto',
    ]);
    expect(whisperArgs('/m.bin', '/t/a.wav', '')).toEqual(['-m', '/m.bin', '-f', '/t/a.wav', '-nt', '-np']);
  });
});

describe('cleanTranscript', () => {
  it('drops whisper markers and joins the lines', () => {
    expect(cleanTranscript(' [BLANK_AUDIO]\n Hello there.\n  How are you?\n')).toBe('Hello there. How are you?');
  });
  it('drops sound annotations and timestamps', () => {
    expect(cleanTranscript('[00:00:00.000 --> 00:00:02.000]   Run the tests\n(wind blowing)\n[MUSIC]\n*cough*')).toBe(
      'Run the tests',
    );
  });
  it('is empty for silence', () => {
    expect(cleanTranscript(' [BLANK_AUDIO]\n')).toBe('');
    expect(cleanTranscript('[ Silence ]\n')).toBe('');
  });
});

describe('findExecutable', () => {
  it('finds a program on PATH, and an absolute path as is', () => {
    const dir = fakeBin({ 'whisper-cli': 'exit 0' });
    expect(findExecutable('whisper-cli')).toBe(join(dir, 'whisper-cli'));
    expect(findExecutable(join(dir, 'whisper-cli'))).toBe(join(dir, 'whisper-cli'));
    expect(findExecutable('rec')).toBeUndefined();
  });
});

describe('resolveVoice', () => {
  it('names every missing piece and the install command', () => {
    fakeBin({});
    const r = resolveVoice(voice(), 'darwin');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('brew install sox whisper-cpp');
    expect(r.message).toContain('ggml-base.en.bin');
    expect(r.message).toContain(defaultVoiceModel());
    expect(r.message).toContain(MODEL_URL);
  });
  it('defaults the model to the data folder', () => {
    expect(defaultVoiceModel()).toBe(join(process.env.QUAIL_DATA_DIR as string, 'voice', 'ggml-base.en.bin'));
  });
  it('explains just the model when the programs are there', () => {
    fakeBin({ rec: 'exit 0', 'whisper-cli': 'exit 0' });
    const r = resolveVoice(voice(), 'darwin');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).not.toContain('brew install');
    expect(r.message).toContain('curl');
  });
  it('uses sox, then ffmpeg, and the older whisper-cpp name', () => {
    const model = fakeModel();
    const dir = fakeBin({ ffmpeg: 'exit 0', 'whisper-cpp': 'exit 0' });
    const r = resolveVoice(voice({ model }), 'darwin');
    expect(r).toEqual({
      ok: true,
      plan: {
        recorder: 'ffmpeg',
        recorderPath: join(dir, 'ffmpeg'),
        whisper: join(dir, 'whisper-cpp'),
        model,
        language: 'en',
        maxSeconds: 60,
      },
    });
  });
  it('keeps to the recorder the config names', () => {
    fakeBin({ ffmpeg: 'exit 0', 'whisper-cli': 'exit 0' });
    const r = resolveVoice(voice({ model: fakeModel(), recorder: 'sox' }), 'darwin');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('sox');
  });
  it('refuses a model file that is not a whisper model, such as a saved download error', () => {
    fakeBin({ rec: 'exit 0', 'whisper-cli': 'exit 0' });
    const model = fakeModel();
    writeFileSync(model, 'Entry not found');
    const r = resolveVoice(voice({ model }), 'darwin');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain(`${model} is not a whisper model`);
    expect(r.message).toContain('download');
  });
  it('is off when [voice] input is false', () => {
    const r = resolveVoice(voice({ input: false }), 'darwin');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('input = false');
  });
});

describe('resolveTranscription (the hub: audio comes from the device)', () => {
  it('needs no recorder, only whisper.cpp and a whisper model', () => {
    const model = fakeModel();
    const dir = fakeBin({ 'whisper-cli': 'exit 0' });
    expect(resolveTranscription(voice({ model }), 'linux')).toEqual({
      ok: true,
      plan: { whisper: join(dir, 'whisper-cli'), model, language: 'en' },
    });
  });
  it('says what is missing: whisper.cpp, the model, or a model that is not one', () => {
    fakeBin({});
    const none = resolveTranscription(voice({ model: fakeModel() }), 'linux');
    expect(!none.ok && none.message).toContain('whisper.cpp');
    fakeBin({ 'whisper-cli': 'exit 0' });
    const missing = resolveTranscription(voice(), 'linux');
    expect(!missing.ok && missing.message).toContain(MODEL_URL);
    const model = fakeModel();
    writeFileSync(model, 'Entry not found');
    const bad = resolveTranscription(voice({ model }), 'linux');
    expect(!bad.ok && bad.message).toContain('not a whisper model');
  });
  it('is off when [voice] input is false', () => {
    fakeBin({ 'whisper-cli': 'exit 0' });
    const r = resolveTranscription(voice({ input: false, model: fakeModel() }), 'linux');
    expect(!r.ok && r.message).toContain('input = false');
  });
});

describe('recording and transcribing (fake programs)', { timeout: 20_000 }, () => {
  it('records until stopped, transcribes, and removes the audio', async () => {
    const dir = fakeBin({ rec: FAKE_REC, 'whisper-cli': FAKE_WHISPER });
    const r = resolveVoice(voice({ model: fakeModel(), maxSeconds: 10 }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const rec = startRecording(r.plan, { shutdown: new Shutdown(QUIET) });
    await started(dir, 'rec');
    const wav = await rec.stop();
    expect(existsSync(wav)).toBe(true);
    expect(readFileSync(join(dir, 'rec.args'), 'utf8')).toContain('trim 0 10');
    const text = await transcribe(r.plan, wav, undefined, new Shutdown(QUIET));
    expect(text).toBe('Fix the failing test in src/app.ts.');
    expect(readFileSync(join(dir, 'whisper.args'), 'utf8')).toContain('-nt -np -l en');
    expect(existsSync(dirname(wav))).toBe(false);
  });
  it('cancelling stops the recorder and removes the audio', async () => {
    const dir = fakeBin({ rec: FAKE_REC, 'whisper-cli': FAKE_WHISPER });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const rec = startRecording(r.plan, { shutdown: new Shutdown(QUIET) });
    await started(dir, 'rec');
    rec.cancel();
    await rec.exited;
    expect(existsSync(rec.dir)).toBe(false);
  });
  it('says what went wrong when the recorder fails', async () => {
    fakeBin({ rec: 'echo "can not open audio device" >&2; exit 1', 'whisper-cli': FAKE_WHISPER });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const rec = startRecording(r.plan, { shutdown: new Shutdown(QUIET) });
    await rec.exited;
    await expect(rec.stop()).rejects.toThrow(/can not open audio device[\s\S]*Microphone/);
  });
  it('says what went wrong when whisper fails', async () => {
    const dir = fakeBin({ rec: FAKE_REC, 'whisper-cli': 'echo "failed to load model" >&2; exit 3' });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const rec = startRecording(r.plan, { shutdown: new Shutdown(QUIET) });
    await started(dir, 'rec');
    const wav = await rec.stop();
    await expect(transcribe(r.plan, wav, undefined, new Shutdown(QUIET))).rejects.toThrow('failed to load model');
    expect(existsSync(dirname(wav))).toBe(false);
  });
});

describe('audio is never left behind', { timeout: 20_000 }, () => {
  // A program that ignores SIGINT and SIGTERM, like a recorder or whisper stuck on a device.
  // It writes `<its name>.ready` once it is ignoring them.
  const STUBBORN = [
    "trap '' INT TERM",
    'for a; do case "$a" in *.wav) head -c 2000 /dev/zero > "$a";; esac; done',
    ': > "$0.ready"',
    'while :; do sleep 0.05; done',
  ].join('\n');

  it('quitting mid-recording kills the recorder and removes the audio, synchronously', async () => {
    const dir = fakeBin({ rec: STUBBORN, 'whisper-cli': FAKE_WHISPER });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const sd = new Shutdown(QUIET);
    const rec = startRecording(r.plan, { shutdown: sd });
    await started(dir, 'rec');
    sd.run();
    expect(existsSync(rec.dir)).toBe(false);
    await rec.exited;
  });

  it('quitting mid-transcription kills whisper and removes the audio', async () => {
    const dir = fakeBin({ rec: FAKE_REC, 'whisper-cli': STUBBORN });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const sd = new Shutdown(QUIET);
    const rec = startRecording(r.plan, { shutdown: sd });
    await started(dir, 'rec');
    const wav = await rec.stop();
    const done = transcribe(r.plan, wav, undefined, sd).catch((e: Error) => e);
    await started(dir, 'whisper-cli');
    sd.run();
    expect(existsSync(dirname(wav))).toBe(false);
    expect(await done).toBeInstanceOf(Error);
  });

  it('a finished transcription drops its shutdown step', async () => {
    const dir = fakeBin({ rec: FAKE_REC, 'whisper-cli': FAKE_WHISPER });
    const r = resolveVoice(voice({ model: fakeModel() }), 'darwin');
    if (!r.ok) throw new Error(r.message);
    const sd = new Shutdown(QUIET);
    const steps = vi.spyOn(sd, 'onShutdown');
    const rec = startRecording(r.plan, { shutdown: sd });
    await started(dir, 'rec');
    await transcribe(r.plan, await rec.stop(), undefined, sd);
    expect(steps).toHaveBeenCalledTimes(2);
    expect((sd as unknown as { steps: unknown[] }).steps).toEqual([]);
  });

  it('removes the temp folder when the recorder cannot be started', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'quail-tmp-'));
    vi.stubEnv('TMPDIR', tmp);
    const plan = {
      recorder: 'sox' as const,
      recorderPath: '/bin/sh',
      whisper: '/bin/sh',
      model: '/m',
      language: 'en',
      maxSeconds: Number.NaN,
    };
    // A NUL byte in an argument makes spawn throw before any process starts.
    expect(() => startRecording({ ...plan, recorderPath: 'rec\0' }, { shutdown: new Shutdown(QUIET) })).toThrow();
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe('[voice] config', () => {
  const check = (raw: Record<string, unknown>) =>
    validateConfig(structuredClone(raw), DEFAULTS as unknown as Record<string, unknown>);
  it('accepts the input keys and rejects a bad recorder or limit', () => {
    expect(check({ voice: { input: true, recorder: 'ffmpeg', whisper: 'whisper-cli', language: 'auto' } })).toEqual([]);
    expect(check({ voice: { recorder: 'mic', maxSeconds: 0 } }).map((i) => i.path)).toEqual([
      'voice.recorder',
      'voice.maxSeconds',
    ]);
  });
});

/** The fix voice setup names: brew on macOS, the system's package manager elsewhere. */
const INSTALL_HINT = /brew install sox whisper-cpp|install sox and whisper\.cpp with your package manager/;

describe('voiceCheck (doctor)', () => {
  it('is informational, with the fix, when voice input is not set up', () => {
    fakeBin({});
    const c = voiceCheck({ voice: voice() } as never);
    expect(c.status).toBe('ok');
    // brew on macOS, the package manager elsewhere (CI runs on Linux).
    expect(c.detail).toMatch(INSTALL_HINT);
  });
  it('warns about a model file that is not a whisper model', () => {
    fakeBin({ rec: 'exit 0', 'whisper-cli': 'exit 0' });
    const model = fakeModel();
    writeFileSync(model, 'Entry not found');
    const c = voiceCheck({ voice: voice({ model }) } as never);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('not a whisper model');
  });
  it('names the tools it found', () => {
    fakeBin({ rec: 'exit 0', 'whisper-cli': 'exit 0' });
    const c = voiceCheck({ voice: voice({ model: fakeModel() }) } as never);
    expect(c.detail).toContain('ctrl+t');
    expect(c.detail).toContain('sox');
  });
});
