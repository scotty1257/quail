import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config';
import { shutdown as quailShutdown, type Shutdown } from '../shutdown';
import { osascriptBin } from '../util/osascript';
import { findExecutable } from './dictate';
import { speakable } from './speakable';
import {
  CARAMEL_VOICES,
  closeSpeech,
  resolveSpeech,
  type Speech,
  type SpeechPlan,
  speechChunks,
  synthesize,
  warmSpeech,
  wavBytes,
} from './tts';

export { speakable };

type VoiceConfig = Config['voice'];

/** What `speak` uses; tests pass a fake synthesizer so they never load the model. */
export interface SpeakDeps {
  synthesize?: (plan: SpeechPlan, text: string, o: { signal?: AbortSignal }) => Promise<Speech>;
  platform?: NodeJS.Platform;
  shutdown?: Shutdown;
}

/** sox `play` reading raw 16-bit mono PCM from stdin, so nothing touches the disk. */
export function playArgs(sampleRate: number): string[] {
  return ['-q', '-t', 'raw', '-r', String(sampleRate), '-e', 'signed-integer', '-b', '16', '-c', '1', '-'];
}

/** say's default rate in words per minute, which a Caramel-2 voice's natural pace roughly matches. */
const SAY_WPM = 175;

/**
 * Arguments for macOS `say`. With engine = say, name is a say voice and rate words per minute (below 50 means the
 * system rate, since the default rate of 1 is a Caramel-2 speed). Falling back from Caramel-2, its voice names mean
 * nothing to say, and the speed becomes words per minute.
 */
export function sayArgs(v: VoiceConfig): string[] {
  if (v.engine === 'say') {
    const voice = v.name && !CARAMEL_VOICES.includes(v.name) ? ['-v', v.name] : [];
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

/** Run `bin` and settle when it exits; `signal` kills it. stdin gets `input` when given. */
function run(bin: string, args: string[], signal: AbortSignal, input?: Buffer | string): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'] });
    } catch {
      return resolve();
    }
    const kill = () => child.kill('SIGTERM');
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', () => resolve());
    child.on('exit', () => {
      signal.removeEventListener('abort', kill);
      resolve();
    });
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** A way to play one chunk, or undefined when there is none: sox `play` from stdin, else `afplay` from a temp WAV. */
function player(sd: Shutdown): ((s: Speech, signal: AbortSignal) => Promise<void>) | undefined {
  const play = findExecutable('play');
  if (play) {
    return (s, signal) =>
      run(play, playArgs(s.sampleRate), signal, Buffer.from(s.pcm.buffer, s.pcm.byteOffset, s.pcm.byteLength));
  }
  const afplay = findExecutable('afplay');
  if (!afplay) return undefined;
  return async (s, signal) => {
    if (signal.aborted) return;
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
  };
}

/** Read `text` with macOS `say`; false where there is no `say`. */
function sayAloud(text: string, v: VoiceConfig, signal: AbortSignal, platform: NodeJS.Platform): Promise<void> | false {
  const say = platform === 'darwin' ? findExecutable('say') : undefined;
  if (!say || !text.trim()) return false;
  return run(say, sayArgs(v), signal, text);
}

/**
 * Read the chunks with Caramel-2: chunk N+1 is made while chunk N plays. When the first chunk can't be made (the model
 * failed to load), the answer is read with `say` instead.
 */
async function readWithCaramel(
  plan: SpeechPlan,
  markdown: string,
  v: VoiceConfig,
  play: (s: Speech, signal: AbortSignal) => Promise<void>,
  make: NonNullable<SpeakDeps['synthesize']>,
  signal: AbortSignal,
  platform: NodeJS.Platform,
): Promise<void> {
  const chunks = speechChunks(markdown);
  const made = (i: number) => {
    const p = make(plan, chunks[i], { signal });
    p.catch(() => {}); // a chunk made ahead and then not needed must not be an unhandled rejection
    return p;
  };
  let next: Promise<Speech> | undefined = made(0);
  for (let i = 0; next && !signal.aborted; i++) {
    let speech: Speech;
    try {
      speech = await next;
    } catch {
      if (i === 0 && !signal.aborted) await (sayAloud(speakable(markdown), v, signal, platform) || undefined);
      return;
    }
    if (signal.aborted) return;
    next = i + 1 < chunks.length ? made(i + 1) : undefined;
    if (speech.pcm.length) await play(speech, signal);
  }
}

/** Start loading the Caramel-2 voice in the background when it resolves (a few seconds, once). */
export function prepareSpeech(v: VoiceConfig): void {
  const r = resolveSpeech(v);
  if (r.ok) warmSpeech(r.plan);
}

/**
 * Read an answer aloud: with the Caramel-2 voice when its model resolves (and there is a player), else with macOS `say`.
 * A new answer interrupts the previous one. Returns false where nothing can speak, or for an answer with nothing to
 * say. It never throws: speech is best-effort and must not stop a turn.
 */
export function speak(markdown: string, v: VoiceConfig, deps: SpeakDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  stopSpeaking();
  const chunks = speechChunks(markdown);
  if (!chunks.length) return false;
  const stop = new AbortController();
  const resolved = resolveSpeech(v);
  const play = resolved.ok ? player(deps.shutdown ?? quailShutdown) : undefined;
  let done: Promise<void> | false;
  if (resolved.ok && play) {
    done = readWithCaramel(resolved.plan, markdown, v, play, deps.synthesize ?? synthesize, stop.signal, platform);
  } else {
    done = sayAloud(speakable(markdown), v, stop.signal, platform);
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
