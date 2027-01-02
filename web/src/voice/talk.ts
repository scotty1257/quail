import { type Source, sourcesForAnswer } from '../../../src/interaction/citations';

/**
 * Where Talk mode is. `listening`: the mic is open and the detector waits for the end of speech. `transcribing`: the
 * clip is with the engine. `thinking`: the words were sent (spoken: true) and the turn runs. `speaking`: quail reads
 * its answer aloud, with the mic closed so it does not hear itself. `paused`: an approval waits for the owner, and
 * the loop goes on once it is answered.
 */
export type TalkPhase = 'off' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'paused';

export interface TalkState {
  phase: TalkPhase;
  /** When speech was last heard (or Talk started): two minutes past it, Talk turns off. */
  heardAt: number;
}

export type TalkEvent =
  /** The switch, or the conversation being left (on: false). `busy`: a turn runs now, so its answer comes first. `waiting`: and
   * a card of it waits for the owner. */
  | { type: 'switch'; on: boolean; busy?: boolean; waiting?: boolean; now: number }
  | { type: 'speechStart'; now: number }
  | { type: 'speechEnd' }
  /** The detector heard nothing for a while (8 s). */
  | { type: 'noSpeech'; now: number }
  /** `waiting`: a card came meanwhile, or waited all along, which `approval` only says as it changes. */
  | { type: 'transcribed'; text: string; waiting?: boolean }
  /** The turn the spoken message started ended; `answer` is its final words (empty when it has none to speak). */
  | { type: 'turnEnded'; answer: string }
  | { type: 'spoken' }
  /** Esc, or a tap on the speaking indicator. While quail thinks, it is for the phrases that say what it is doing. */
  | { type: 'interrupt' }
  | { type: 'approval'; waiting: boolean }
  /** Something failed (the mic, a request): Talk stops and the message is shown. */
  | { type: 'failed'; message: string };

/** What the page must do after a step; the React hook carries these out in order. */
export type TalkEffect =
  | { type: 'listen' }
  | { type: 'stopListening' }
  | { type: 'transcribe' }
  | { type: 'send'; text: string }
  | { type: 'speak'; text: string }
  | { type: 'stopSpeaking' }
  /** No more progress phrases in this turn, the one being said included. */
  | { type: 'silenceProgress' }
  | { type: 'announce'; text: string };

/** Two minutes without speech turns Talk off: a forgotten open mic is not left listening. */
export const TALK_IDLE_MS = 120_000;

export const TALK_OFF: TalkState = { phase: 'off', heardAt: 0 };

/** What a screen reader hears as each phase begins. */
export const PHASE_ANNOUNCEMENT: Record<TalkPhase, string> = {
  off: 'Talk is off.',
  listening: 'Listening.',
  transcribing: 'Writing down what you said.',
  thinking: 'Quail is thinking.',
  speaking: 'Quail is speaking. Press Escape to stop.',
  paused: 'Talk is paused until you answer the card.',
};

/**
 * One step of the Talk loop: listen → transcribe → send (spoken) → speak the answer → listen again. Pure: the state
 * and an event in, the next state and the effects out, so every turn of the loop is tested without a microphone.
 *
 * While it thinks, quail may be saying what it is doing (progress.ts). Every way out cuts that off before the mic
 * opens, or quail would hear itself, except the answer, which waits for the phrase to end (SpeechQueue.speak).
 */
export function talkStep(state: TalkState, event: TalkEvent): { state: TalkState; effects: TalkEffect[] } {
  const go = (phase: TalkPhase, effects: TalkEffect[] = [], heardAt = state.heardAt) => ({
    state: { phase, heardAt },
    effects:
      phase === state.phase ? effects : [...effects, { type: 'announce', text: PHASE_ANNOUNCEMENT[phase] } as const],
  });
  const stay = { state, effects: [] as TalkEffect[] };

  if (event.type === 'switch') {
    if (!event.on) return state.phase === 'off' ? stay : go('off', closeAll(state.phase));
    if (state.phase !== 'off') return stay;
    if (event.waiting) return go('paused', [], event.now);
    return event.busy ? go('thinking', [], event.now) : go('listening', [{ type: 'listen' }], event.now);
  }
  if (event.type === 'failed') {
    if (state.phase === 'off') return stay;
    const off = go('off', closeAll(state.phase));
    return { ...off, effects: [...off.effects, { type: 'announce', text: event.message }] };
  }
  switch (state.phase) {
    case 'listening':
      if (event.type === 'speechStart') return { state: { ...state, heardAt: event.now }, effects: [] };
      if (event.type === 'speechEnd') return go('transcribing', [{ type: 'transcribe' }]);
      if (event.type === 'noSpeech') {
        if (event.now - state.heardAt >= TALK_IDLE_MS) {
          const off = go('off', [{ type: 'stopListening' }]);
          return {
            ...off,
            effects: [...off.effects, { type: 'announce', text: 'Talk turned off after two minutes without speech.' }],
          };
        }
        // A fresh clip, so a long silence never fills one.
        return { state, effects: [{ type: 'stopListening' }, { type: 'listen' }] };
      }
      if (event.type === 'approval' && event.waiting) return go('paused', [{ type: 'stopListening' }]);
      return stay;
    case 'transcribing':
      if (event.type === 'transcribed') {
        const text = event.text.trim();
        const send: TalkEffect[] = text ? [{ type: 'send', text }] : [];
        if (event.waiting) return go('paused', send);
        return text ? go('thinking', send) : go('listening', [{ type: 'listen' }]);
      }
      return stay;
    case 'thinking':
      if (event.type === 'approval' && event.waiting) return go('paused', [{ type: 'stopSpeaking' }]);
      if (event.type === 'interrupt') return { state, effects: [{ type: 'silenceProgress' }] };
      if (event.type === 'turnEnded') {
        const answer = event.answer.trim();
        if (answer) return go('speaking', [{ type: 'speak', text: answer }]);
        return go('listening', [{ type: 'stopSpeaking' }, { type: 'listen' }]);
      }
      return stay;
    case 'speaking':
      if (event.type === 'spoken') return go('listening', [{ type: 'listen' }]);
      if (event.type === 'interrupt') return go('listening', [{ type: 'stopSpeaking' }, { type: 'listen' }]);
      return stay;
    case 'paused':
      // Answered: the turn goes on, and its answer is spoken when it ends.
      if (event.type === 'approval' && !event.waiting) return go('thinking');
      if (event.type === 'turnEnded') return go('listening', [{ type: 'listen' }]);
      return stay;
    default:
      return stay;
  }
}

/** What leaving a phase must undo: a mic that is open, a clip being written down, speech playing. */
function closeAll(phase: TalkPhase): TalkEffect[] {
  if (phase === 'listening' || phase === 'transcribing') return [{ type: 'stopListening' }];
  if (phase === 'speaking' || phase === 'thinking') return [{ type: 'stopSpeaking' }];
  return [];
}

/**
 * The final words of a turn, the part Talk mode and "Read answers aloud" speak: the turn's last answer that has
 * text, never its thinking or tool output. Empty when the turn has none.
 */
export function finalAnswer(blocks: AnswerBlocks, turnId: string): string {
  return blocks[finalAnswerAt(blocks, turnId)]?.text ?? '';
}

/** The sources that answer's `[n]` refer to, or undefined when it cites none. */
export const finalAnswerSources = (blocks: AnswerBlocks, turnId: string): Source[] | undefined =>
  sourcesForAnswer(blocks, finalAnswerAt(blocks, turnId));

type AnswerBlocks = readonly { kind: string; turnId?: string; text?: string; sources?: Source[] }[];

/** Where the turn's last answer with text is, or -1. */
const finalAnswerAt = (blocks: AnswerBlocks, turnId: string): number =>
  blocks.findLastIndex((b) => b.turnId === turnId && b.kind === 'assistant' && (b.text ?? '').trim() !== '');
