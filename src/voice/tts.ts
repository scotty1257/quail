import { type ChildProcess, type StdioOptions, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config';
import { voiceDir } from '../paths';
import { realRoot } from '../pathutil';
import { type Confinement, confinement } from '../sandbox';
import { childEnv } from '../util/childenv';
import { findExecutable } from './dictate';
import { speakable } from './speakable';

/**
 * Voice output: Qwen3-TTS (1.7B Base, 8-bit, through mlx-audio) copying the voice of a short reference clip, made on
 * this machine through a persistent Python subprocess (src/voice/quail_tts.py) that keeps the model loaded and streams
 * the audio back. quail's own voice is the clip in assets/voice; `[voice] name` points at another. The audio is 24 kHz,
 * the model's own rate, which also lets the WAV of a 200-character chunk fit one protocol frame. Chunks are one short
 * sentence or clause, so that the first one plays sooner. The text helpers are pure so the tests never load the model;
 * the helper is spawned only when speech is first made.
 */

type VoiceConfig = Config['voice'];

/** The model on Hugging Face. quail runs it from a folder it was downloaded to, and never downloads it itself. */
export const QWEN_MODEL_ID = 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit';

/** The rate of the model's audio and of the helper's frames. */
export const QWEN_SAMPLE_RATE = 24000;

/** `[voice] speed`: how fast the voice talks, as a tempo over the model's own pace. */
export const DEFAULT_SPEED = 1.06;

/** The version whose `generate` the helper is written for. */
const MLX_AUDIO = 'mlx-audio==0.6.13';

/** What a model folder holds: fewer, and mlx-audio would go to the network for the rest. */
const MODEL_FILES = ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors'];

const qwenDir = () => join(voiceDir(), 'qwen3-tts');

/** Where the model is looked for when `[voice] ttsModel` is empty (read when called, like every quail path). */
export const defaultTtsModel = () => join(qwenDir(), 'model');

/** The venv that holds mlx-audio; the helper runs with its python. */
export const qwenVenv = () => join(qwenDir(), '.venv');

/** quail's own voice: the clip packed beside the bundle, else the one in a source checkout. */
export function defaultVoiceClip(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const packed = join(here, 'voice', 'refined.wav');
  const checkout = join(here, '..', '..', 'assets', 'voice', 'refined.wav');
  return !existsSync(packed) && existsSync(checkout) ? checkout : packed;
}

/**
 * The longest chunk `speechChunks` gives: one chunk's WAV must fit a protocol frame, so it matches the protocol's
 * VOICE_LIMITS.speechChars (a test keeps the two in step; this module doesn't import the protocol).
 */
export const MAX_CHUNK = 200;

/** Everything needed to make speech. */
export interface SpeechPlan {
  /** The model folder. */
  model: string;
  /** The venv's python, which runs the helper. */
  python: string;
  /** sox, which gives the voice its delivery inside the helper. */
  sox: string;
  /** The clip whose voice the model copies. */
  refAudio: string;
  /** What is said in that clip. */
  refText: string;
  /** Tempo, 0.8–1.3. */
  speed: number;
}

/** 16-bit mono PCM. */
export interface Speech {
  pcm: Int16Array;
  sampleRate: number;
}

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

/** Whether a `[voice] name` names a clip for Qwen3-TTS rather than a macOS voice for say. */
export const isVoiceClip = (name: string) => name.includes('/') || name.toLowerCase().endsWith('.wav');

/** The voice as quail names it to the owner: the clip's file name without its extension. */
export const voiceName = (plan: SpeechPlan) => basename(plan.refAudio, extname(plan.refAudio));

/** A clip and its transcript, or why they can't be used: never quail's own voice in place of one that was asked for. */
function readVoice(name: string): { ok: true; refAudio: string; refText: string } | { ok: false; message: string } {
  const refAudio = name ? expandHome(name) : defaultVoiceClip();
  const transcript = `${refAudio.slice(0, refAudio.length - extname(refAudio).length)}.txt`;
  const which = name ? `[voice] name = "${name}"` : "quail's own voice ([voice] name is empty)";
  const fix = name
    ? 'Set [voice] name to a WAV with its transcript in a .txt beside it, or clear it.'
    : 'Set [voice] name to a WAV with its transcript in a .txt beside it.';
  try {
    if (!statSync(refAudio).isFile()) throw new Error('not a file');
    accessSync(refAudio, constants.R_OK);
  } catch {
    return { ok: false, message: `${which}: can't read the voice clip ${refAudio}. ${fix}` };
  }
  let refText = '';
  try {
    refText = readFileSync(transcript, 'utf8').trim();
  } catch {}
  if (!refText) {
    return { ok: false, message: `${which}: can't read the clip's transcript, ${transcript}. ${fix}` };
  }
  return { ok: true, refAudio, refText };
}

/** What to say when the model or the venv is missing: the one command that sets both up. */
function setupMessage(missing: string[]): string {
  const dir = qwenDir();
  const get = `mkdir -p "${dir}" && uv venv --python 3.12 "${dir}/.venv" && uv pip install --python "${dir}/.venv/bin/python" ${MLX_AUDIO} && "${dir}/.venv/bin/hf" download ${QWEN_MODEL_ID} --local-dir "${dir}/model"`;
  const what = existsSync(dir)
    ? `The Qwen3-TTS voice in ${dir} is incomplete (it lacks ${missing.join(', ')}): set it up again`
    : `The Qwen3-TTS voice is not installed: set it up (about 3.1 GB) in ${dir}`;
  return `${what} with ${get}`;
}

/**
 * Find the voice, the model, its venv and sox. Returns the plan, or a message saying exactly how to get what is
 * missing or what to set (quail never downloads anything itself).
 */
export function resolveSpeech(v: VoiceConfig): { ok: true; plan: SpeechPlan } | { ok: false; message: string } {
  if (v.engine === 'say') return { ok: false, message: 'Answers are read with macOS say ([voice] engine = "say").' };
  if (!(v.speed >= 0.8 && v.speed <= 1.3)) {
    return { ok: false, message: `[voice] speed = ${v.speed} is out of range. Set it from 0.8 to 1.3.` };
  }
  const voice = readVoice(v.name);
  if (!voice.ok) return voice;
  const model = v.ttsModel ? expandHome(v.ttsModel) : defaultTtsModel();
  const missing = MODEL_FILES.filter((f) => !existsSync(join(model, f)));
  if (v.ttsModel && missing.length) {
    return {
      ok: false,
      message: `[voice] ttsModel = "${v.ttsModel}" is not a Qwen3-TTS model folder: it lacks ${missing.join(', ')}. Point it at a folder holding ${QWEN_MODEL_ID}, or clear it.`,
    };
  }
  const python = join(qwenVenv(), 'bin', 'python');
  const lacking = [...missing.map((f) => `model/${f}`), ...(existsSync(python) ? [] : ['.venv/bin/python'])];
  if (lacking.length) return { ok: false, message: setupMessage(lacking) };
  const sox = findExecutable('sox');
  if (!sox) return { ok: false, message: 'The Qwen3-TTS voice needs sox: install it with brew install sox.' };
  const { refAudio, refText } = voice;
  return { ok: true, plan: { model, python, sox, refAudio, refText, speed: v.speed } };
}

// ——— Chunks ———

/** Words a period follows without ending the sentence. */
const ABBREVIATIONS = new Set([
  'e.g',
  'i.e',
  'etc',
  'vs',
  'mr',
  'mrs',
  'ms',
  'dr',
  'st',
  'jr',
  'sr',
  'prof',
  'approx',
  'fig',
  'no',
  'cf',
  'inc',
  'ltd',
]);

/** Split one line into sentences: after . ! ? or an ellipsis, followed by a space, unless the period is an abbreviation's. */
function lineSentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  const end = /([.!?]+|…)["')\]”’]*(?=\s+(\S))/g;
  for (let m = end.exec(line); m; m = end.exec(line)) {
    const stop = m.index + m[0].length;
    const mark = m[1];
    const next = m[2];
    if (mark === '.' || mark === '…' || mark === '...') {
      const word = line.slice(start, m.index).split(/\s+/).pop() ?? '';
      if (mark === '.' && ABBREVIATIONS.has(word.toLowerCase().replace(/^[("'“]+/, ''))) continue;
      // An initial ("J. R. R. Tolkien") or a lower-case word after an ellipsis carries the sentence on.
      if (mark === '.' && /^[A-Za-z]$/.test(word)) continue;
      if (/[a-z]/.test(next)) continue;
    }
    out.push(line.slice(start, stop).trim());
    start = stop;
  }
  out.push(line.slice(start).trim());
  return out.filter(Boolean);
}

/** Break `text` at spaces into pieces of at most `max` characters (a single longer word is cut). */
function atSpaces(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    for (let w = word; w; w = w.slice(max)) {
      const piece = w.slice(0, max);
      if (cur && cur.length + 1 + piece.length > max) {
        out.push(cur);
        cur = piece;
      } else cur = cur ? `${cur} ${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** A sentence longer than `max`, packed into clauses split after commas, semicolons and colons, then at spaces. */
function packClauses(sentence: string, max: number): string[] {
  const clauses = sentence.split(/(?<=[,;:])\s+/).flatMap((c) => (c.length > max ? atSpaces(c, max) : [c]));
  const out: string[] = [];
  let cur = '';
  for (const c of clauses) {
    if (cur && cur.length + 1 + c.length > max) {
      out.push(cur);
      cur = c;
    } else cur = cur ? `${cur} ${c}` : c;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * An answer as the pieces to make speech from, in order: `speakable` (no code, no markup), then one sentence each,
 * with a sentence longer than `max` split at commas and semicolons. Each line (a list item, a heading) is its own
 * sentence. Short pieces matter: the first audio can play once the first piece is made.
 */
export function speechChunks(markdown: string, max = MAX_CHUNK): string[] {
  const chunks = speakable(markdown)
    .split('\n')
    .flatMap(lineSentences)
    .flatMap((s) => (s.length > max ? packClauses(s, max) : [s]));
  return [...firstClause(chunks[0] ?? ''), ...chunks.slice(1)].filter(Boolean);
}

/** A first chunk longer than this is split at its first clause: nothing plays until the first chunk is made. */
const FIRST_CHUNK = 60;

/**
 * The first chunk, split after its first comma, semicolon or colon when it is long. Nothing plays until the first
 * chunk is made, so a short one brings the first audio forward. A clause of fewer than 20 characters ("Yes, ...") is
 * kept with what follows.
 */
function firstClause(chunk: string): string[] {
  if (chunk.length <= FIRST_CHUNK) return [chunk];
  const m = /^(.{20,}?[,;:])\s+(\S.*)$/s.exec(chunk);
  return m ? [m[1], m[2]] : [chunk];
}

// ——— Text ———

/**
 * Text as the voice should hear it. Numbers, versions, paths and code identifiers are left to the model; a minute with
 * a leading zero is written the way it is said aloud, "oh five" or "o'clock". That is the one rewrite.
 */
export function speechText(text: string): string {
  return text.replace(/(?<![\d:])(\d{1,2}):0(\d)\b(?!:)/g, (_, h, m) => (m === '0' ? `${h} o'clock` : `${h} oh ${m}`));
}

// ——— Audio ———

/** Float samples as 16-bit PCM, clipped to ±1. */
export function pcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    out[i] = Math.sign(x) * Math.round(Math.abs(x) * 32767); // symmetric, so silence stays centred
  }
  return out;
}

/** A 16-bit mono WAV file holding `pcm`. */
export function wavBytes(pcm: Int16Array, sampleRate: number): Buffer {
  const data = pcm.length * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(data, 40);
  for (let i = 0; i < pcm.length; i++) wav.writeInt16LE(pcm[i], 44 + i * 2);
  return wav;
}

// ——— The engine ———

/** The Python helper's source: beside this module in a source checkout, or copied next to the bundle as dist/quail_tts.py. */
function helperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'quail_tts.py'), join(here, '..', '..', 'src', 'voice', 'quail_tts.py')];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('the Qwen3-TTS helper is missing (looked for quail_tts.py)');
  return found;
}

/**
 * What puts the helper in a sandbox: only temp folders and caches are open, and there is no network. Its Python is the
 * one of the voice's .venv, which leads to where uv keeps it, in ~/.local/share/uv. A command may write there, so a
 * program that it left would run at the next answer with all that the owner may do. The helper needs no more than this:
 * it reads the model and the clip, and sends the audio on its standard output.
 */
const helperSandbox = (): Confinement => confinement(realRoot(tmpdir()), [], { isOffline: true });

/** A request waiting on the helper: its PCM chunks so far, and how to settle it. */
interface Pending {
  resolve: (speech: Speech) => void;
  reject: (e: unknown) => void;
  signal: AbortSignal;
  /** The listener on `signal`, taken off once the request is settled: the pieces of one answer share a signal. */
  onAbort: () => void;
  chunks: Int16Array[];
  /** Given each piece of the audio as it arrives. */
  onPcm?: (pcm: Int16Array) => void;
  /** What onPcm threw: the request is rejected with it once the helper has finished with the request. */
  failure?: { error: unknown };
}

/**
 * One persistent helper for a plan. It loads the model once (the R frame) and answers one request at a
 * time; quail's queue in `synthesize` keeps requests serial, so a single pending slot is enough. Aborting a request
 * sends SIGINT, which the helper answers with a C frame and then keeps reading, so the loaded model survives.
 */
class VoiceHelper {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private readyResolve?: () => void;
  private readyReject?: (e: Error) => void;
  private buffer = Buffer.alloc(0);
  private pending?: Pending;
  private stderr = '';

  constructor(private readonly plan: SpeechPlan) {}

  /** Spawn the helper and settle when it has loaded the model. */
  start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      let child: ChildProcess;
      try {
        const { words, env } = helperSandbox();
        const [program = '', ...args] = [...words, this.plan.python, helperPath(), this.plan.model];
        const stdio: StdioOptions = ['pipe', 'pipe', 'pipe'];
        child = spawn(program, args, { stdio, env: childEnv({ ...env, QUAIL_SOX: this.plan.sox }) });
      } catch (e) {
        reject(e);
        return;
      }
      this.child = child;
      child.stderr?.on('data', (d: Buffer) => {
        this.stderr = (this.stderr + d.toString()).slice(-4000);
      });
      child.on('error', (e) => {
        this.readyReject?.(e);
        this.readyReject = undefined;
        this.failPending(e);
      });
      child.on('exit', (code) => {
        const why = `the voice helper stopped (${code ?? 'signal'})${this.stderr ? `: ${this.stderr.trim()}` : ''}`;
        this.readyReject?.(new Error(why));
        this.readyReject = undefined;
        this.ready = undefined;
        this.child = undefined;
        this.failPending(new Error(why));
      });
      child.stdout?.on('data', (d: Buffer) => this.onData(d));
    });
    return this.ready;
  }

  /**
   * Make speech for one chunk, in the voice of `plan`'s clip. `signal` stops it, rejecting with an AbortError.
   */
  async synthesize(
    plan: SpeechPlan,
    text: string,
    signal: AbortSignal,
    onPcm?: (pcm: Int16Array) => void,
  ): Promise<Speech> {
    signal.throwIfAborted();
    await this.start();
    signal.throwIfAborted();
    return new Promise<Speech>((resolve, reject) => {
      // The helper answers a SIGINT with a C frame and keeps the model loaded.
      const onAbort = () => this.child?.kill('SIGINT');
      this.pending = { resolve, reject, signal, onAbort, chunks: [], onPcm };
      signal.addEventListener('abort', onAbort, { once: true });
      const request = { text, ref_audio: plan.refAudio, ref_text: plan.refText, speed: plan.speed };
      this.child?.stdin?.write(`${JSON.stringify(request)}\n`);
    });
  }

  /** Stop the helper for good (on shutdown). */
  close() {
    this.child?.kill('SIGTERM');
    this.child = undefined;
  }

  private onData(d: Buffer) {
    this.buffer = Buffer.concat([this.buffer, d]);
    while (this.buffer.length >= 4) {
      const n = this.buffer.readUInt32LE(0);
      if (this.buffer.length < 4 + n) break;
      const kind = String.fromCharCode(this.buffer[4]);
      const payload = this.buffer.subarray(5, 4 + n);
      this.buffer = this.buffer.subarray(4 + n);
      this.onFrame(kind, payload);
    }
  }

  private onFrame(kind: string, payload: Buffer) {
    if (kind === 'R') {
      this.readyResolve?.();
      this.readyResolve = undefined;
      return;
    }
    const p = this.pending;
    if (!p) return;
    if (kind === 'W') {
      // Copy into a fresh buffer: the payload may start at an odd offset in the read buffer, which Int16Array refuses.
      const copy = Buffer.from(payload);
      const pcm = new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength / 2);
      p.chunks.push(pcm);
      this.hand(p, pcm);
    } else if (kind === 'D') {
      this.settle(p, () => p.resolve({ pcm: concat(p.chunks), sampleRate: QWEN_SAMPLE_RATE }));
    } else if (kind === 'E') {
      this.settle(p, () => p.reject(new Error(payload.toString('utf8'))));
    } else if (kind === 'C') {
      this.settle(p, () => p.reject(new DOMException('aborted', 'AbortError')));
    }
  }

  /**
   * Give a piece to the request's listener, unless it is stopped or has failed: what was already on its way is not to
   * be heard. A listener that throws would otherwise leave the request pending, and every later one queued behind it.
   * The helper is interrupted as for an abort, and the request stays pending until the helper answers, so that none of
   * its frames is taken for the next one's.
   */
  private hand(p: Pending, pcm: Int16Array) {
    if (p.signal.aborted || p.failure) return;
    try {
      p.onPcm?.(pcm);
    } catch (error) {
      p.failure = { error };
      this.child?.kill('SIGINT');
    }
  }

  private settle(p: Pending, done: () => void) {
    if (this.pending === p) this.pending = undefined;
    p.signal.removeEventListener('abort', p.onAbort);
    if (p.failure) p.reject(p.failure.error);
    else done();
  }

  private failPending(e: Error) {
    const p = this.pending;
    if (p) this.settle(p, () => p.reject(e));
  }
}

/**
 * The helper that is loaded, keyed by its model, voice and speed. There is only ever one: each holds its own copy of
 * the model (about 4 GB), so asking for another, after a change in Settings, closes the one before.
 */
const clients = new Map<string, VoiceHelper>();

const clientKey = (plan: SpeechPlan) => `${plan.model}|${plan.refAudio}|${plan.speed}`;

/** The key of the helper making speech now, which `warmSpeech` must not close under it. */
let speaking: string | undefined;

function client(plan: SpeechPlan): VoiceHelper {
  const key = clientKey(plan);
  let c = clients.get(key);
  if (!c) {
    closeSpeech();
    c = new VoiceHelper(plan);
    clients.set(key, c);
  }
  return c;
}

/** Start loading the model in the background, so the first answer read aloud doesn't wait for it. */
export function warmSpeech(plan: SpeechPlan): void {
  // Loading another now would cut the sentence being made: the next one loads it instead.
  if (speaking && speaking !== clientKey(plan)) return;
  client(plan)
    .start()
    .catch(() => {});
}

/** Stop every helper (on shutdown). */
export function closeSpeech(): void {
  for (const c of clients.values()) c.close();
  clients.clear();
}

/** Synthesis runs one at a time: one subprocess answers one request at a time. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Speech for one chunk of text (from `speechChunks`), as 16-bit mono PCM at QWEN_SAMPLE_RATE. `onPcm` is given each
 * piece as soon as the helper sends it, so it can be played before the chunk is finished. `signal` stops it early,
 * rejecting with an AbortError.
 */
export function synthesize(
  plan: SpeechPlan,
  text: string,
  o: { signal?: AbortSignal; onPcm?: (pcm: Int16Array) => void } = {},
): Promise<Speech> {
  const run = async (): Promise<Speech> => {
    o.signal?.throwIfAborted();
    const said = speechText(text).trim();
    if (!said) return { pcm: new Int16Array(0), sampleRate: QWEN_SAMPLE_RATE };
    speaking = clientKey(plan);
    try {
      return await client(plan).synthesize(plan, said, o.signal ?? new AbortController().signal, o.onPcm);
    } finally {
      speaking = undefined;
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

/** Join PCM chunks into one Int16Array. */
function concat(chunks: Int16Array[]): Int16Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
