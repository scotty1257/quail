import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceRequest } from './clip';
import { voiceErrorText } from './errors';
import { type Listening, listen } from './listen';
import { getReadAloud } from './readaloud';
import { speakAnswer, stopSpeaking } from './speaker';
import {
  finalAnswer,
  TALK_OFF,
  type TalkEffect,
  type TalkEvent,
  type TalkPhase,
  type TalkState,
  talkStep,
} from './talk';

/** Silence in Talk mode that ends a clip and starts a fresh one (and counts toward the two minutes). */
const NO_SPEECH_MS = 8000;

type Blocks = readonly { kind: string; turnId?: string; text?: string }[];

export interface TalkInput {
  request: VoiceRequest;
  sessionId: string;
  /** The engine offers voice; Talk turns off if it stops offering it. */
  available: boolean;
  busy: boolean;
  approvalWaiting: boolean;
  /** How the last turn ended (the store's `ended`). */
  ended?: { turnId: string; outcome: string };
  blocks: Blocks;
  /** The page has caught up: a turn that ends now ended live, not in a replay. */
  caughtUp: boolean;
  onError: (message: string) => void;
}

export interface Talk {
  phase: TalkPhase;
  /** The mic's loudness while listening, 0 to 1. */
  level: number;
  /** The last thing said about Talk, for the polite live region. */
  announcement: string;
  toggle: () => void;
  /** Esc or a tap on the speaking indicator: stop speaking and listen. */
  interrupt: () => void;
}

/**
 * Talk mode for one conversation: runs the loop talkStep describes (listen, write down, send with spoken: true,
 * speak the final answer, listen again), carrying out its effects on the mic, the engine and the speaker. It turns
 * off when the conversation is left. With Talk off, a finished answer is still read aloud when "Read answers aloud"
 * is on.
 */
export function useTalk(input: TalkInput): Talk {
  const [state, setState] = useState<TalkState>(TALK_OFF);
  const [level, setLevel] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const current = useRef(state);
  const latest = useRef(input);
  latest.current = input;
  const listening = useRef<Listening | undefined>(undefined);
  /** Counts mic openings, so events from a closed one are ignored. */
  const micRun = useRef(0);
  /** The turn the last spoken message started; undefined when it was queued or Talk began mid-turn. */
  const awaitedTurn = useRef<string | undefined>(undefined);

  const dispatch = useCallback((event: TalkEvent) => {
    const next = talkStep(current.current, event);
    current.current = next.state;
    setState(next.state);
    for (const effect of next.effects) runner.current(effect);
  }, []);

  const closeMic = useCallback(() => {
    micRun.current += 1;
    const open = listening.current;
    listening.current = undefined;
    setLevel(0);
    return open;
  }, []);

  // Read through a ref, so the one dispatch made on mount always runs this render's effects.
  const runner = useRef(run);
  runner.current = run;

  function run(effect: TalkEffect) {
    const i = latest.current;
    switch (effect.type) {
      case 'announce':
        return setAnnouncement(effect.text);
      case 'listen': {
        closeMic()?.cancel();
        const mine = micRun.current;
        const mineOnly = (fn: () => void) => () => mine === micRun.current && fn();
        listen(
          i.request,
          {
            onLevel: (l) => mine === micRun.current && setLevel(l),
            onSpeech: (e) =>
              mineOnly(() =>
                dispatch(
                  e === 'start'
                    ? { type: 'speechStart', now: Date.now() }
                    : e === 'end'
                      ? { type: 'speechEnd' }
                      : { type: 'noSpeech', now: Date.now() },
                ),
              )(),
            onFull: mineOnly(() => dispatch({ type: 'speechEnd' })),
          },
          { detector: { noSpeechMs: NO_SPEECH_MS } },
        ).then(
          (opened) => {
            if (mine !== micRun.current) return void opened.cancel();
            listening.current = opened;
          },
          (e) => mine === micRun.current && dispatch({ type: 'failed', message: voiceErrorText(e) }),
        );
        return;
      }
      case 'stopListening':
        return void closeMic()?.cancel();
      case 'transcribe': {
        const open = closeMic();
        if (!open) return dispatch({ type: 'transcribed', text: '' });
        open.finish().then(
          (text) => dispatch({ type: 'transcribed', text }),
          (e) => dispatch({ type: 'failed', message: voiceErrorText(e) }),
        );
        return;
      }
      case 'send':
        awaitedTurn.current = undefined;
        i.request('turn.submit', {
          sessionId: i.sessionId,
          text: effect.text,
          spoken: true,
          // Always, as the composer asks: a turn may have started that this page has not heard of yet.
          queue: true,
        }).then(
          (reply) => {
            awaitedTurn.current = typeof reply.turnId === 'string' ? reply.turnId : undefined;
          },
          (e) => dispatch({ type: 'failed', message: voiceErrorText(e) }),
        );
        return;
      case 'speak':
        void speakAnswer(i.request, effect.text, (e) => latest.current.onError(voiceErrorText(e))).then((outcome) => {
          if (outcome !== 'stopped') dispatch({ type: 'spoken' });
        });
        return;
      case 'stopSpeaking':
        return stopSpeaking();
    }
  }

  // A turn that ends: Talk speaks the answer to its spoken message; otherwise "Read answers aloud" may read it.
  const endedId = input.ended?.turnId;
  const seenEnd = useRef(endedId);
  // Whether the page was caught up at the last render, kept by the effect after this one. A replay reaches the page
  // in one render, already caught up, with its last turn's end in it; that end was not live, so it is never read aloud.
  const wasCaughtUp = useRef(false);
  useEffect(() => {
    const live = wasCaughtUp.current;
    if (!endedId || endedId === seenEnd.current) return;
    seenEnd.current = endedId;
    const i = latest.current;
    const ended = i.ended;
    if (!ended) return;
    const answer = ended.outcome === 'done' ? finalAnswer(i.blocks, ended.turnId) : '';
    const phase = current.current.phase;
    if (phase === 'thinking' || phase === 'paused') {
      if (awaitedTurn.current && awaitedTurn.current !== ended.turnId) return;
      awaitedTurn.current = undefined;
      return dispatch({ type: 'turnEnded', answer });
    }
    if (phase === 'off' && live && i.caughtUp && i.available && answer && getReadAloud()) {
      void speakAnswer(i.request, answer, (e) => latest.current.onError(voiceErrorText(e)));
    }
  }, [endedId, dispatch]);
  useEffect(() => {
    wasCaughtUp.current = input.caughtUp;
  });

  useEffect(() => {
    dispatch({ type: 'approval', waiting: input.approvalWaiting });
  }, [input.approvalWaiting, dispatch]);

  useEffect(() => {
    if (!input.available) dispatch({ type: 'switch', on: false, now: Date.now() });
  }, [input.available, dispatch]);

  // Leaving the conversation turns Talk off, closing the mic and stopping speech.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new conversation is the only thing that ends Talk here.
  useEffect(() => () => dispatch({ type: 'switch', on: false, now: Date.now() }), [input.sessionId]);

  const toggle = useCallback(() => {
    const on = current.current.phase === 'off';
    if (on) stopSpeaking();
    dispatch({ type: 'switch', on, busy: latest.current.busy, now: Date.now() });
  }, [dispatch]);

  const interrupt = useCallback(() => dispatch({ type: 'interrupt' }), [dispatch]);

  return { phase: state.phase, level, announcement, toggle, interrupt };
}
