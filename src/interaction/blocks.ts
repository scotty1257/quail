import type { Message } from 'ollama';
import type { AgentEvent, ApprovalAnswer, NoticeTone, NoticeTopic } from '../agent/events';
import type { EffectShown } from '../autonomy/effect';
import type { PlanStep, Risk, ShownImage } from '../tools/registry';
import type { CardDisplay } from './card';
import type { Source } from './citations';
import type { FinanceDisplay } from './finance';
import type { MapDisplay } from './map';
import type { Question } from './question';
import type { WeatherDisplay } from './weather';

/** For the page, which imports nothing from the agent. */
export type { NoticeTone };

/**
 * One row of the transcript, as both the terminal and the Mac app draw it. Plain data, so a client can render it
 * with any toolkit. `id` is `${turnId}:${seq}` for the frame that created the block, which keeps it stable as the
 * block changes while the turn streams. A message's `at` is when it was said, in milliseconds since 1970: the time
 * of the frame that opened the turn, or of the one that finished the answer (its first words, while it streams). A
 * message replayed from a conversation saved without times has none.
 */
export type Block =
  | {
      id: string;
      kind: 'user';
      turnId: string;
      text: string;
      /** The slash command that started the turn, as it was typed; a replayed message doesn't say. */
      line?: string;
      at?: number;
      /**
       * The message's number among the ones the owner typed, 1 first: what /edit, /delete and session.revise name.
       * It arrives when the turn ends (turn.ended), once the message is known to be in the conversation. Absent
       * while the turn runs, for a message that was never stored (a hook blocked it), for a `!` shell run and from
       * an engine that does not number them.
       */
      turn?: number;
      /** The images sent with the message, by id (image.read's `sent`). */
      images?: string[];
      /** How many of its images the save could not give back. */
      imagesGone?: number;
      /** The owner typed no words of it: a prompt quail wrote, or text piped in alone (isUntyped). */
      untyped?: true;
    }
  | {
      id: string;
      kind: 'assistant';
      turnId: string;
      text: string;
      streaming: boolean;
      toolCalls: string[];
      at?: number;
    }
  | {
      id: string;
      kind: 'thinking';
      turnId: string;
      text: string;
      streaming: boolean;
      /** When its first words arrived, and how long it took to its last: absent when the frames carry no times. */
      at?: number;
      ms?: number;
    }
  | {
      id: string;
      kind: 'tool';
      turnId: string;
      callId: string;
      name: string;
      label: string;
      risk?: Risk;
      /** 'warning': the call did its job, but a check after it failed and the model was told to fix it. */
      state: 'running' | 'done' | 'warning' | 'error';
      progress?: string;
      ms?: number;
      summary?: string;
      /** The places or route a finished call found, checked by readMapDisplay; the page draws it under the row. */
      map?: MapDisplay;
      /** The pages a finished search found, checked by readSources; the answer's `[n]` link to them. */
      sources?: Source[];
      /** The pictures a finished call made, checked by readShownImages; the page draws them under the row. */
      shownImages?: ShownImage[];
      /** The forecast a finished weather call fetched, checked by readWeatherDisplay; the page draws its card. */
      weather?: WeatherDisplay;
      /** The prices or company a finished finance call fetched, checked by readFinanceDisplay, for a client's card. */
      finance?: FinanceDisplay;
      /** A finished call's display card, checked by readCardDisplay; a failed call has one only if it survives that. */
      card?: CardDisplay;
      /**
       * The row in `effects` of what the call did for the owner: a client asks it what came of it (assistant.receipts)
       * and offers its Undo. Failed or not, since a row says more than the call's end does.
       */
      effect?: number;
    }
  | { id: string; kind: 'plan'; turnId: string; steps: PlanStep[] }
  /**
   * `tone` is the notice event's: 'info' for a routine step quail took on its own, 'accent' for news, 'ok' and
   * 'error' for what a command did or could not do; absent, a warning. `topic` and `chip` are the event's too: the
   * icon to draw, and a short label to draw as a chip with `text` behind it.
   */
  | {
      id: string;
      kind: 'notice';
      turnId: string;
      text: string;
      ends: boolean;
      tone?: NoticeTone;
      topic?: NoticeTopic;
      chip?: string;
    }
  /** `before` is the share of the usable context in use when the summary started (0.867 is 87%), not a count. */
  | { id: string; kind: 'compaction'; turnId: string; state: 'running' | 'done'; before?: number }
  | { id: string; kind: 'escalation'; turnId: string; from: string; to: string; reason: string }
  | {
      id: string;
      kind: 'approval';
      turnId: string;
      decisionId: string;
      tool: string;
      label: string;
      risk: Risk;
      preview?: string;
      /** Why quail asks even in auto mode (a dangerous command, a secret read). */
      reason?: string;
      /** The project rule "always allow in this project" would add. */
      rule?: string;
      /** The subagent that asks; left out for the conversation's own calls. */
      agent?: string;
      /** Every argument of a call with no preview, one to a line, as plain text (approvalArgs). */
      args?: string;
      /** The exact command, when the owner may edit it before it runs. */
      command?: string;
      /** Set when the command keeps running in the background after its call. */
      background?: true;
      /** A sandbox rerun's prefix, which its 'always' remembers for the session (`npm install -g`). */
      rerunPrefix?: string;
      /**
       * Set when the request is a question from ask_user, not a call to allow: a client lists these options in place
       * of yes and no. It stays on the block once answered, so the card can say which option won.
       */
      question?: Question;
      /**
       * What a call that acts for the owner would do, complete, with what can't be seen written out by the engine. With
       * it the frame has no arguments and no preview: a client draws this in their place, all of it.
       */
      shown?: EffectShown;
      choices: string[];
      /**
       * The name of the answer given, from any client: a plain answer itself ('yes', 'no'), an object answer by its
       * key ('feedback', 'edit', 'pick', 'picks'), 'expired' when the approval timed out unanswered, and 'unknown'
       * for an answer this build cannot read. For a question: 'pick' (or 'picks' when it takes several options),
       * 'feedback' (the user's own words), 'no' (skipped) or 'expired'.
       */
      answer?: string;
      /**
       * With answer 'feedback': the words the owner left, a note for a declined call or their own answer to a
       * question. With answer 'picks': the words they left beside the ticks, when they left some.
       */
      note?: string;
      /** With answer 'pick': the number of the option chosen, 1 first, as `question.options` lists them. */
      picked?: number;
      /**
       * With answer 'picks': the numbers of the options ticked, 1 first, in the order they were sent. pickedOptions
       * names them in the question's order.
       */
      picks?: number[];
    }
  /**
   * Markdown a slash command printed (/diff, /help). Display only: it is not part of the conversation. With `drawing`
   * it stands for a picture that is being drawn, the job of that id (/image).
   */
  | { id: string; kind: 'output'; turnId: string; markdown: string; drawing?: string };

/** A call's tool and arguments, `call_tool(name, arguments)` read as the call of `name` it stands for. */
export function unwrappedCall(raw: NonNullable<Message['tool_calls']>[number]): {
  name: string;
  args: Record<string, unknown>;
} {
  const a = raw.function.arguments as { name?: unknown; arguments?: unknown };
  return raw.function.name === 'call_tool' && typeof a?.name === 'string'
    ? { name: a.name, args: (a.arguments ?? {}) as Record<string, unknown> }
    : { name: raw.function.name, args: raw.function.arguments };
}

/** The answers that let a call go ahead, as an approval block names them. */
export const ALLOWS: ReadonlySet<string> = new Set(['yes', 'always', 'project', 'edit']);

/**
 * The turn id of the `n`th turn of a replayed conversation (replayFrames). A live turn's id never takes this form,
 * so a client can tell a message the engine replayed after a reset from one it sent since.
 */
export const replayedTurnId = (n: number) => `saved-${n}`;

/** Whether a turn id names a turn of a replayed conversation, not a live one. */
export const isReplayedTurn = (turnId: string) => turnId.startsWith('saved-');

/** Controller lines: what the session decided, which agent events alone don't say. */
export type ControllerLine =
  | {
      kind: 'turn.started';
      turnId: string;
      input: string;
      line?: string;
      images?: string[];
      imagesGone?: number;
      untyped?: true;
    }
  | {
      kind: 'turn.ended';
      turnId: string;
      outcome: 'done' | 'interrupted' | 'error';
      turn?: number;
      queued?: true;
      goesOn?: true;
    }
  | {
      kind: 'approval.requested';
      decisionId: string;
      tool: string;
      label: string;
      risk: Risk;
      preview?: string;
      reason?: string;
      rule?: string;
      agent?: string;
      args?: string;
      command?: string;
      background?: true;
      rerunPrefix?: string;
      question?: Question;
      shown?: EffectShown;
      choices: string[];
    }
  /** The answer as the engine settled it: a plain word, or an object for a note, an edited command, a pick or ticks. */
  | { kind: 'approval.answered'; decisionId: string; answer: ApprovalAnswer }
  | { kind: 'approval.expired'; decisionId: string }
  /** A slash command printed this Markdown, or started the drawing with this job id. */
  | { kind: 'command.output'; markdown: string; drawing?: string }
  /** The conversation was rewritten (/retry, /rewind): start over from the frames that follow. */
  | { kind: 'transcript.reset' };

/**
 * One line of a replay stream. `seq` numbers the lines in order, so a missing or repeated one can be spotted; `at` is
 * when the line happened (milliseconds since 1970), when the engine said.
 */
export type Frame = { seq: number; at?: number } & ({ event: AgentEvent } | { controller: ControllerLine });

/** The whole transcript as the reducer folds it. Immutable: every change returns a new state. */
export interface TranscriptState {
  blocks: Block[];
  /** The turn the newest frames belong to; null before the first turn starts. */
  turnId: string | null;
  /** The seq of the last frame applied. */
  lastSeq: number;
  /** A frame was skipped, so some blocks may be missing; the reducer still applies what follows. */
  gapDetected: boolean;
  mode: { planMode: boolean; auto: boolean } | null;
  outcome: 'done' | 'interrupted' | 'error' | null;
  /** How many user messages had harness context (`<context>` and similar) hidden from their text. */
  hiddenDropped: number;
  /** The seq of the newest model request: a notice that discards drops what came of it. Missing before the first. */
  requestSeq?: number;
}

/** The starting point for `replay`: no blocks, no turn, nothing seen. */
export const EMPTY_TRANSCRIPT: TranscriptState = {
  blocks: [],
  turnId: null,
  lastSeq: 0,
  gapDetected: false,
  mode: null,
  outcome: null,
  hiddenDropped: 0,
};
