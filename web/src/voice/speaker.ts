import { useSyncExternalStore } from 'react';
import type { VoiceRequest } from './clip';
import { audioSink, type SpeechOutcome, SpeechQueue, synthesizer } from './player';
import { speechChunks } from './speech';

/**
 * The page's one voice: Talk mode and "Read answers aloud" share it, so a new answer always replaces the one being
 * read and one Stop silences both. Made on first use, on the connection the page has.
 */
let queue: SpeechQueue | undefined;
let speaking = false;
const listeners = new Set<() => void>();

function speakerFor(request: VoiceRequest): SpeechQueue {
  queue ??= new SpeechQueue(synthesizer(request), audioSink(), (now) => {
    speaking = now;
    for (const fn of [...listeners]) fn();
  });
  return queue;
}

/** Reads an answer's Markdown aloud, sentence by sentence; resolves with how it ended. */
export function speakAnswer(
  request: VoiceRequest,
  markdown: string,
  onError?: (e: Error) => void,
): Promise<SpeechOutcome> {
  return speakerFor(request).speak(speechChunks(markdown), onError);
}

/** Stops whatever is being read aloud, at once. */
export function stopSpeaking(): void {
  queue?.stop();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Whether quail is reading aloud now, re-rendering when that changes. */
export const useSpeaking = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => speaking,
    () => false,
  );
