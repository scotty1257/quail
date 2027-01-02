import { useCallback, useEffect, useRef, useState } from 'react';
import type { Source } from '../../../src/interaction/citations';
import { giveBackSpoken, unheardLine } from '../composing';
import { unsentStore } from '../unsent';
import type { VoiceRequest } from './clip';
import { voiceErrorText } from './errors';
import { type Listening, listen } from './listen';
import { getReadAloud } from './readaloud';
import { speakAnswer, stopSpeaking } from './speaker';
import {
  finalAnswer,
  finalAnswerSources,
  TALK_OFF,
  type TalkEffect,
  type TalkEvent,
  type TalkPhase,
  type TalkState,
  talkStep,
} from './talk';

/** Silence in Talk mode that ends a clip and starts a fresh one (and counts toward the two minutes). */
const NO_SPEECH_MS = 8000;

type Blocks = readonly { kind: string; turnId?: string; text?: string; sources?: Source[] }[];

export interface TalkInput {
  request: VoiceRequest;
  sessionId: string;
  /** The engine offers voice; Talk turns off if it stops offering it. */
  available: boolean;
  /** The conversation is gone (deleted): Talk ends, and what was said and not sent goes to New's message box. */
  gone?: boolean;
  busy: boolean;
  approvalWaiting: boolean;
  /** How the last turn ended (the store's `ended`). */
  ended?: { turnId: string; outcome: string; goesOn?: true };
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
 * off when the conversation is left or is gone; what was said and not sent by then goes to the message box. With Talk
 * off, a finished answer is still read aloud when "Read answers aloud" is on.
 */
export function useTalk(input: TalkInput): Talk {
  const [state, setState] = useState<TalkState>(TALK_OFF);
  const [level, setLevel] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const current = useRef(state);
  const latest = useRef(input);
  latest.current = input;
  const listening = useRef<Listening | undefined>(undefined);
  /** The conversation's page is still drawn. */
  const here = useRef(true);
  /** Somebody spoke in the clip being recorded. */
  const heard = useRef(false);
  /** The words of the clip that is being written down, until somebody has them. */
  const writing = useRef<Promise<string> | undefined>(undefined);
  /** Counts mic openings, so events from a closed one are ignored. */
  const micRun = useRef(0);
  /** The turn the last spoken message started; undefined when it was queued or Talk began mid-turn. */
  const awaitedTurn = useRef<string | undefined>(undefined);
  /** What the last ended turn's answer cites, for the voice to name. */
  const cited = useRef<Source[] | undefined>(undefined);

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
        heard.current = false;
        const mineOnly = (fn: () => void) => () => mine === micRun.current && fn();
        listen(
          i.request,
          {
            onLevel: (l) => mine === micRun.current && setLevel(l),
            onSpeech: (e) =>
              mineOnly(() => {
                if (e === 'start') heard.current = true;
                dispatch(
                  e === 'start'
                    ? { type: 'speechStart', now: Date.now() }
                    : e === 'end'
                      ? { type: 'speechEnd' }
                      : { type: 'noSpeech', now: Date.now() },
                );
              })(),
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
        const words = open.finish();
        writing.current = words;
        const heardAs = (event: TalkEvent) => {
          if (writing.current !== words) return;
          writing.current = undefined;
          dispatch(event);
        };
        words.then(
          (text) => heardAs({ type: 'transcribed', text }),
          (e) => heardAs({ type: 'failed', message: voiceErrorText(e) }),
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
          (e) => {
            giveBackSpoken(i.sessionId, effect.text, e as Error);
            dispatch({ type: 'failed', message: voiceErrorText(e) });
          },
        );
        return;
      case 'speak':
        void speakAnswer(i.request, effect.text, (e) => latest.current.onError(voiceErrorText(e)), cited.current).then(
          (outcome) => {
            if (outcome !== 'stopped') dispatch({ type: 'spoken' });
          },
        );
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
    // The work goes on in the turn of a message the owner sent in, and the answer to both comes at the end of that one.
    if (ended.goesOn) {
      if (awaitedTurn.current === ended.turnId) awaitedTurn.current = undefined;
      return;
    }
    const answer = ended.outcome === 'done' ? finalAnswer(i.blocks, ended.turnId) : '';
    cited.current = finalAnswerSources(i.blocks, ended.turnId);
    const phase = current.current.phase;
    if (phase === 'thinking' || phase === 'paused') {
      if (awaitedTurn.current && awaitedTurn.current !== ended.turnId) return;
      awaitedTurn.current = undefined;
      return dispatch({ type: 'turnEnded', answer });
    }
    if (phase === 'off' && live && i.caughtUp && i.available && answer && getReadAloud()) {
      void speakAnswer(i.request, answer, (e) => latest.current.onError(voiceErrorText(e)), cited.current);
    }
  }, [endedId, dispatch]);
  useEffect(() => {
    wasCaughtUp.current = input.caughtUp;
  });

  useEffect(() => {
    dispatch({ type: 'approval', waiting: input.approvalWaiting });
  }, [input.approvalWaiting, dispatch]);

  /** Turns Talk off for the owner, who did not: `words` go to the message box of the conversation they were for. */
  const endTalk = useCallback(
    (sessionId: string, words = writing.current) => {
      writing.current = undefined;
      words?.then(
        (text) => text.trim() && giveBackSpoken(sessionId, text.trim()),
        (e) => {
          const lost = unheardLine(voiceErrorText(e));
          if (here.current) latest.current.onError(lost);
          else unsentStore.fail(sessionId, lost, lost);
        },
      );
      dispatch({ type: 'switch', on: false, now: Date.now() });
    },
    [dispatch],
  );

  // Before the effect after this one closes the mic: a sentence it cuts off is written down too, but not a clip in which
  // nobody spoke, as a speech model makes words up for silence. One sent already comes back by its refusal ('send').
  useEffect(() => {
    if (!input.gone) return;
    endTalk(latest.current.sessionId, writing.current ?? (heard.current ? closeMic()?.finish() : undefined));
  }, [input.gone, closeMic, endTalk]);

  useEffect(() => {
    if (!input.available) endTalk(latest.current.sessionId);
  }, [input.available, endTalk]);

  // Leaving the conversation closes the mic and stops speech. A sentence it cuts off goes, as a recording does.
  useEffect(() => () => endTalk(input.sessionId), [input.sessionId, endTalk]);

  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const toggle = useCallback(() => {
    const on = current.current.phase === 'off';
    if (on) stopSpeaking();
    // Turned off by the owner: they want what is being written down no more.
    else writing.current = undefined;
    dispatch({ type: 'switch', on, busy: latest.current.busy, now: Date.now() });
  }, [dispatch]);

  const interrupt = useCallback(() => dispatch({ type: 'interrupt' }), [dispatch]);

  return { phase: state.phase, level, announcement, toggle, interrupt };
}
