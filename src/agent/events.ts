import type { Message } from 'ollama';
import type { EffectShown } from '../autonomy/effect';
import type { Picks, Question } from '../interaction/question';
import type { Spending } from '../interaction/turnstats';
import type { Stats } from '../llm/client';
import type { PlanStep, Risk, ToolDef, ToolResult } from '../tools/registry';

export interface ApprovalRequest {
  tool: ToolDef;
  label: string;
  args: Record<string, unknown>;
  risk: Risk;
  preview?: string;
  /** Set when the call is dangerous and needs a human even in auto mode. */
  reason?: string;
  /** A permission rule the user can save for this project ("always allow …"). */
  rule?: string;
  /** Set when a subagent is asking. */
  agent?: string;
  /**
   * The sandbox blocked this auto-run command and quail asks to run it again outside it. `path` is where it tried to
   * write or what private place it tried to open, `also` more of those, `changed` the line about a change that quail
   * can't place, `unclear` why there may be some private place that it can't name, `opened` that it tried to make
   * another app open a file or URL, `prefix` what "don't ask again" would remember (none after a taint), `network` the
   * egress guard's reason.
   */
  sandboxBlocked?: {
    path?: string;
    also?: string[];
    changed?: string;
    unclear?: string;
    launch?: string;
    disks?: boolean;
    offline?: boolean;
    opened?: boolean;
    prefix?: string;
    network?: string;
  };
  /**
   * Set when the request is a question from ask_user, not a call to allow: the surface lists these options in place
   * of yes and no, and the answer is a pick (`picks` when several may be ticked), the user's own words (`feedback`)
   * or 'no' for a skip.
   */
  question?: Question;
  /**
   * What a call that acts for the owner would do (EffectDraft.shown), made by code from its arguments and complete. A
   * surface shows all of it in place of the arguments and the preview, and cuts none of it: a yes is a yes to this.
   */
  shown?: EffectShown;
}
/** 'project' saves `rule` for this project; for exit_plan, 'always' means "approve and switch to auto mode". */
/** `edit`: run it, but with these arguments changed (the user edited the command before approving). */
/** `pick`: the option of a question the user chose, counted from 1. It answers nothing but a question. */
/**
 * `picks`: the options the user ticked of a question that takes several (Question.multiple), with their own words
 * beside them when they left some. Words without a tick are `feedback`, so each answer has one form.
 */
export type ApprovalAnswer =
  | 'yes'
  | 'always'
  | 'project'
  | 'no'
  | { feedback: string }
  | { edit: Record<string, unknown> }
  | { pick: number }
  | { picks: Picks };

/**
 * A notice's tone when it is not a warning: a routine step or plain information ('info'), good news about the
 * conversation ('accent'), or, from a slash command on a page, what it did ('ok') or why it failed ('error').
 */
export type NoticeTone = 'info' | 'accent' | 'ok' | 'error';

/** What a notice is about, when a client draws that topic's icon in place of the tone's mark: thinking (a brain). */
export type NoticeTopic = 'thinking';

export type AgentEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'assistant'; message: Message; stats: Stats }
  /**
   * `risk`: the call's risk as the session decided it (for run_command, from the command itself), so the transcript
   * needn't guess. Left out for calls stopped before it was known (an unknown tool, bad arguments) and for checks.
   */
  | { type: 'tool_start'; id: string; name: string; label: string; risk?: Risk }
  | { type: 'tool_end'; id: string; name: string; label: string; result: ToolResult; ms: number; risk?: Risk }
  /**
   * The model is writing a tool call's arguments, which can take a minute for a file and shows nothing else. Sent when
   * the call's name is known and again when its label is, never per token, and never kept in the transcript.
   */
  | { type: 'tool_draft'; name: string; label?: string }
  /**
   * The model is still reading the prompt, `processed` of its `total` tokens, both with what came from its cache. Only
   * a llama-server says so, and only a read that has taken two seconds and has another to go is told (shownReading).
   * It is over with the next event of the turn, and never kept in the transcript.
   */
  | { type: 'reading'; processed: number; total: number }
  | { type: 'compacting' }
  /**
   * `before` is how full the next request would have been when the summary started: a share of the usable context
   * (0.867 is 87%, and over 1 when a big message was just added), not a count.
   */
  | { type: 'compacted'; before: number }
  | { type: 'escalated'; from: string; to: string; reason: string }
  /**
   * What the turn paid for beside its replies, each of which says its own cost in its stats: what went `on` one thing
   * since the last such event. The last ones come at the end of the turn, however it ends.
   */
  | ({ type: 'spent' } & Spending)
  | { type: 'checkpoint' }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'plan'; steps: PlanStep[] }
  | { type: 'mode'; planMode: boolean; auto: boolean }
  /**
   * `discard`: the step is being redone, so text streamed for it so far is not part of the answer.
   * `ends`: this notice explains why quail stopped the turn before the task was done (step limit, empty reply,
   * watchdog). A headless run reports it as the run's error, so scripts see a failure rather than an empty answer.
   * `tone`: 'info' marks a notice that only reports a step quail took on its own, with nothing gone wrong (the finish
   * check, keeping thinking fixed); 'accent' marks news about the conversation that is not a problem (the hub reopened
   * it from its last save). 'ok' and 'error' are a slash command's, sent by the engine's host and never by a turn's
   * agent. Left out, a notice is a warning, as the terminal has always drawn it.
   */
  /**
   * `chip`, when set, is a short label a client may draw as a small chip in place of the line, with `text` as its
   * explanation (a tooltip): for news quail handled on its own that the reader needs only to notice.
   */
  | {
      type: 'notice';
      text: string;
      discard?: boolean;
      ends?: true;
      tone?: NoticeTone;
      topic?: NoticeTopic;
      chip?: string;
    }
  /** A model request is about to start: its estimated size, and how much of it the server hasn't seen yet. */
  | { type: 'request'; promptTokens: number; newTokens: number };
