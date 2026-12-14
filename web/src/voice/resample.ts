/**
 * Turns the microphone's rate (48 kHz or 44.1 kHz, whatever the device runs at) into the 16 kHz whisper takes.
 * Going down, each output sample is the mean of the input samples it covers: a box filter, which damps what lies
 * above the new rate's limit before it could fold back as noise (a 20 kHz tone keeps about a quarter of its level),
 * cheap enough for the audio thread. Going up, it interpolates linearly. It keeps its place between calls, so a
 * stream cut into any pieces comes out the same as when whole.
 */
export class Resampler {
  private readonly step: number;
  /** Input not used up yet: the samples from the next output's first one on. */
  private carry = new Float32Array(0);
  /** Output samples made so far, and the input samples dropped from before `carry`. */
  private made = 0;
  private dropped = 0;

  constructor(
    readonly from: number,
    readonly to = 16_000,
  ) {
    this.step = from / to;
  }

  push(input: Float32Array): Float32Array {
    const buffer = new Float32Array(this.carry.length + input.length);
    buffer.set(this.carry);
    buffer.set(input, this.carry.length);
    const out: number[] = [];
    // Each output's place is counted from the stream's start, so how the input was cut changes no rounding.
    const at = (n: number) => n * this.step - this.dropped;
    if (this.step >= 1) {
      while (at(this.made + 1) <= buffer.length) {
        const first = Math.floor(at(this.made));
        const last = Math.max(first + 1, Math.floor(at(this.made + 1)));
        let sum = 0;
        for (let i = first; i < last; i++) sum += buffer[i];
        out.push(sum / (last - first));
        this.made += 1;
      }
    } else {
      while (Math.floor(at(this.made)) + 1 < buffer.length) {
        const i = Math.floor(at(this.made));
        const frac = at(this.made) - i;
        out.push(buffer[i] * (1 - frac) + buffer[i + 1] * frac);
        this.made += 1;
      }
    }
    const used = Math.min(buffer.length, Math.floor(at(this.made)));
    this.carry = buffer.slice(used);
    this.dropped += used;
    return Float32Array.from(out);
  }
}
