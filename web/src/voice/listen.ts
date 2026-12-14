import { VOICE_LIMITS } from '../../../src/desktop/protocol/version';
import { type OpenMic, openMic } from './capture';
import { ClipUploader, type VoiceRequest } from './clip';
import { type DetectorOptions, SpeechDetector, type SpeechEvent } from './endpoint';
import { Resampler } from './resample';

export interface ListenHandlers {
  /** Each frame: how loud it was (0 to 1) and the seconds recorded, for the button's meter and timer. */
  onLevel?: (level: number, seconds: number) => void;
  /** The detector's news: speech started, ended, or never came. */
  onSpeech?: (event: SpeechEvent) => void;
  /** The clip holds a minute: the caller finishes it. */
  onFull?: () => void;
}

/** A recording in progress. Either call closes the mic. */
export interface Listening {
  /** Closes the mic and answers the words (empty for a clip too short to hold speech). */
  finish(): Promise<string>;
  /** Closes the mic and drops the clip. */
  cancel(): Promise<void>;
}

/**
 * Opens the mic and records one clip: each frame is resampled to 16 kHz, measured by the end-of-speech detector and
 * streamed to the engine. The clip is started only once the mic is open, so a refused microphone leaves nothing on
 * the engine. `open` is the browser's microphone; the tests pass a fake one.
 */
export async function listen(
  request: VoiceRequest,
  handlers: ListenHandlers,
  o: { detector?: DetectorOptions; open?: OpenMic } = {},
): Promise<Listening> {
  let resampler: Resampler | undefined;
  let clip: ClipUploader | undefined;
  let full = false;
  const detector = new SpeechDetector(o.detector);
  const frame = (samples: Float32Array) => {
    if (!resampler || !clip || full) return;
    const at16k = resampler.push(samples);
    if (!at16k.length) return;
    const event = detector.push(at16k, VOICE_LIMITS.sampleRate);
    full = clip.push(at16k) === 'full';
    handlers.onLevel?.(detector.level, clip.seconds);
    if (event) handlers.onSpeech?.(event);
    if (full) handlers.onFull?.();
  };
  const mic = await (o.open ?? openMic)(frame);
  resampler = new Resampler(mic.rate, VOICE_LIMITS.sampleRate);
  const recording = new ClipUploader({ request });
  clip = recording;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    mic.close();
  };
  return {
    finish: async () => {
      close();
      return recording.finish();
    },
    cancel: async () => {
      close();
      await recording.cancel();
    },
  };
}
