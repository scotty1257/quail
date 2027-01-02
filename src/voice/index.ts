import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { Config } from '../config';
import type { Source } from '../interaction/citations';
import { speechChunks } from '../interaction/spokentext';
import { shutdown as quailShutdown, type Shutdown } from '../shutdown';
import { osascriptBin } from '../util/osascript';
import { findExecutable } from './dictate';
import { speakable } from './speakable';
import {
  isVoiceClip,
  QWEN_SAMPLE_RATE,
  resolveSpeech,
  type Speech,
  type SpeechPlan,
  synthesize,
  warmSpeech,
  wavBytes,
} from './tts';

export { speakable };

type VoiceConfig = Config['voice'];

/** What `speak` uses besides the answer and the settings; tests pass a fake synthesizer so they never load the model. */
export interface SpeakDeps {
  synthesize?: (
    plan: SpeechPlan,
    text: string,
    o: { signal?: AbortSignal; onPcm?: (pcm: Int16Array) => void },
  ) => Promise<Speech>;
  platform?: NodeJS.Platform;
  shutdown?: Shutdown;
  /** What the answer's `[n]` refer to, so that it is heard where a fact comes from. */
  sources?: readonly Source[];
}

/**
 * sox `play` reading raw 16-bit mono PCM from stdin, so nothing touches the disk. `--ignore-length` is needed because
 * Node gives a child's stdin as a socket, not a pipe: sox takes the bytes waiting in it when it opens as the input's
 * full length, and exits while quail is still feeding it (measured: about 1 s played of a 4.6 s chunk).
 */
export function playArgs(sampleRate: number): string[] {
  return [
    '-q',
    '--ignore-length',
    '-t',
    'raw',
    '-r',
    String(sampleRate),
    '-e',
    'signed-integer',
    '-b',
    '16',
    '-c',
    '1',
    '-',
  ];
}

/** say's default rate in words per minute, which `rate` scales when say stands in for Qwen3-TTS. */
const SAY_WPM = 175;

/**
 * Arguments for macOS `say`. With engine = say, name is a say voice (a voice clip left from qwen means nothing to it)
 * and rate words per minute (below 50 means the system rate, as the default rate is 1). Falling back from Qwen3-TTS,
 * the name is its clip, and a small rate is taken as a factor on say's pace.
 */
export function sayArgs(v: VoiceConfig): string[] {
  if (v.engine === 'say') {
    const voice = v.name && !isVoiceClip(v.name) ? ['-v', v.name] : [];
    return [...voice, ...(v.rate >= 50 ? ['-r', String(Math.round(v.rate))] : [])];
  }
  const speed = v.rate > 0 ? v.rate : 1;
  return speed === 1 || speed > 4 ? [] : ['-r', String(Math.round(SAY_WPM * speed))];
}

/** The answer being read: stopping aborts it, and `done` settles once its player has exited. */
interface Reading {
  stop: AbortController;
  done: Promise<void>;
}

let reading: Reading | undefined;

/** Stop whatever is being read out: the player at once, and the chunks still to come. */
export function stopSpeaking() {
  reading?.stop.abort();
  reading = undefined;
}

/** Settles when the answer being read has finished or stopped (for tests and scripts). */
export function speechSettled(): Promise<void> {
  return reading?.done ?? Promise.resolve();
}

/**
 * Spawn `bin`, with a stdin to write to when `piped`; `exited` settles when it is gone, and `signal` kills it.
 * A failed write (the program has exited, or was killed) is ignored.
 */
function start(
  bin: string,
  args: string[],
  signal: AbortSignal,
  piped: boolean,
): { stdin?: Writable; exited: Promise<void> } {
  if (signal.aborted) return { exited: Promise.resolve() };
  let child: ChildProcess;
  try {
    child = spawn(bin, args, { stdio: [piped ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
  } catch {
    return { exited: Promise.resolve() };
  }
  const exited = new Promise<void>((resolve) => {
    const kill = () => child.kill('SIGTERM');
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', () => resolve());
    child.on('exit', () => {
      signal.removeEventListener('abort', kill);
      resolve();
    });
  });
  child.stdin?.on('error', () => {});
  return { stdin: child.stdin ?? undefined, exited };
}

/** Run `bin` and settle when it exits; `signal` kills it. stdin gets `input` when given. */
function run(bin: string, args: string[], signal: AbortSignal, input?: string): Promise<void> {
  const { stdin, exited } = start(bin, args, signal, input !== undefined);
  stdin?.end(input);
  return exited;
}

/** One chunk on its way to being heard. */
interface ChunkPlayer {
  /** Takes a piece of the audio as it is made. It never throws. */
  take(pcm: Int16Array): void;
  /** The chunk before this one has played: what is taken may be heard from now on. */
  begin(): void;
  /** The chunk is made, as `speech`: settles once it has played. */
  finish(speech: Speech): Promise<void>;
  /** The chunk can't be made: settles once what was already heard has played, with whether anything was. */
  fail(): Promise<boolean>;
}

type Player = (signal: AbortSignal) => ChunkPlayer;

/**
 * A chunk through one sox `play`, started with the first piece so that it is heard while the rest is still being made.
 * Pieces that arrive before `begin` (the chunk before is still playing) are held.
 */
function streamed(play: string, signal: AbortSignal): ChunkPlayer {
  const held: Buffer[] = [];
  let begun = false;
  let player: ReturnType<typeof start> | undefined;
  const flush = () => {
    if (!begun || !held.length || signal.aborted) return;
    player ??= start(play, playArgs(QWEN_SAMPLE_RATE), signal, true);
    for (const piece of held.splice(0)) player.stdin?.write(piece);
  };
  const end = async () => {
    player?.stdin?.end();
    await player?.exited;
  };
  return {
    take(pcm) {
      held.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      flush();
    },
    begin() {
      begun = true;
      flush();
    },
    finish: end,
    async fail() {
      await end();
      return player !== undefined;
    },
  };
}

/** A chunk through `afplay`, which only reads files: nothing is heard until the chunk is whole. */
function whole(afplay: string, sd: Shutdown, signal: AbortSignal): ChunkPlayer {
  return {
    take() {},
    begin() {},
    async finish(s) {
      if (signal.aborted || !s.pcm.length) return;
      // A temp WAV holds speech made from the user's answer: removed when played, or at shutdown if quail quits first.
      const dir = mkdtempSync(join(tmpdir(), 'quail-speech-'));
      const remove = () => rmSync(dir, { recursive: true, force: true });
      const unguard = sd.onShutdown(remove);
      try {
        const wav = join(dir, 'chunk.wav');
        writeFileSync(wav, wavBytes(s.pcm, s.sampleRate));
        await run(afplay, [wav], signal);
      } finally {
        unguard();
        remove();
      }
    },
    fail: async () => false,
  };
}

/** A way to play chunks, or undefined when there is none: sox `play` from stdin, else `afplay` from a temp WAV. */
function player(sd: Shutdown): Player | undefined {
  const play = findExecutable('play');
  if (play) return (signal) => streamed(play, signal);
  const afplay = findExecutable('afplay');
  return afplay ? (signal) => whole(afplay, sd, signal) : undefined;
}

/** Read `text` with macOS `say`, which pauses at a line's end; false where there is no `say`. */
function sayAloud(text: string, v: VoiceConfig, signal: AbortSignal, platform: NodeJS.Platform): Promise<void> | false {
  const say = platform === 'darwin' ? findExecutable('say') : undefined;
  if (!say || !text.trim()) return false;
  return run(say, sayArgs(v), signal, text);
}

/**
 * Read the chunks with the Qwen3-TTS voice: each is heard as it is made, and chunk N+1 is made while chunk N plays.
 * When none of the first chunk can be made (the model failed to load), the answer is read with `say` instead.
 */
async function readWithVoice(
  plan: SpeechPlan,
  chunks: readonly string[],
  v: VoiceConfig,
  play: Player,
  make: NonNullable<SpeakDeps['synthesize']>,
  signal: AbortSignal,
  platform: NodeJS.Platform,
): Promise<void> {
  const made = (i: number) => {
    const out = play(signal);
    const speech = make(plan, chunks[i], { signal, onPcm: out.take });
    speech.catch(() => {}); // a chunk made ahead and then not needed must not be an unhandled rejection
    return { out, speech };
  };
  let next: ReturnType<typeof made> | undefined = made(0);
  for (let i = 0; next && !signal.aborted; i++) {
    const { out, speech }: ReturnType<typeof made> = next;
    out.begin();
    let spoken: Speech;
    try {
      spoken = await speech;
    } catch {
      const heard = await out.fail();
      if (i === 0 && !heard && !signal.aborted) await (sayAloud(chunks.join('\n'), v, signal, platform) || undefined);
      return;
    }
    next = i + 1 < chunks.length && !signal.aborted ? made(i + 1) : undefined;
    await out.finish(spoken);
  }
}

/** Start loading the Qwen3-TTS voice in the background when it resolves (a few seconds, once). */
export function prepareSpeech(v: VoiceConfig): void {
  const r = resolveSpeech(v);
  if (r.ok) warmSpeech(r.plan);
}

/**
 * Read an answer aloud: with the Qwen3-TTS voice when its model resolves (and there is a player), else with macOS `say`.
 * A new answer interrupts the previous one. Returns false where nothing can speak, or for an answer with nothing to
 * say. It never throws: speech is best-effort and must not stop a turn.
 */
export function speak(markdown: string, v: VoiceConfig, deps: SpeakDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  stopSpeaking();
  const chunks = speechChunks(markdown, { sources: deps.sources });
  if (!chunks.length) return false;
  const stop = new AbortController();
  const resolved = resolveSpeech(v);
  const play = resolved.ok ? player(deps.shutdown ?? quailShutdown) : undefined;
  let done: Promise<void> | false;
  if (resolved.ok && play) {
    done = readWithVoice(resolved.plan, chunks, v, play, deps.synthesize ?? synthesize, stop.signal, platform);
  } else {
    done = sayAloud(chunks.join('\n'), v, stop.signal, platform);
  }
  if (!done) return false;
  const r: Reading = { stop, done: done.catch(() => {}) };
  reading = r;
  void r.done.then(() => {
    if (reading === r) reading = undefined;
  });
  return true;
}

/** AppleScript string literal. */
const asString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The osascript arguments for a Notification Center banner. */
export function notificationScript(title: string, subtitle: string, body: string): string[] {
  const oneLine = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);
  return [
    '-e',
    `display notification ${asString(oneLine(body, 200) || 'Done')} with title ${asString(oneLine(title, 60))} subtitle ${asString(oneLine(subtitle, 80))}`,
  ];
}

/** Show a macOS notification (no-op elsewhere). */
export function notify(title: string, subtitle: string, body: string) {
  const bin = process.platform === 'darwin' ? osascriptBin() : undefined;
  if (!bin) return;
  try {
    const child = spawn(bin, notificationScript(title, subtitle, body), { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}
