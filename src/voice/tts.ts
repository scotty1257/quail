import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config';
import { voiceDir } from '../paths';
import { speakable } from './speakable';

/**
 * Voice output: the Kokoro-82M voice (int8, from sherpa-onnx's `kokoro-int8-multi-lang-v1_0` package), made on this
 * machine through `sherpa-onnx-node`. Measured on the 48 GB Mac: the model loads in about 0.45 s and makes speech at
 * about half real time with 4 threads. The text helpers are pure so the tests never load the model; the native
 * module is required only when speech is first made.
 *
 * sherpa-onnx-node is pinned to 1.x on purpose: 2.x dropped espeak-ng and reads English through the lexicon alone,
 * which lacks regular plurals and past tenses ("gets", "wanted"), digits and acronyms, and silently skips each one
 * (about 6% of the words in quail's README). 1.x hands those words to espeak-ng (the package's espeak-ng-data).
 */

type VoiceConfig = Config['voice'];

export const KOKORO_PACKAGE = 'kokoro-int8-multi-lang-v1_0';
export const KOKORO_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${KOKORO_PACKAGE}.tar.bz2`;

/** Where the Kokoro model is looked for when `[voice] ttsModel` is empty (read when called, like every quail path). */
export const defaultTtsModel = () => join(voiceDir(), KOKORO_PACKAGE);

/**
 * The English voices of Kokoro v1.0, in speaker-id order (the model's `speaker_names` metadata; ids 28–53 are other
 * languages, which need lexicons quail doesn't use). a = American, b = British; f = female, m = male.
 */
export const KOKORO_VOICES: readonly string[] = [
  'af_alloy',
  'af_aoede',
  'af_bella',
  'af_heart',
  'af_jessica',
  'af_kore',
  'af_nicole',
  'af_nova',
  'af_river',
  'af_sarah',
  'af_sky',
  'am_adam',
  'am_echo',
  'am_eric',
  'am_fenrir',
  'am_liam',
  'am_michael',
  'am_onyx',
  'am_puck',
  'am_santa',
  'bf_alice',
  'bf_emma',
  'bf_isabella',
  'bf_lily',
  'bm_daniel',
  'bm_fable',
  'bm_george',
  'bm_lewis',
];

export const DEFAULT_KOKORO_VOICE = 'af_heart';

/**
 * The longest chunk `speechChunks` gives: one chunk's WAV must fit a protocol frame, so it matches the protocol's
 * VOICE_LIMITS.speechChars (a test keeps the two in step; this module doesn't import the protocol).
 */
export const MAX_CHUNK = 200;

/** Everything needed to make speech. */
export interface SpeechPlan {
  /** The model folder. */
  model: string;
  /** The lexicon for the voice's accent: lexicon-us-en.txt or lexicon-gb-en.txt. */
  lexicon: string;
  /** espeak-ng's voice for the words the lexicon lacks: en-us, or en for British (there is no voice named en-gb). */
  lang: 'en-us' | 'en';
  voice: string;
  /** The voice's speaker id in voices.bin. */
  sid: number;
  /** 1 is normal. */
  speed: number;
  threads: number;
}

/** 16-bit mono PCM. */
export interface Speech {
  pcm: Int16Array;
  sampleRate: number;
}

/**
 * The accent of a voice: British voices (b*) read with the British lexicon and espeak-ng's British voice, whose file
 * is `en` ("en-gb" is only its language tag, and sherpa-onnx looks voices up by name: "Failed to set eSpeak-ng voice").
 */
const accent = (voice: string) =>
  voice.startsWith('b')
    ? ({ lexicon: 'lexicon-gb-en.txt', lang: 'en' } as const)
    : ({ lexicon: 'lexicon-us-en.txt', lang: 'en-us' } as const);

/** `rate` as a Kokoro speed: 0 (the old "default") is normal speed. */
export const kokoroSpeed = (rate: number) => (rate > 0 ? rate : 1);

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

/**
 * Find the Kokoro model and the voice. Returns the plan, or a message saying exactly how to get the model or what to
 * set (quail never downloads it itself).
 */
export function resolveSpeech(v: VoiceConfig): { ok: true; plan: SpeechPlan } | { ok: false; message: string } {
  if (v.engine === 'say') return { ok: false, message: 'Answers are read with macOS say ([voice] engine = "say").' };
  const voice = v.name || DEFAULT_KOKORO_VOICE;
  const sid = KOKORO_VOICES.indexOf(voice);
  if (sid < 0) {
    return {
      ok: false,
      message: `[voice] name = "${voice}" is not a Kokoro voice. Use one of ${KOKORO_VOICES.join(', ')}; or set [voice] engine = "say" to use a macOS voice.`,
    };
  }
  const model = v.ttsModel ? expandHome(v.ttsModel) : defaultTtsModel();
  const { lexicon, lang } = accent(voice);
  const needed = ['model.int8.onnx', 'voices.bin', 'tokens.txt', lexicon, 'espeak-ng-data'];
  const missing = needed.filter((f) => !existsSync(join(model, f)));
  if (!missing.length) {
    const speed = kokoroSpeed(v.rate);
    return {
      ok: true,
      plan: { model, lexicon: join(model, lexicon), lang, voice, sid, speed, threads: v.threads },
    };
  }
  if (v.ttsModel) {
    return {
      ok: false,
      message: `[voice] ttsModel = "${v.ttsModel}" is not a Kokoro model folder: it lacks ${missing.join(', ')}. Download ${KOKORO_URL} and unpack it, then point [voice] ttsModel at the ${KOKORO_PACKAGE} folder, or clear it.`,
    };
  }
  const dir = voiceDir();
  const get = `mkdir -p "${dir}" && curl -fL ${KOKORO_URL} | tar -xj -C "${dir}"`;
  const what = existsSync(model)
    ? `The Kokoro voice in ${model} is incomplete (it lacks ${missing.join(', ')}): download it again`
    : `The Kokoro voice is not installed: download it (about 190 MB) to ${model}`;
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
 * sentence. Short pieces matter: the first audio can play once the first piece is made.
 */
export function speechChunks(markdown: string, max = MAX_CHUNK): string[] {
  const chunks = speakable(markdown)
    .split('\n')
    .flatMap(lineSentences)
    .flatMap((s) => (s.length > max ? packClauses(s, max) : [s]));
  return [...firstClause(chunks[0] ?? ''), ...chunks.slice(1)].filter(Boolean);
}

/** A first chunk longer than this is split at its first clause: Kokoro makes speech at about half real time. */
const FIRST_CHUNK = 60;

/**
 * The first chunk, split after its first comma, semicolon or colon when it is long. Nothing plays until the first
 * chunk is made, so a short one brings the first audio forward (a 4 s sentence takes 2 s to make; its first clause,
 * one). A clause of fewer than 20 characters ("Yes, ...") is kept with what follows.
 */
function firstClause(chunk: string): string[] {
  if (chunk.length <= FIRST_CHUNK) return [chunk];
  const m = /^(.{20,}?[,;:])\s+(\S.*)$/s.exec(chunk);
  return m ? [m[1], m[2]] : [chunk];
}

// ——— Text ———

/**
 * Text as Kokoro should hear it. espeak-ng reads what the lexicon lacks, and reads numbers, versions, paths and code
 * identifiers well (checked by transcribing the speech back with whisper.cpp), but it reads a minute with a leading
 * zero digit by digit: "10:05" as "ten zero five" and "9:00" as "nine zero zero". That is the one rewrite.
 */
export function speechText(text: string): string {
  return text.replace(/(?<![\d:])(\d{1,2}):0(\d)\b(?!:)/g, (_, h, m) => (m === '0' ? `${h} o'clock` : `${h} oh ${m}`));
}

// ——— Audio ———

/** Kokoro's float samples as 16-bit PCM, clipped to ±1. */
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

/** The parts of sherpa-onnx-node's OfflineTts quail uses (1.13.8 has createAsync and generateAsync). */
interface OfflineTts {
  generateAsync(req: {
    text: string;
    sid: number;
    speed: number;
    enableExternalBuffer?: boolean;
    onProgress?: () => boolean;
  }): Promise<{ samples: Float32Array; sampleRate: number }>;
}

/** One engine per model, lexicon and thread count (loading takes about 0.45 s), created on first use. */
const engines = new Map<string, Promise<OfflineTts>>();

/** The OfflineTts constructor, required on first use: a terminal that never speaks never loads the native module. */
function sherpa(): { OfflineTts: { createAsync(config: unknown): Promise<OfflineTts> } } {
  return createRequire(import.meta.url)('sherpa-onnx-node');
}

async function loadEngine(plan: SpeechPlan): Promise<OfflineTts> {
  const file = (f: string) => join(plan.model, f);
  return sherpa().OfflineTts.createAsync({
    model: {
      kokoro: {
        model: file('model.int8.onnx'),
        voices: file('voices.bin'),
        tokens: file('tokens.txt'),
        lexicon: plan.lexicon,
        dataDir: file('espeak-ng-data'),
        lang: plan.lang,
      },
      numThreads: plan.threads,
      provider: 'cpu',
    },
    maxNumSentences: 1,
  });
}

function engine(plan: SpeechPlan): Promise<OfflineTts> {
  const key = `${plan.model}|${plan.lexicon}|${plan.threads}`;
  let e = engines.get(key);
  if (!e) {
    e = loadEngine(plan);
    engines.set(key, e);
    // A failed load is retried next time (the model may have been fixed since).
    e.catch(() => engines.delete(key));
  }
  return e;
}

/** Start loading the engine in the background, so the first answer read aloud doesn't wait for it. */
export function warmSpeech(plan: SpeechPlan): void {
  engine(plan).catch(() => {});
}

/**
 * The generateAsync request for one chunk. `enableExternalBuffer: false` makes sherpa-onnx copy the samples into a
 * buffer V8 owns: its default hands back memory it allocated itself, which Electron's V8 memory cage refuses, so in
 * the desktop app's engine process every answer failed with "TTS settlement failed". The copy is a few hundred KB.
 */
export function speechRequest(plan: SpeechPlan, said: string, signal?: AbortSignal) {
  return {
    text: said,
    sid: plan.sid,
    speed: plan.speed,
    enableExternalBuffer: false,
    onProgress: () => !signal?.aborted,
  };
}

/** Synthesis runs one at a time: an engine is one native object, and a second call would only queue behind it. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Speech for one chunk of text (from `speechChunks`), as 16-bit mono PCM at Kokoro's 24 kHz. It runs off the event
 * loop (sherpa-onnx's generateAsync). `signal` stops it early, rejecting with an AbortError.
 */
export function synthesize(plan: SpeechPlan, text: string, o: { signal?: AbortSignal } = {}): Promise<Speech> {
  const run = async (): Promise<Speech> => {
    o.signal?.throwIfAborted();
    const tts = await engine(plan);
    o.signal?.throwIfAborted();
    const said = speechText(text).trim();
    if (!said) return { pcm: new Int16Array(0), sampleRate: 24000 };
    const audio = await tts.generateAsync(speechRequest(plan, said, o.signal));
    o.signal?.throwIfAborted();
    return { pcm: pcm16(audio.samples), sampleRate: audio.sampleRate };
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}
