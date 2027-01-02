import { useCallback, useEffect, useRef, useState } from 'react';
import { isReplayedTurn } from '../../../src/interaction/blocks';
import type { Source } from '../../../src/interaction/citations';
import { giveBackSpoken, unheardLine } from '../composing';
import { unsentStore } from '../unsent';
import type { VoiceRequest } from './clip';
import { voiceErrorText } from './errors';
import { type Listening, listen } from './listen';
import { ALL_PHRASES, runningTools } from './progress';
import { ProgressVoice } from './progressvoice';
import { getReadAloud } from './readaloud';
import { sayPhrase, speakAnswer, stopSpeaking, useSpeaking, warmPhrases } from './speaker';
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
import { getTalkProgress } from './talkprogress';

/** Silence in Talk mode that ends a clip and starts a fresh one (and counts toward the two minutes). */
const NO_SPEECH_MS = 8000;

/** How long after a phrase Escape and a tap are still meant for it, and not for the turn. */
const QUIET_GRACE_MS = 1500;

/**
 * How long nothing runs before the turn Talk waits for is given up, once the page has caught up after it lost touch.
 * A turn starts a moment after the engine takes its message, or after the turn before it ends.
 */
const TURN_LOST_MS = 2000;

type Blocks = readonly {
  kind: string;
  turnId?: string;
  text?: string;
  /** What a tool call found, for the answer's `[n]`. */
  sources?: Source[];
  /** A tool call's own, to say what quail is doing. */
  callId?: string;
  name?: string;
  state?: string;
}[];

export interface TalkInput {
  request: VoiceRequest;
  /** Which start of the engine the page is connected to (Connection.instance). */
  engine?: string;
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
  /** Whether the page hears the engine now and holds all it said (Conversations.holdsAll); asked as it is needed. */
  inTouch: () => boolean;
  onError: (message: string) => void;
}

export interface Talk {
  phase: TalkPhase;
  /** The mic's loudness while listening, 0 to 1. */
  level: number;
  /** The last thing said about Talk, for the polite live region. */
  announcement: string;
  toggle: () => void;
  /** Quail says what it is doing, or has just done so: `interrupt` quiets it, and Escape must not stop the turn. */
  canQuiet: boolean;
  /** Esc or a tap on the speaking indicator: stop speaking and listen, or think on without a word. */
  interrupt: () => void;
}

/**
 * Talk mode for one conversation: runs the loop talkStep describes (listen, write down, send with spoken: true,
 * speak the final answer, listen again), carrying out its effects on the mic, the engine and the speaker. While quail
 * thinks it says what it is doing (ProgressVoice). Talk turns off when the conversation is left or is gone; what was
 * said and not sent by then goes to the message box. With Talk off, a finished answer is still read aloud when "Read
 * answers aloud" is on.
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

  /** The engine has not yet said what became of the words sent last. */
  const [sending, setSending] = useState(false);
  /** The page lost touch since quail began on this turn, and has caught up again: the turn may be gone. */
  const [caughtUpSince, setCaughtUpSince] = useState(false);
  /** A phrase plays, or ended less than QUIET_GRACE_MS ago. */
  const [lingers, setLingers] = useState(false);

  /** Whether phrases are made and said at all, asked each time. */
  const phrasesIn = (phase: TalkPhase) => current.current.phase === phase && getTalkProgress();
  // Made once; it reads only refs, so the first render's functions do.
  const [progress] = useState(
    () =>
      new ProgressVoice((text, wanted) => {
        const { request, engine } = latest.current;
        return sayPhrase(text, {
          request,
          engine,
          wanted: () => wanted() && phrasesIn('thinking') && latest.current.inTouch(),
        });
      }),
  );

  /** Quail begins on a turn, which a card of an earlier one may hold up: then nothing is said until it is answered. */
  const beginTurn = useCallback(
    (acknowledge: boolean) => {
      const now = Date.now();
      const thinking = current.current.phase === 'thinking';
      setCaughtUpSince(false);
      progress.dispatch({ type: 'begin', acknowledge: acknowledge && thinking, now });
      if (!thinking) progress.dispatch({ type: 'pause', now });
    },
    [progress],
  );

  const dispatch = useCallback(
    (event: TalkEvent) => {
      const before = current.current.phase;
      const next = talkStep(current.current, event);
      current.current = next.state;
      setState(next.state);
      const now = Date.now();
      const { phase } = next.state;
      if (before === 'thinking' && phase !== 'thinking') {
        progress.dispatch({ type: 'pause', now });
        setLingers(false);
      }
      // What was just said is acknowledged once it is sent ('send').
      if (before === 'off' && (phase === 'thinking' || phase === 'paused')) beginTurn(false);
      if (before === 'paused' && phase === 'thinking') progress.dispatch({ type: 'resume', now });
      for (const effect of next.effects) runner.current(effect);
    },
    [progress, beginTurn],
  );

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
          (text) => heardAs({ type: 'transcribed', text, waiting: latest.current.approvalWaiting }),
          (e) => heardAs({ type: 'failed', message: voiceErrorText(e) }),
        );
        return;
      }
      case 'send':
        awaitedTurn.current = undefined;
        setSending(true);
        i.request('turn.submit', {
          sessionId: i.sessionId,
          text: effect.text,
          spoken: true,
          // Always, as the composer asks: a turn may have started that this page has not heard of yet.
          queue: true,
        }).then(
          (reply) => {
            awaitedTurn.current = typeof reply.turnId === 'string' ? reply.turnId : undefined;
            setSending(false);
          },
          (e) => {
            setSending(false);
            giveBackSpoken(i.sessionId, effect.text, e as Error);
            dispatch({ type: 'failed', message: voiceErrorText(e) });
          },
        );
        return beginTurn(true);
      case 'speak':
        void speakAnswer(i.request, effect.text, (e) => latest.current.onError(voiceErrorText(e)), cited.current).then(
          (outcome) => {
            if (outcome !== 'stopped') dispatch({ type: 'spoken' });
          },
        );
        return;
      case 'stopSpeaking':
        return stopSpeaking();
      case 'silenceProgress':
        progress.dispatch({ type: 'silence' });
        setLingers(false);
        return stopSpeaking();
    }
  }

  // A turn that ends: Talk speaks the answer to its spoken message; otherwise "Read answers aloud" may read it.
  const endedId = input.ended?.turnId;
  const seenEnd = useRef(endedId);
  // Whether the page was caught up at the last render, kept by an effect below. A replay reaches the page in one
  // render, already caught up, with its last turn's end in it; that end was not live, so it is never read aloud.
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
      // A turn of a replay is no news: the one that is waited for still runs, or is lost (below).
      if (isReplayedTurn(ended.turnId)) return;
      if (awaitedTurn.current && awaitedTurn.current !== ended.turnId) return;
      awaitedTurn.current = undefined;
      return dispatch({ type: 'turnEnded', answer });
    }
    if (phase === 'off' && live && i.caughtUp && i.available && answer && getReadAloud()) {
      void speakAnswer(i.request, answer, (e) => latest.current.onError(voiceErrorText(e)), cited.current);
    }
  }, [endedId, dispatch]);

  useEffect(() => {
    dispatch({ type: 'approval', waiting: input.approvalWaiting });
  }, [input.approvalWaiting, dispatch]);

  // The tools that start, for the progress phrases. After the approval, so one that waits for it is not announced. A
  // call the page is sent again with the rest of the conversation has not just started, so it is never announced.
  const running = runningTools(input.blocks);
  const runningKey = [...running.keys()].join(' ');
  const ranBefore = useRef<ReadonlySet<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: runningKey stands for `running`, which is new each render.
  useEffect(() => {
    const live = wasCaughtUp.current && latest.current.caughtUp;
    const isNew = (key: string) => live && !ranBefore.current.has(key) && !isReplayedTurn(key);
    const started = [...running.keys()].filter(isNew);
    ranBefore.current = new Set(running.keys());
    progress.dispatch({ type: 'tools', started, running, now: Date.now() });
  }, [runningKey, progress]);

  // After the two effects that read it.
  useEffect(() => {
    if (input.caughtUp && !wasCaughtUp.current) setCaughtUpSince(true);
    wasCaughtUp.current = input.caughtUp;
  });

  // A turn can be gone without its end being heard: the engine started again, or the turn ended while the page was
  // offline and came back under another id. Talk would wait for it, and say so, for ever.
  const isLost = state.phase === 'thinking' && !sending && caughtUpSince && input.caughtUp && !input.busy;
  useEffect(() => {
    if (!isLost) return;
    const timer = setTimeout(() => {
      if (!latest.current.inTouch()) return;
      awaitedTurn.current = undefined;
      dispatch({ type: 'turnEnded', answer: '' });
    }, TURN_LOST_MS);
    return () => clearTimeout(timer);
  }, [isLost, dispatch]);

  // While quail thinks, the only thing it can be saying is a phrase.
  const saysPhrase = useSpeaking() && state.phase === 'thinking';
  useEffect(() => {
    if (saysPhrase) setLingers(true);
  }, [saysPhrase]);
  useEffect(() => {
    if (saysPhrase || !lingers) return;
    const timer = setTimeout(() => setLingers(false), QUIET_GRACE_MS);
    return () => clearTimeout(timer);
  }, [saysPhrase, lingers]);
  const canQuiet = state.phase === 'thinking' && (saysPhrase || lingers);

  // The phrases are made ahead while Talk listens, when the model has nothing to do.
  const listens = state.phase === 'listening';
  // biome-ignore lint/correctness/useExhaustiveDependencies: phrasesIn reads only refs.
  useEffect(() => {
    if (!listens) return;
    let here = true;
    const { request, engine } = latest.current;
    void warmPhrases(ALL_PHRASES, { request, engine, wanted: () => here && phrasesIn('listening') });
    return () => {
      here = false;
    };
  }, [listens]);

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
    const { busy, approvalWaiting } = latest.current;
    dispatch({ type: 'switch', on, busy, waiting: approvalWaiting, now: Date.now() });
  }, [dispatch]);

  const interrupt = useCallback(() => dispatch({ type: 'interrupt' }), [dispatch]);

  return { phase: state.phase, level, announcement, toggle, canQuiet, interrupt };
}
