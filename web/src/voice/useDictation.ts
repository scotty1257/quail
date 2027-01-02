import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceRequest } from './clip';
import { voiceErrorText } from './errors';
import { type Listening, listen } from './listen';
import { holdPhrases, stopSpeaking } from './speaker';

/** Where the mic button is: waiting, opening the mic, recording, or waiting for the words. */
export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing';

export interface Dictation {
  phase: DictationPhase;
  /** The last frame's loudness (0 to 1) and the seconds recorded, while recording. */
  level: number;
  seconds: number;
  /** The button: starts recording, or stops and writes the words down. */
  toggle: () => void;
  stop: () => void;
  cancel: () => void;
}

/**
 * Push to talk for the composer: tap to record, tap again (or Enter) to stop and get the words, Esc to throw it away.
 * No end-of-speech detection here: the owner says when they are done. Leaving the page cancels a recording, unless
 * `keepOnLeave` says that it was the conversation that went: what was said by then is written down.
 */
export function useDictation(o: {
  request: VoiceRequest;
  onText: (text: string) => void;
  onError: (message: string) => void;
  keepOnLeave?: () => boolean;
}): Dictation {
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const listening = useRef<Listening | undefined>(undefined);
  /** Counts recordings, so a mic that opens after a cancel is closed at once. */
  const run = useRef(0);
  const latest = useRef(o);
  latest.current = o;
  /** Lets Talk's progress phrases be said again, once the mic is closed. */
  const release = useRef<(() => void) | undefined>(undefined);
  const micClosed = useCallback(() => {
    release.current?.();
    release.current = undefined;
  }, []);

  const stop = useCallback(() => {
    const current = listening.current;
    if (!current) return;
    listening.current = undefined;
    setPhase('transcribing');
    const words = current.finish();
    micClosed();
    words.then(
      (text) => {
        setPhase('idle');
        if (text) latest.current.onText(text);
      },
      (e) => {
        setPhase('idle');
        latest.current.onError(voiceErrorText(e));
      },
    );
  }, [micClosed]);

  const cancel = useCallback(() => {
    run.current += 1;
    const current = listening.current;
    listening.current = undefined;
    setPhase('idle');
    void current?.cancel();
    micClosed();
  }, [micClosed]);

  const start = useCallback(() => {
    const mine = ++run.current;
    // Quail reading aloud would be recorded too, and so would what it says while it works.
    stopSpeaking();
    release.current = holdPhrases();
    setPhase('starting');
    setLevel(0);
    setSeconds(0);
    listen(latest.current.request, {
      onLevel: (l, s) => {
        setLevel(l);
        setSeconds(s);
      },
      onFull: () => stop(),
    }).then(
      (opened) => {
        if (mine !== run.current) return void opened.cancel();
        listening.current = opened;
        setPhase('recording');
      },
      (e) => {
        if (mine !== run.current) return;
        micClosed();
        setPhase('idle');
        latest.current.onError(voiceErrorText(e));
      },
    );
  }, [stop, micClosed]);

  const toggle = useCallback(() => {
    if (phase === 'idle') start();
    else if (phase === 'recording') stop();
    else if (phase === 'starting') cancel();
  }, [phase, start, stop, cancel]);

  useEffect(
    () => () => {
      if (listening.current && latest.current.keepOnLeave?.()) stop();
      else cancel();
    },
    [stop, cancel],
  );

  return { phase, level, seconds, toggle, stop, cancel };
}
