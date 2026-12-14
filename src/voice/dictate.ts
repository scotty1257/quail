import { type ChildProcess, execFile, spawn } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Config } from '../config';
import { voiceDir } from '../paths';
import { shutdown as quailShutdown, type Shutdown } from '../shutdown';

/**
 * Voice input: record from the microphone with sox (`rec`) or ffmpeg, then transcribe on this machine with
 * whisper.cpp. Nothing is downloaded or sent anywhere; when a program or the model is missing, `resolveVoice` says
 * exactly what to install. The argument builders and the transcript cleanup are pure so they can be tested without a
 * microphone; the process handling is tested with fake programs on PATH.
 */

export type VoiceConfig = Config['voice'];

/** Everything needed to transcribe a WAV: whisper.cpp found on PATH and a model that starts like one. */
export interface TranscriptionPlan {
  whisper: string;
  model: string;
  language: string;
}

/** Everything needed to record and transcribe, with each program found on PATH. */
export interface VoicePlan extends TranscriptionPlan {
  recorder: 'sox' | 'ffmpeg';
  recorderPath: string;
  maxSeconds: number;
}

/** The default model: English-only, about 150 MB, quick enough on a laptop CPU for a sentence or two. */
const MODEL_FILE = 'ggml-base.en.bin';
export const MODEL_URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_FILE}`;

/** Where the model is looked for when `[voice] model` is empty (read when called, like every quail path). */
export const defaultVoiceModel = () => join(voiceDir(), MODEL_FILE);

/** Every ggml whisper model starts with these bytes (the magic 0x67676d6c, little-endian). */
const GGML_MAGIC = 'lmgg';

/**
 * Whether `path` starts like a whisper.cpp model. A failed download can save the server's error text (Hugging Face's
 * `Entry not found` is 15 bytes) under the model's name, and whisper.cpp then fails on every recording.
 */
export function isWhisperModel(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(GGML_MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.toString('latin1') === GGML_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A WAV header alone is 44 bytes: anything that size or smaller holds no audio. */
const WAV_HEADER_BYTES = 44;

/** whisper.cpp wants 16 kHz mono 16-bit PCM; `trim 0 N` makes sox stop by itself at the limit. */
export function soxArgs(wav: string, maxSeconds: number): string[] {
  return ['-q', '-c', '1', '-r', '16000', '-b', '16', wav, 'trim', '0', String(maxSeconds)];
}

/**
 * ffmpeg from the default microphone: avfoundation's default audio input on macOS (index 0 can be a virtual device
 * such as BlackHole), ALSA's default elsewhere.
 */
export function ffmpegArgs(wav: string, maxSeconds: number, platform: NodeJS.Platform): string[] {
  const input = platform === 'darwin' ? ['-f', 'avfoundation', '-i', ':default'] : ['-f', 'alsa', '-i', 'default'];
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...input,
    '-t',
    String(maxSeconds),
    '-ac',
    '1',
    '-ar',
    '16000',
    '-sample_fmt',
    's16',
    '-y',
    wav,
  ];
}

/** The recorder's arguments. */
export function recorderArgs(
  recorder: VoicePlan['recorder'],
  wav: string,
  maxSeconds: number,
  platform: NodeJS.Platform,
): string[] {
  return recorder === 'sox' ? soxArgs(wav, maxSeconds) : ffmpegArgs(wav, maxSeconds, platform);
}

/** whisper-cli: `-nt` drops the timestamps and `-np` the progress and model-loading chatter, leaving plain text. */
export function whisperArgs(model: string, wav: string, language: string): string[] {
  return ['-m', model, '-f', wav, '-nt', '-np', ...(language ? ['-l', language] : [])];
}

/**
 * The text whisper heard. It marks silence and noise with tags like `[BLANK_AUDIO]`, `[MUSIC]`, `(wind blowing)` or
 * `*cough*`, and starts each segment with a space; none of that belongs in a message.
 */
export function cleanTranscript(out: string): string {
  return out
    .replace(/\[\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}\]/g, ' ')
    .replace(/\[[^\]\n]*\]/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\([^)]*\)$/.test(line) && !/^\*[^*]*\*$/.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** An executable file on PATH (or at the path given), or undefined. */
export function findExecutable(name: string): string | undefined {
  const runnable = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes('/')) return runnable(name) ? name : undefined;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && runnable(join(dir, name))) return join(dir, name);
  }
  return undefined;
}

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

/** The recorders to try, in order, for the `recorder` setting. */
const RECORDERS: Record<VoiceConfig['recorder'], { recorder: VoicePlan['recorder']; bin: string }[]> = {
  auto: [
    { recorder: 'sox', bin: 'rec' },
    { recorder: 'ffmpeg', bin: 'ffmpeg' },
  ],
  sox: [{ recorder: 'sox', bin: 'rec' }],
  ffmpeg: [{ recorder: 'ffmpeg', bin: 'ffmpeg' }],
};

/** The program to install for what is missing, as one sentence. */
function installHint(needRecorder: boolean, needWhisper: boolean, v: VoiceConfig, platform: NodeJS.Platform): string {
  const recorderPkg = v.recorder === 'ffmpeg' ? 'ffmpeg' : 'sox';
  const pkgs = [needRecorder ? recorderPkg : '', needWhisper ? 'whisper-cpp' : ''].filter(Boolean);
  const names = [needRecorder ? recorderPkg : '', needWhisper ? 'whisper.cpp' : ''].filter(Boolean).join(' and ');
  const custom = needWhisper && v.whisper ? ` ([voice] whisper = "${v.whisper}" was not found)` : '';
  const how = platform === 'darwin' ? `brew install ${pkgs.join(' ')}` : `install ${names} with your package manager`;
  return `Voice input needs ${names}${custom}: ${how}`;
}

/**
 * Find the recorder, whisper.cpp and the model. Returns the plan, or a message naming every missing piece and how
 * to get it (quail never installs or downloads them itself).
 */
export function resolveVoice(
  v: VoiceConfig,
  platform: NodeJS.Platform = process.platform,
): { ok: true; plan: VoicePlan } | { ok: false; message: string } {
  if (!v.input) return { ok: false, message: 'Voice input is off ([voice] input = false in config.toml).' };
  if (platform === 'win32') return { ok: false, message: 'Voice input works on macOS and Linux only.' };
  const rec = RECORDERS[v.recorder] ?? RECORDERS.auto;
  const found = rec.map((r) => ({ ...r, path: findExecutable(r.bin) })).find((r) => r.path);
  const whisperNames = v.whisper ? [expandHome(v.whisper)] : ['whisper-cli', 'whisper-cpp'];
  const whisper = whisperNames.map(findExecutable).find(Boolean);
  const model = v.model ? expandHome(v.model) : defaultVoiceModel();
  const hasModel = existsSync(model);

  const validModel = hasModel && isWhisperModel(model);
  if (found && whisper && validModel) {
    return {
      ok: true,
      plan: {
        recorder: found.recorder,
        recorderPath: found.path as string,
        whisper,
        model,
        language: v.language,
        maxSeconds: v.maxSeconds,
      },
    };
  }
  const modelHint = v.model
    ? `the model ${model} does not exist: download one from https://huggingface.co/ggerganov/whisper.cpp or fix [voice] model`
    : `download the speech model ${MODEL_FILE} (about 150 MB) to ${model}: curl -fL --create-dirs -o "${model}" ${MODEL_URL}`;
  if (hasModel && !validModel) {
    const fix = v.model
      ? 'download one from https://huggingface.co/ggerganov/whisper.cpp or fix [voice] model'
      : `download it again: curl -fL -o "${model}" ${MODEL_URL}`;
    const problem = `Voice input can't use ${model}: ${model} is not a whisper model (a failed download?); ${fix}.`;
    if (found && whisper) return { ok: false, message: problem };
    return { ok: false, message: `${installHint(!found, !whisper, v, platform)}. ${problem}` };
  }
  if (found && whisper) return { ok: false, message: `Voice input needs a speech model: ${modelHint}.` };
  const install = installHint(!found, !whisper, v, platform);
  return { ok: false, message: hasModel ? `${install}.` : `${install}, then ${modelHint}.` };
}

/**
 * Find whisper.cpp and the model, without a recorder: for an engine whose audio comes from the owner's device (the
 * session hub's voice.transcribe), such as the Fly container, which has no microphone and no sox or ffmpeg. Off when
 * `[voice] input` is false, like the terminal's ctrl+t.
 */
export function resolveTranscription(
  v: VoiceConfig,
  platform: NodeJS.Platform = process.platform,
): { ok: true; plan: TranscriptionPlan } | { ok: false; message: string } {
  if (!v.input) return { ok: false, message: 'Voice input is off ([voice] input = false in config.toml).' };
  if (platform === 'win32') return { ok: false, message: 'Voice input works on macOS and Linux only.' };
  const whisperNames = v.whisper ? [expandHome(v.whisper)] : ['whisper-cli', 'whisper-cpp'];
  const whisper = whisperNames.map(findExecutable).find(Boolean);
  const model = v.model ? expandHome(v.model) : defaultVoiceModel();
  if (!whisper) return { ok: false, message: `${installHint(false, true, v, platform)}.` };
  if (!existsSync(model)) {
    const fix = v.model
      ? 'download one from https://huggingface.co/ggerganov/whisper.cpp or fix [voice] model'
      : `download ${MODEL_FILE} (about 150 MB): curl -fL --create-dirs -o "${model}" ${MODEL_URL}`;
    return { ok: false, message: `Voice input needs a speech model at ${model}: ${fix}.` };
  }
  if (!isWhisperModel(model)) {
    return { ok: false, message: `Voice input can't use ${model}: it is not a whisper model (a failed download?).` };
  }
  return { ok: true, plan: { whisper, model, language: v.language } };
}

/** A recording in progress. */
export interface Recording {
  /** The private temp folder holding the WAV; removed by `transcribe`, `cancel` or a failed `stop`. */
  dir: string;
  /** Settles when the recorder exits: stopped, cancelled, failed, or at the time limit. */
  exited: Promise<void>;
  /** Whether the recorder has exited (it stops itself at maxSeconds). */
  done: () => boolean;
  /** Stop recording and return the WAV path. Rejects, explaining why, when nothing usable was recorded. */
  stop: () => Promise<string>;
  /** Stop recording and throw the audio away. */
  cancel: () => void;
}

const MIC_HINT = 'On macOS, give your terminal microphone access in System Settings › Privacy & Security › Microphone.';

/** The last few lines a program printed to stderr, for an error message. */
const tail = (s: string) =>
  s
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-2)
    .join(' ');

const audioBytes = (wav: string) => {
  try {
    return statSync(wav).size;
  } catch {
    return 0;
  }
};

/**
 * Temp folders holding audio, each with a shutdown step that kills the program using it and removes it. Quitting
 * mid-dictation exits synchronously, so the async cleanup after a child exits would never run and the user's voice
 * would be left in the temp folder.
 */
const guarded = new Map<string, () => void>();

/** Guard `dir` until it is released: on shutdown, `kill` the program using it and remove it. Replaces an earlier guard. */
function guardDir(dir: string, sd: Shutdown, kill: () => void) {
  guarded.get(dir)?.();
  guarded.set(
    dir,
    sd.onShutdown(() => {
      kill();
      rmSync(dir, { recursive: true, force: true });
    }),
  );
}

/**
 * Guard a folder of audio that arrives from somewhere else (the hub's voice clips): quitting removes it, synchronously.
 * `releaseAudioDir` removes it sooner. `transcribe` takes the guard over while whisper reads the clip.
 */
export function guardAudioDir(dir: string, sd: Shutdown = quailShutdown): void {
  guardDir(dir, sd, () => {});
}

/** Remove a folder `guardAudioDir` guards, and its shutdown step. */
export function releaseAudioDir(dir: string): void {
  releaseDir(dir);
}

/** Remove an audio folder and drop its shutdown step. */
function releaseDir(dir: string) {
  guarded.get(dir)?.();
  guarded.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Throw a recording away: for a result that arrives after the user cancelled. */
export const discardRecording = (wav: string) => releaseDir(dirname(wav));

/**
 * Start recording. The recorder is stopped with SIGINT, which both sox and ffmpeg treat as "finish the file", so the
 * WAV header gets its final length; SIGKILL follows if it hasn't exited after a few seconds.
 */
export function startRecording(
  plan: VoicePlan,
  o: { platform?: NodeJS.Platform; shutdown?: Shutdown } = {},
): Recording {
  const dir = mkdtempSync(join(tmpdir(), 'quail-voice-'));
  const wav = join(dir, 'speech.wav');
  let stderr = '';
  let exited = false;
  let spawnError: Error | undefined;
  const remove = () => releaseDir(dir);
  let child: ChildProcess;
  try {
    child = spawn(
      plan.recorderPath,
      recorderArgs(plan.recorder, wav, plan.maxSeconds, o.platform ?? process.platform),
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
  } catch (e) {
    remove();
    throw e;
  }
  guardDir(dir, o.shutdown ?? quailShutdown, () => {
    if (!exited) child.kill('SIGKILL');
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const exitedP = new Promise<void>((resolve) => {
    child.on('error', (e) => {
      spawnError = e;
      exited = true;
      resolve();
    });
    child.on('exit', () => {
      exited = true;
      resolve();
    });
  });
  const halt = (signal: NodeJS.Signals) => {
    if (exited) return;
    child.kill(signal);
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    void exitedP.then(() => clearTimeout(force));
  };
  return {
    dir,
    exited: exitedP,
    done: () => exited,
    stop: async () => {
      halt('SIGINT');
      await exitedP;
      if (audioBytes(wav) > WAV_HEADER_BYTES) return wav;
      remove();
      const why = spawnError?.message ?? tail(stderr);
      throw new Error(
        why ? `The recorder stopped: ${why}. ${MIC_HINT}` : `Nothing was recorded. Check the microphone. ${MIC_HINT}`,
      );
    },
    cancel: () => {
      halt('SIGTERM');
      void exitedP.then(remove);
    },
  };
}

/** Transcribe a recording with whisper.cpp and remove its temp folder. `signal` cancels it. */
export function transcribe(
  plan: TranscriptionPlan,
  wav: string,
  signal?: AbortSignal,
  sd: Shutdown = quailShutdown,
): Promise<string> {
  const dir = dirname(wav);
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      plan.whisper,
      whisperArgs(plan.model, wav, plan.language),
      { encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024, signal },
      (err, stdout, stderr) => {
        releaseDir(dir);
        if (!err) return resolve(cleanTranscript(stdout));
        if (signal?.aborted) return reject(new Error('Transcription cancelled.'));
        reject(new Error(`whisper.cpp failed: ${tail(stderr) || err.message}`));
      },
    );
    guardDir(dir, sd, () => child.kill('SIGKILL'));
  });
}
