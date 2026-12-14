import { describe, expect, it } from 'vitest';
import { SpeechDetector } from '../web/src/voice/endpoint';
import { Resampler } from '../web/src/voice/resample';
import {
  base64ToBytes,
  bytesToBase64,
  encodeWav,
  floatToInt16,
  readWav,
  STREAMED_SIZE,
  wavHeader,
} from '../web/src/voice/wav';

const tone = (hz: number, rate: number, samples: number, amp = 0.5) =>
  Float32Array.from({ length: samples }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);

describe('the WAV encoder', () => {
  it('writes a 44-byte header for 16 kHz mono 16-bit PCM and the samples after it, little-endian', () => {
    const wav = encodeWav(Int16Array.from([1, -2, 32767]), 16_000);
    expect(wav.length).toBe(44 + 6);
    const text = (a: number, b: number) => new TextDecoder().decode(wav.subarray(a, b));
    expect([text(0, 4), text(8, 12), text(12, 16), text(36, 40)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    const view = new DataView(wav.buffer);
    expect(view.getUint32(4, true)).toBe(36 + 6);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect(readWav(wav)).toEqual({ rate: 16_000, channels: 1, bits: 16, samples: Int16Array.from([1, -2, 32767]) });
  });

  it("marks a streamed clip's sizes unknown, since its header goes before its samples are known", () => {
    const view = new DataView(wavHeader(16_000).buffer);
    expect(view.getUint32(4, true)).toBe(STREAMED_SIZE);
    expect(view.getUint32(40, true)).toBe(STREAMED_SIZE);
  });

  it('turns floats into 16-bit samples, clipping what is out of range', () => {
    expect([...floatToInt16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))]).toEqual([
      0, 32767, -32768, 32767, -32768, 16384,
    ]);
  });

  it('round-trips bytes through base64, a long run included', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) & 255);
    const text = bytesToBase64(bytes);
    expect(text).toBe(Buffer.from(bytes).toString('base64'));
    expect(base64ToBytes(text)).toEqual(bytes);
  });
});

describe('the resampler', () => {
  it('turns 48 kHz into 16 kHz, a third as many samples with the tone kept', () => {
    const r = new Resampler(48_000);
    const out = r.push(tone(440, 48_000, 48_000));
    expect(out.length).toBeGreaterThanOrEqual(15_999);
    expect(out.length).toBeLessThanOrEqual(16_000);
    expect(rms(out)).toBeCloseTo(rms(tone(440, 16_000, 16_000)), 2);
  });

  it('gives the same samples whether the input comes whole or in odd pieces', () => {
    const input = tone(300, 44_100, 10_000);
    const whole = new Resampler(44_100).push(input);
    const pieced = new Resampler(44_100);
    const parts: number[] = [];
    for (let i = 0; i < input.length; i += 128 + (i % 7))
      parts.push(...pieced.push(input.subarray(i, i + 128 + (i % 7))));
    expect(parts.length).toBe(whole.length);
    for (let i = 0; i < parts.length; i++) expect(parts[i]).toBeCloseTo(whole[i], 5);
  });

  it('damps a tone above the new rate’s limit instead of folding it back at full strength', () => {
    const out = new Resampler(48_000).push(tone(20_000, 48_000, 48_000));
    expect(rms(out)).toBeLessThan(0.3 * rms(tone(20_000, 48_000, 48_000)));
  });

  it('passes 16 kHz through and interpolates a lower rate up', () => {
    const same = tone(200, 16_000, 1600);
    expect([...new Resampler(16_000).push(same)]).toEqual([...same]);
    const up = new Resampler(8000).push(Float32Array.from([0, 1, 0, -1, 0]));
    expect([...up].slice(0, 5)).toEqual([0, 0.5, 1, 0.5, 0]);
  });
});

describe('the end-of-speech detector', () => {
  const RATE = 16_000;
  /** 20 ms frames: `ms` of quiet room noise, or of speech. */
  const frames = (ms: number, kind: 'quiet' | 'speech' | 'click') =>
    Array.from({ length: ms / 20 }, (_, n) => {
      const f = new Float32Array(320);
      for (let i = 0; i < f.length; i++) {
        const noise = 0.002 * Math.sin(i * 12.9898 + n * 78.233);
        f[i] =
          kind === 'quiet' ? noise : noise + (kind === 'speech' ? 0.2 : 0.6) * Math.sin((2 * Math.PI * 180 * i) / RATE);
      }
      return f;
    });
  const run = (d: SpeechDetector, list: Float32Array[]) =>
    list.flatMap((f) => {
      const e = d.push(f, RATE);
      return e ? [e] : [];
    });

  it('hears speech start, then its end after 900 ms of quiet', () => {
    const d = new SpeechDetector();
    expect(run(d, frames(400, 'quiet'))).toEqual([]);
    expect(run(d, frames(600, 'speech'))).toEqual(['start']);
    expect(run(d, frames(880, 'quiet'))).toEqual([]);
    expect(run(d, frames(40, 'quiet'))).toEqual(['end']);
  });

  it('waits through a pause shorter than 900 ms', () => {
    const d = new SpeechDetector();
    expect(run(d, [...frames(500, 'speech'), ...frames(700, 'quiet'), ...frames(400, 'speech')])).toEqual(['start']);
    expect(run(d, frames(1000, 'quiet'))).toEqual(['end']);
  });

  it('ignores a click: too short to start, and never an end', () => {
    const d = new SpeechDetector();
    expect(run(d, [...frames(400, 'quiet'), ...frames(40, 'click'), ...frames(2000, 'quiet')])).toEqual([]);
  });

  it('does not end on less than 300 ms of speech', () => {
    const d = new SpeechDetector();
    expect(run(d, [...frames(200, 'speech'), ...frames(1500, 'quiet')])).toEqual(['start']);
    // It goes back to waiting, so real speech after it is heard.
    expect(run(d, [...frames(500, 'speech'), ...frames(1000, 'quiet')])).toEqual(['start', 'end']);
  });

  it('says no one spoke after 8 s of silence when asked to, once', () => {
    const d = new SpeechDetector({ noSpeechMs: 8000 });
    expect(run(d, frames(7980, 'quiet'))).toEqual([]);
    expect(run(d, frames(4000, 'quiet'))).toEqual(['noSpeech']);
    expect(run(new SpeechDetector(), frames(10_000, 'quiet'))).toEqual([]);
  });

  it('follows a noisier room instead of taking its hum for speech', () => {
    const d = new SpeechDetector({ noSpeechMs: 8000 });
    const hum = Array.from({ length: 100 }, () => tone(120, RATE, 320, 0.03));
    expect(run(d, hum)).toEqual([]);
    expect(run(d, frames(500, 'speech'))).toEqual(['start']);
  });

  it('reports a level from 0 to 1 for the meter', () => {
    const d = new SpeechDetector();
    run(d, frames(100, 'quiet'));
    const quiet = d.level;
    run(d, frames(100, 'speech'));
    expect(quiet).toBeLessThan(0.3);
    expect(d.level).toBeGreaterThan(0.5);
    expect(d.level).toBeLessThanOrEqual(1);
  });
});
