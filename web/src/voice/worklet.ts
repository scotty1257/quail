/**
 * The microphone's audio thread (an AudioWorklet module, built on its own as /voice-worklet.js and loaded from the
 * page's own origin, which the CSP's worker-src and default-src allow). It gathers the 128-sample blocks the browser
 * hands it into frames of FRAME samples and posts each to the page, which resamples it to 16 kHz and listens to it
 * there: the work per frame is small, and keeping it on the page keeps it testable. It outputs nothing.
 */

// The AudioWorkletGlobalScope's names, which the DOM library does not declare.
declare const AudioWorkletProcessor: { new (): { readonly port: MessagePort } };
declare function registerProcessor(name: string, processor: unknown): void;

/** About 43 ms at 48 kHz: often enough for the level meter, few enough messages to be cheap. */
const FRAME = 2048;

class CaptureProcessor extends AudioWorkletProcessor {
  private frame = new Float32Array(FRAME);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let at = 0;
    while (at < channel.length) {
      const take = Math.min(channel.length - at, FRAME - this.filled);
      this.frame.set(channel.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === FRAME) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(FRAME);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('quail-capture', CaptureProcessor);

// A module, so the names declared above stay in this file.
export {};
