import type { Actions, Answered, Proposed } from '../autonomy/actions';
import type { BackgroundHost } from '../autonomy/background';
import { lookupProblem } from '../autonomy/decide';
import type { EffectDraft } from '../autonomy/effect';
import { specOf } from '../autonomy/kinds';
import { type DataKind, kindsIn, type Label } from '../autonomy/label';
import { NOT_ALLOWED_IN_BACKGROUND, NOT_WRITTEN_DOWN, NOTHING_WRITTEN } from '../interaction/refusals';
import type { Openable } from '../tools/openable';
import type { Risk, ToolContext, ToolDef } from '../tools/registry';
import { traitsOf } from '../tools/traits';
import { WEB_SEARCH } from '../tools/web';
import type { Approval } from './approval';
import type { Refusal } from './toolcall';
import { ownToolAsked } from './unattended';

/**
 * What a call does about the owner's yes when it would leave a mark (docs/superpowers/specs/2026-12-27-assistant/
 * 01-core.md, section 6). In a session quail started itself nobody is there: a call may look something up, keep the
 * run's own record, or be proposed, and nothing else. In a chat it may have to ask, whatever was allowed before.
 * Security-sensitive: what can't be told apart is refused, or asked about.
 */

/** Why a chat asks before each mail, message and the like. No rule, auto mode or "don't ask again" answers it. */
export const GOES_OUT = "it goes to other people and can't be called back";

const notHere = (call: string) =>
  [
    `Quail works in the background here: ${call} was not run,`,
    'because it neither only looks something up nor is an action quail can propose. Go on without it.',
  ].join(' ');

const notLookedUp = (call: string, why: string) =>
  `Not looked up: ${call} was not run, because ${why}. Go on without it, and say in your answer what you could not look up.`;

/**
 * Why a background session doesn't run this call, in words for the model; undefined when it may go on. A call that asks
 * the web is counted then, so this is asked once for each call.
 */
export function backgroundRefusal(
  tool: ToolDef,
  args: Record<string, unknown>,
  o: {
    risk: Risk;
    label: string;
    openable: Openable;
    /** What the session has read, and what of it may go into the words of a look-up (sharedKinds). */
    read: Label;
    shared: readonly DataKind[];
    /** The call would leave a mark, and goes to Actions.propose. */
    proposed: boolean;
  },
): string | undefined {
  const { readsOnly, opensAddress, runRecord } = traitsOf(tool);
  if (o.proposed || runRecord) return undefined;
  const call = `${tool.name} ${o.label}`.trim();
  if (readsOnly?.(args) !== true || !(o.risk === 'safe' || o.risk === 'network')) return notHere(call);
  const isCounted = !!opensAddress || tool.name === WEB_SEARCH;
  if (o.risk === 'safe' && !isCounted) return undefined;
  const problem = lookupProblem(o.read, JSON.stringify(args), o.shared);
  if (problem) return notLookedUp(call, problem);
  if (opensAddress && !o.openable.mayOpen(opensAddress(args)))
    return notLookedUp(call, 'that address is neither one this session was given nor a web_search result');
  if (isCounted && !o.openable.spend(tool.name))
    return notLookedUp(call, `this session has used ${tool.name} ${o.openable.most} times, which is all it may`);
  return undefined;
}

/** The same for one of quail's own tools that this session wasn't given. Undefined for a name no tool has. */
export function notOfferedInBackground(asked: string): Refusal | undefined {
  if (!ownToolAsked(asked)) return undefined;
  const history = notHere(asked); // by the name it was called by, as in notOffered
  return {
    history,
    shown: { label: '', output: history, summary: NOT_ALLOWED_IN_BACKGROUND },
    refused: 'unknown_tool',
  };
}

/**
 * What a call would leave behind (ToolDef.effect). A tool that breaks over it has not said that the call only looks, so
 * the call can't go on as if it had.
 */
export function draftOf(
  tool: ToolDef,
  args: Record<string, unknown>,
  ctx: ToolContext,
): EffectDraft | { problem: string } | undefined {
  try {
    return tool.effect?.(args as never, ctx);
  } catch (e) {
    return { problem: `Nothing was done: quail can't tell what this ${tool.name} call would do (${messageOf(e)}).` };
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The call with what it would do, as Actions takes it. `control` is all that led to it: what the session has read. */
export const proposalOf = (
  tool: ToolDef,
  args: Record<string, unknown>,
  draft: EffectDraft,
  control: Label,
): Proposed => ({
  ...draft,
  tool: draft.tool ?? tool.name,
  args: draft.args ?? (args as Proposed['args']),
  control,
});

/** Whether a chat does this kind through a row of `effects` as well. One quail doesn't know is taken for one of those. */
export const goesThroughRow = ({ kind }: Pick<EffectDraft, 'kind'>): boolean => specOf(kind)?.inChats !== false;

/** Why a chat asks before it each time, or undefined when the owner's rules decide. */
function alwaysAsks(draft: EffectDraft): string | undefined {
  if (draft.asks) return draft.asks;
  const spec = specOf(draft.kind);
  return goesThroughRow(draft) && spec?.tier !== 'undo' ? (spec?.asks ?? GOES_OUT) : undefined;
}

/**
 * Whether a chat asks before an effect, given what its rules say (`need`). A reason is what keeps "don't ask again" off
 * the card, so one is given also when the call would ask anyway. `taint`: what the conversation has read that makes
 * sending anything out worth a look, as a phrase after "this conversation".
 */
export function askForEffect(draft: EffectDraft, need: Approval, taint: string | undefined): Approval {
  const why = alwaysAsks(draft);
  if (!why || need.deny || (need.ask && need.reason)) return need;
  return { ask: true, reason: taint ? `${why}, and this conversation ${taint}` : why };
}

/** The run's own limits on a proposal (BackgroundRun.check). One that breaks has not let it through, so it asks. */
export function limitOf(
  { run }: BackgroundHost,
  draft: EffectDraft,
): { refuse?: undefined; ask?: string } | { refuse: string } {
  try {
    return run.check?.(draft) ?? {};
  } catch (e) {
    return { ask: `Quail could not check its own limits for this: ${messageOf(e)}` };
  }
}

/** What a tool may know of what the session holds (ToolContext.carries). */
export const carriedBy = (read: Label, background: boolean, shared: readonly DataKind[]) => ({
  holds: kindsIn(read),
  background,
  shared,
});

const nothingWritten: Answered = { output: NOTHING_WRITTEN, summary: NOT_WRITTEN_DOWN, isError: true };

/** What a session made without Actions has: it can do nothing that needs a row. */
export const NO_ACTIONS: Actions = {
  propose: async () => nothingWritten,
  actNow: async () => nothingWritten,
  turnedDown: () => {},
};
