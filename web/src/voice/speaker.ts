import { useSyncExternalStore } from 'react';
import type { Source } from '../../../src/interaction/citations';
import { speechChunks } from '../../../src/interaction/spokentext';
import type { VoiceRequest } from './clip';
import { PhraseStore } from './phrases';
import { audioSink, type SpeechOutcome, SpeechQueue, synthesizer } from './player';

/**
 * The page's one voice: Talk mode and "Read answers aloud" share it, so a new answer always replaces the one being
 * read and one Stop silences both. Made on first use, on the connection the page has.
 */
let queue: SpeechQueue | undefined;
let phrases: PhraseStore | undefined;
let speaking = false;
/** How many microphones are open outside Talk (dictation): a phrase would be recorded with the owner's words. */
let holds = 0;
const listeners = new Set<() => void>();

function speakerFor(request: VoiceRequest): SpeechQueue {
  queue ??= new SpeechQueue(synthesizer(request), audioSink(), (now) => {
    speaking = now;
    for (const fn of [...listeners]) fn();
  });
  return queue;
}

/** Reads an answer's Markdown aloud, sentence by sentence, naming the `sources` it cites; resolves with how it ended. */
export function speakAnswer(
  request: VoiceRequest,
  markdown: string,
  onError?: (e: Error) => void,
  sources?: readonly Source[],
): Promise<SpeechOutcome> {
  return speakerFor(request).speak(speechChunks(markdown, { sources }), onError);
}

/** What a phrase needs to be made and said. */
export interface PhraseVoice {
  request: VoiceRequest;
  /** Which start of the engine it is for (PhraseStore.forEngine). */
  engine?: string;
  /** Whether it is still worth saying, asked again just before it plays. */
  wanted: () => boolean;
}

function phrasesFor({ request, engine }: PhraseVoice): PhraseStore {
  phrases ??= new PhraseStore(synthesizer(request));
  phrases.forEngine(engine);
  return phrases;
}

/**
 * Says a short phrase and resolves when it is over; speakAnswer waits for it, and stopSpeaking cuts it off. It is not
 * said when something else is being spoken, and rejects when it can't be made.
 */
export async function sayPhrase(text: string, voice: PhraseVoice): Promise<void> {
  const wav = await phrasesFor(voice).get(text, voice.wanted);
  if (wav && holds === 0 && voice.wanted()) await speakerFor(voice.request).playPhrase(wav);
}

/** Makes the speech of `texts` ahead, one after another, for as long as it is wanted. Never rejects. */
export const warmPhrases = (texts: readonly string[], voice: PhraseVoice): Promise<void> =>
  phrasesFor(voice).warm(texts, voice.wanted);

/** Keeps phrases from being said while a microphone records, until what it returns is called. */
export function holdPhrases(): () => void {
  let held = true;
  holds += 1;
  return () => {
    if (held) holds -= 1;
    held = false;
  };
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
