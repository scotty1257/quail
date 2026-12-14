/** What the detector heard in a frame, when it changed something. */
export type SpeechEvent = 'start' | 'end' | 'noSpeech';

export interface DetectorOptions {
  /** Quiet after speech that ends it. */
  quietMs?: number;
  /** Speech heard before quiet may end it; less was a cough or a word to someone else, and is let go. */
  minSpeechMs?: number;
  /** A loud run must last this long to start speech, so a click or a tap on the desk is not speech. */
  startMs?: number;
  /** Talk mode: say `noSpeech` once after this much time with no speech. Unset (push to talk): never. */
  noSpeechMs?: number;
}

/** The room's level is measured over the first frames, before anyone is likely to have started talking. */
const CALIBRATE_MS = 200;
/** Speech is this many times the room's level (about 10 dB above it)... */
const OVER_FLOOR = 3.2;
/** ...and never quieter than this, so a silent room's floor does not make a breath into speech. */
const MIN_SPEECH_RMS = 0.01;
/** The floor is capped, so a person who starts talking at once does not set it to their own voice. */
const MAX_FLOOR = 0.03;

/**
 * Says when someone has finished speaking, from the level of each frame: an energy gate over a noise floor that
 * follows the room. Speech starts once a loud run lasts `startMs` (100 ms) and ends after `quietMs` (900 ms) of quiet,
 * if `minSpeechMs` (300 ms) of it was heard; a shorter run is dropped and listening goes on. Pure: frames in, events
 * out, so the tests feed it synthetic audio. `level` is the last frame's loudness from 0 to 1, for the meter.
 */
export class SpeechDetector {
  private readonly o: Required<Omit<DetectorOptions, 'noSpeechMs'>> & { noSpeechMs?: number };
  private floor = 0.002;
  private calibrated = 0;
  private calibrationSum = 0;
  private speaking = false;
  private loudRun = 0;
  private speechMs = 0;
  private quietMs = 0;
  private silentMs = 0;
  private toldNoSpeech = false;
  level = 0;

  constructor(o: DetectorOptions = {}) {
    this.o = { quietMs: 900, minSpeechMs: 300, startMs: 100, ...o };
  }

  /** One frame of samples at `rate`; returns what it changed, if anything. */
  push(samples: Float32Array, rate: number): SpeechEvent | undefined {
    if (samples.length === 0) return undefined;
    const ms = (samples.length / rate) * 1000;
    const rms = rootMeanSquare(samples);
    this.level = levelOf(rms);
    if (this.calibrated < CALIBRATE_MS) {
      this.calibrated += ms;
      this.calibrationSum += rms * ms;
      this.floor = Math.min(MAX_FLOOR, this.calibrationSum / this.calibrated);
    }
    const loud = rms > Math.max(MIN_SPEECH_RMS, this.floor * OVER_FLOOR);
    this.follow(rms, loud);
    return this.speaking ? this.whileSpeaking(loud, ms) : this.whileWaiting(loud, ms);
  }

  /** The floor drifts toward the room: quickly down, slowly up, and only on quiet frames. */
  private follow(rms: number, loud: boolean): void {
    if (loud || this.calibrated < CALIBRATE_MS) return;
    const rate = rms < this.floor ? 0.3 : 0.02;
    this.floor = Math.min(MAX_FLOOR, this.floor + (rms - this.floor) * rate);
  }

  private whileWaiting(loud: boolean, ms: number): SpeechEvent | undefined {
    this.loudRun = loud ? this.loudRun + ms : 0;
    if (this.loudRun >= this.o.startMs) {
      this.speaking = true;
      this.speechMs = this.loudRun;
      this.quietMs = 0;
      this.silentMs = 0;
      return 'start';
    }
    this.silentMs += ms;
    if (this.o.noSpeechMs !== undefined && !this.toldNoSpeech && this.silentMs >= this.o.noSpeechMs) {
      this.toldNoSpeech = true;
      return 'noSpeech';
    }
    return undefined;
  }

  private whileSpeaking(loud: boolean, ms: number): SpeechEvent | undefined {
    if (loud) {
      this.speechMs += ms;
      this.quietMs = 0;
      return undefined;
    }
    this.quietMs += ms;
    if (this.quietMs < this.o.quietMs) return undefined;
    const enough = this.speechMs >= this.o.minSpeechMs;
    this.speaking = false;
    this.loudRun = 0;
    this.speechMs = 0;
    return enough ? 'end' : undefined;
  }
}

function rootMeanSquare(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** Loudness for the meter: -60 dBFS is empty, -10 dBFS and up is full. */
function levelOf(rms: number): number {
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  return Math.max(0, Math.min(1, (db + 60) / 50));
}
