/** The served path of the capture worklet (web/src/voice/worklet.ts, its own entry in scripts/web-build.mjs). */
export const WORKLET_PATH = '/voice-worklet.js';

/** An open microphone: its sample rate, and how to close it. */
export interface Mic {
  rate: number;
  close(): void;
}

/** Opens a microphone and hands each frame of samples to `onFrame`; rejects with getUserMedia's error when refused. */
export type OpenMic = (onFrame: (samples: Float32Array) => void) => Promise<Mic>;

/**
 * The browser's microphone, with the voice processing a call would use (echo cancelling, noise suppression and
 * automatic gain), through the capture worklet. Everything opened is closed again when a later step fails, so a
 * refusal never leaves the mic light on.
 */
export const openMic: OpenMic = async (onFrame) => {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const context = new AudioContext();
  const stopTracks = () => {
    for (const track of stream.getTracks()) track.stop();
  };
  try {
    await context.audioWorklet.addModule(WORKLET_PATH);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'quail-capture', { numberOfOutputs: 1, outputChannelCount: [1] });
    node.port.onmessage = (e: MessageEvent<Float32Array>) => onFrame(e.data);
    source.connect(node);
    // The node outputs silence; joining it to the destination keeps the graph pulling it in every browser.
    node.connect(context.destination);
    return {
      rate: context.sampleRate,
      close() {
        node.port.onmessage = null;
        source.disconnect();
        node.disconnect();
        stopTracks();
        void context.close().catch(() => {});
      },
    };
  } catch (e) {
    stopTracks();
    void context.close().catch(() => {});
    throw e;
  }
};
