import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config';
import { voiceDir } from '../paths';
import { realRoot } from '../pathutil';
import { type Confinement, confinement, installedProgram } from '../sandbox';
import { childEnv } from '../util/childenv';
import { speakable } from './speakable';

/**
 * Voice output: the Caramel-2 voice (naklecha/caramel-2, a 1.1B-parameter MLX model), made on this machine through a
 * persistent Python subprocess (src/voice/quail_tts.py) that keeps the model loaded and streams 48 kHz audio back.
 * The model loads in a few seconds and makes speech about as fast as it plays, so quail keeps it warm and makes the
 * next chunk while the current one plays. The text helpers are pure so the tests never load the model; the Python
 * helper is spawned only when speech is first made.
 *
 * Caramel-2 is bad at long replies (they cause most of its mistakes), so quail's chunking matters: each chunk is one
 * short sentence or clause.
 */

type VoiceConfig = Config['voice'];

export const CARAMEL_PACKAGE = 'caramel-2';
export const CARAMEL_URL = 'https://github.com/naklecha/caramel-2';

/** Where the Caramel-2 repo is looked for when `[voice] ttsModel` is empty (read when called, like every quail path). */
export const defaultTtsModel = () => join(voiceDir(), CARAMEL_PACKAGE);

/** The two English voices of Caramel-2, in one model. */
export const CARAMEL_VOICES: readonly string[] = ['caramel-2-female', 'caramel-2-male'];

export const DEFAULT_CARAMEL_VOICE = 'caramel-2-female';

/** The delivery tones Caramel-2 takes. */
export const CARAMEL_TONES: readonly string[] = ['normal', 'thinking', 'happy', 'excited', 'serious', 'shout'];

export const DEFAULT_CARAMEL_TONE = 'normal';

/** How many takes Caramel-2 makes and keeps the cleanest of (1 is one take, about twice as fast). */
export const DEFAULT_BEST_OF = 1;

/**
 * The longest chunk `speechChunks` gives: one chunk's WAV must fit a protocol frame, so it matches the protocol's
 * VOICE_LIMITS.speechChars (a test keeps the two in step; this module doesn't import the protocol).
 */
export const MAX_CHUNK = 200;

/** Everything needed to make speech. */
export interface SpeechPlan {
  /** The Caramel-2 repo root (the folder holding caramel.py and weights/). */
  model: string;
  /** The interpreter to run the helper: the repo's venv python when it exists, else python3. */
  python: string;
  /** caramel-2-female or caramel-2-male. */
  voice: string;
  /** A delivery tone from CARAMEL_TONES. */
  tone: string;
  /** Takes to make and keep the cleanest of, 1–4. */
  bestOf: number;
}

/** 16-bit mono PCM. */
export interface Speech {
  pcm: Int16Array;
  sampleRate: number;
}

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

/**
 * Find the Caramel-2 repo and the voice. Returns the plan, or a message saying exactly how to get the model or what
 * to set (quail never downloads it itself).
 */
export function resolveSpeech(v: VoiceConfig): { ok: true; plan: SpeechPlan } | { ok: false; message: string } {
  if (v.engine === 'say') return { ok: false, message: 'Answers are read with macOS say ([voice] engine = "say").' };
  const voice = v.name || DEFAULT_CARAMEL_VOICE;
  if (!CARAMEL_VOICES.includes(voice)) {
    return {
      ok: false,
      message: `[voice] name = "${voice}" is not a Caramel-2 voice. Use one of ${CARAMEL_VOICES.join(', ')}; or set [voice] engine = "say" to use a macOS voice.`,
    };
  }
  const tone = v.tone || DEFAULT_CARAMEL_TONE;
  if (!CARAMEL_TONES.includes(tone)) {
    return {
      ok: false,
      message: `[voice] tone = "${tone}" is not a Caramel-2 tone. Use one of ${CARAMEL_TONES.join(', ')}.`,
    };
  }
  const model = v.ttsModel ? expandHome(v.ttsModel) : defaultTtsModel();
  const needed = ['caramel.py', 'weights/model.safetensors'];
  const missing = needed.filter((f) => !existsSync(join(model, f)));
  if (!missing.length) {
    const own = join(model, '.venv/bin/python');
    // Without any python3 this one isn't there either, and the start says so.
    const python = existsSync(own) ? own : (installedProgram('python3') ?? '/usr/bin/python3');
    return { ok: true, plan: { model, python, voice, tone, bestOf: v.bestOf } };
  }
  if (v.ttsModel) {
    return {
      ok: false,
      message: `[voice] ttsModel = "${v.ttsModel}" is not a Caramel-2 repo: it lacks ${missing.join(', ')}. Clone ${CARAMEL_URL} and download the model, then point [voice] ttsModel at the ${CARAMEL_PACKAGE} folder, or clear it.`,
    };
  }
  const dir = voiceDir();
  const get = `git clone ${CARAMEL_URL} "${dir}/${CARAMEL_PACKAGE}" && cd "${dir}/${CARAMEL_PACKAGE}" && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt && .venv/bin/hf download naklecha/caramel-2 config.json tokenizer.json model.safetensors vocoder.safetensors voices.safetensors --local-dir weights`;
  const what = existsSync(model)
    ? `The Caramel-2 voice in ${model} is incomplete (it lacks ${missing.join(', ')}): set it up again`
    : `The Caramel-2 voice is not installed: set it up (about 2.4 GB) in ${model}`;
  return { ok: false, message: `${what} with ${get}` };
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
 * sentence. Short pieces matter: the first audio can play once the first piece is made, and Caramel-2 is bad at long
 * replies, so keeping chunks short also keeps its mistakes down.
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
 * Text as Caramel-2 should hear it. It reads numbers, versions, paths and code identifiers naturally, but reads a
 * minute with a leading zero digit by digit: "10:05" as "ten zero five" and "9:00" as "nine zero zero". That is the
 * one rewrite.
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
  if (!found) throw new Error('the Caramel-2 TTS helper is missing (looked for quail_tts.py)');
  return found;
}

/**
 * What puts the helper in a sandbox: only temp folders and caches are open, and there is no network. Its Python is the
 * one of the model's .venv, which leads to where uv keeps it, in ~/.local/share/uv. A command may write there, so a
 * program that it left would run at the next answer with all that the owner may do. The helper needs no more than this:
 * it reads the model, and each WAV that it makes is a temp file.
 */
const helperSandbox = (): Confinement => confinement(realRoot(tmpdir()), [], { isOffline: true });

/** A request waiting on the helper: its PCM chunks so far, and how to settle it. */
interface Pending {
  resolve: (speech: Speech) => void;
  reject: (e: Error) => void;
  signal: AbortSignal;
  /** The listener on `signal`, taken off once the request is settled: the pieces of one answer share a signal. */
  onAbort: () => void;
  chunks: Int16Array[];
}

/**
 * One persistent Caramel-2 subprocess for a plan. It loads the model once (the R frame) and answers one request at a
 * time; quail's queue in `synthesize` keeps requests serial, so a single pending slot is enough. Aborting a request
 * sends SIGINT, which the helper answers with a C frame and then keeps reading, so the loaded model survives.
 */
class CaramelClient {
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
        child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(env) });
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
        const why = `the Caramel-2 helper stopped (${code ?? 'signal'})${this.stderr ? `: ${this.stderr.trim()}` : ''}`;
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

  /** Make speech for one chunk. `signal` stops it, rejecting with an AbortError. */
  async synthesize(text: string, signal: AbortSignal): Promise<Speech> {
    signal.throwIfAborted();
    await this.start();
    signal.throwIfAborted();
    return new Promise<Speech>((resolve, reject) => {
      // The helper answers a SIGINT with a C frame and keeps the model loaded.
      const onAbort = () => this.child?.kill('SIGINT');
      this.pending = { resolve, reject, signal, onAbort, chunks: [] };
      signal.addEventListener('abort', onAbort, { once: true });
      this.child?.stdin?.write(
        JSON.stringify({ text, voice: this.plan.voice, tone: this.plan.tone, best_of: this.plan.bestOf }) + '\n',
      );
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
      p.chunks.push(new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength / 2));
    } else if (kind === 'D') {
      this.settle(p, () => p.resolve({ pcm: concat(p.chunks), sampleRate: 48000 }));
    } else if (kind === 'E') {
      this.settle(p, () => p.reject(new Error(payload.toString('utf8'))));
    } else if (kind === 'C') {
      this.settle(p, () => p.reject(new DOMException('aborted', 'AbortError')));
    }
  }

  private settle(p: Pending, done: () => void) {
    if (this.pending === p) this.pending = undefined;
    p.signal.removeEventListener('abort', p.onAbort);
    done();
  }

  private failPending(e: Error) {
    const p = this.pending;
    if (p) this.settle(p, () => p.reject(e));
  }
}

/** One client per plan (model, voice, tone, best-of), created on first use. */
const clients = new Map<string, CaramelClient>();

function client(plan: SpeechPlan): CaramelClient {
  const key = `${plan.model}|${plan.voice}|${plan.tone}|${plan.bestOf}`;
  let c = clients.get(key);
  if (!c) {
    c = new CaramelClient(plan);
    clients.set(key, c);
  }
  return c;
}

/** Start loading the model in the background, so the first answer read aloud doesn't wait for it. */
export function warmSpeech(plan: SpeechPlan): void {
  client(plan)
    .start()
    .catch(() => {});
}

/** Stop every Caramel-2 subprocess (on shutdown). */
export function closeSpeech(): void {
  for (const c of clients.values()) c.close();
  clients.clear();
}

/** Synthesis runs one at a time: one subprocess answers one request at a time. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Speech for one chunk of text (from `speechChunks`), as 16-bit mono PCM at Caramel-2's 48 kHz. `signal` stops it
 * early, rejecting with an AbortError.
 */
export function synthesize(plan: SpeechPlan, text: string, o: { signal?: AbortSignal } = {}): Promise<Speech> {
  const run = async (): Promise<Speech> => {
    o.signal?.throwIfAborted();
    const said = speechText(text).trim();
    if (!said) return { pcm: new Int16Array(0), sampleRate: 48000 };
    return client(plan).synthesize(said, o.signal ?? new AbortController().signal);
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
