import { resolvePath } from '../pathutil';
import { canSandbox, sandboxRootProblem } from '../sandbox';
import { type Decision, decide, denyRuleFor, type Rules } from '../settings';
import { type Risk, type ToolContext, type ToolDef, traitsOf } from '../tools/registry';
import { displayPath } from '../tools/sensitive';
import { desktopReason, type Egress, egressReason, sendsOnlyThroughCode, sendsOut } from './egress';

/** Whether a tool call runs, asks the human first (and why), or is refused by a deny rule (`denyRule`, as written). */
export type Approval = {
  ask: boolean;
  reason?: string;
  deny?: string;
  denyRule?: string;
  /** What the yes covers beyond the call (AlwaysAsk.covers); with `once`, the call itself and nothing after it. */
  covers?: string;
  once?: boolean;
};

/**
 * Why a recovered call asks. Text can carry a call quoted from a file or page the model read, so allow rules and auto
 * mode don't cover it; a native call of the same tool would run as usual.
 */
export const RECOVERED_REASON =
  'the model wrote this call, or one shortly before it, as text instead of a real tool call, so it may come from something it read';

/**
 * Whether a call of the tool asks when the model wrote it as text: all but a plain read. Starting a subagent is safe in
 * itself, but what the task tells it to do it then does with real calls, which auto mode covers.
 */
export const asksAsText = (t: ToolDef, risk: ToolDef['risk'] = t.risk): boolean =>
  risk !== 'safe' || traitsOf(t).runsAgent;

/** What a yes to a call covers beyond it, for the end of its reason (Egress.covers). */
const yesCovers = (site: string) => `a yes covers ${site} until this conversation is closed`;

/** What approvalFor reads from the session. */
export interface ApprovalState {
  rules: Rules;
  cwd: string;
  ctx: ToolContext;
  auto: boolean;
  /** What the session's "don't ask again" answers cover: tools by name, and command rules (see sessionAllows). */
  allowed: Set<string>;
  autoApproveNetwork?: boolean;
  /**
   * The secret the conversation read, or the file outside the project that this call reads, when the egress guard is on
   * (`[permissions] askNetworkAfterSecrets`).
   */
  egress?: Egress;
  /**
   * Whether a command that runs unasked runs with the network off (the sandbox is on and works here). Only `true`
   * lets a script run unasked after a secret; without it every exec command then counts as sending data out.
   */
  egressOffline?: boolean;
  /** What of the owner's private data the conversation has read (EgressPolicy.privateTaint). */
  privateTaint?: string;
  /** The model wrote this call as text, or one that didn't run (TurnState.sentBack): anything beyond a read asks. */
  recovered?: boolean;
}

/**
 * The approval decision for one tool call, pulled out of Session so a test can call it. The order matters: a deny rule
 * wins over everything; then a recovered call asks; then a tool's alwaysAsk (protected writes, secret reads) asks even
 * under an allow rule and in auto mode; then, once the conversation has read a secret (`egress`, see egress.ts), a call
 * that can send data out asks the same way, and so does one that itself reads a file outside the project; after the
 * owner's private data (`privateTaint`) so do keys and clicks in another app; then ask and allow rules; then the
 * tool's risk with auto mode and "always allow" answers.
 *
 * Under either, a command whose only way out is code it runs (`swift build`, sendsOnlyThroughCode) is judged as
 * usual where the sandbox runs it offline (`egressOffline`): run unasked, it runs in the sandbox with the network off
 * (ToolRunner, sandbox.ts offline), so it can't send anything. When the usual answer is to ask, it asks as a network
 * call instead, since a command approved by hand runs outside the sandbox, online.
 */
export function approvalFor(t: ToolDef, args: Record<string, unknown>, risk: Risk, s: ApprovalState): Approval {
  const judged = judgedAs(t, args, s.ctx);
  const said = judged.map((a) => decide(s.rules, t.name, a, s.cwd));
  if (said.includes('deny')) return denial(t, args, judged[said.indexOf('deny')], s);
  const rule = ofEvery(said);
  if (s.recovered && asksAsText(t, risk)) {
    // Whoever says yes to a click quail found in text said yes to that click, and not to the site from now on.
    const asked = (t.covered || s.ctx.holdsMoney) && t.alwaysAsk?.(args as never, s.ctx);
    const covers = t.covered && typeof asked === 'object' ? asked.covers : s.egress?.covers;
    // What it would keep of a conversation with money records is said too: the yes is to that text (keepReason).
    const kept = s.ctx.holdsMoney && typeof asked === 'string' ? `; ${asked}` : '';
    return { ask: true, reason: `${RECOVERED_REASON}${kept}`, ...(covers !== undefined && { covers, once: true }) };
  }
  const asked = t.alwaysAsk?.(args as never, s.ctx);
  if (typeof asked === 'object') {
    // One question for both: a yes to the site is no answer to what the conversation read, unless it was told.
    const read = s.egress && sendsOut(t, args, risk) ? `; ${egressReason(s.egress)}` : '';
    return { ask: true, reason: `${asked.reason}${read}`, covers: asked.covers };
  }
  if (asked) return { ask: true, reason: asked };
  // Desktop input (the screen tool) runs no code, so whether the sandbox can cut the network off doesn't matter to it.
  const { desktopInput } = traitsOf(t);
  const runsCode = risk === 'exec' && !desktopInput;
  if (s.privateTaint && risk === 'exec' && desktopInput) return { ask: true, reason: desktopReason(s.privateTaint) };
  // Any command can send on a secret that is in the conversation; what one reads itself, only one that sends.
  const cantCutOff = runsCode && s.egressOffline === false && !s.egress?.thisCall;
  if (s.egress && (sendsOut(t, args, risk) || cantCutOff)) {
    const { covers } = s.egress;
    const lasts = covers === undefined ? '' : `; ${yesCovers(covers)}`;
    const egress = { ask: true, reason: `${egressReason(s.egress)}${lasts}`, covers };
    if (s.egressOffline !== true || !sendsOnlyThroughCode(t, args, risk)) return egress;
    const usual = usualApproval({ tool: t.name, judged, risk, rule, runsCode }, s);
    return usual.ask ? egress : usual;
  }
  if (rule !== 'ask' && t.covered?.(args as never, s.ctx)) return { ask: false };
  return usualApproval({ tool: t.name, judged, risk, rule, runsCode }, s);
}

/**
 * The arguments the rules judge a call by. A call that reads a file its arguments don't name is judged as if it named
 * it (ToolDef.ruleTarget), and one that takes several files once for each, as if that were its `path`
 * (ToolTraits.readsFiles). Never empty: a call without files is judged as it stands.
 */
function judgedAs(t: ToolDef, args: Record<string, unknown>, ctx: ToolContext): Record<string, unknown>[] {
  const target = t.ruleTarget?.(args as never, ctx);
  const files = target === undefined ? (traitsOf(t).readsFiles?.(args) ?? []) : [target];
  return files.length ? files.map((path) => ({ ...args, path })) : [args];
}

/**
 * What the rules say of a call that none denies, from what they say of each of its files: an ask rule on one covers the
 * call, and it is allowed only when every one is.
 */
function ofEvery(said: Decision[]): Decision {
  if (said.includes('ask')) return 'ask';
  return said.every((d) => d === 'allow') ? 'allow' : undefined;
}

/** The refusal of a call that a deny rule covers in `denied`, one of its judgedAs: it names the file that one reads. */
function denial(
  t: ToolDef,
  args: Record<string, unknown>,
  denied: Record<string, unknown>,
  { rules, cwd }: ApprovalState,
): Approval {
  const rule = 'a deny rule in your permissions';
  const which = traitsOf(t).readsFiles ? 'one of the files it reads' : 'the file it reads';
  const file = () => displayPath(cwd, resolvePath(cwd, String(denied.path)));
  return {
    ask: false,
    deny: denied === args ? rule : `${rule}, which covers ${file()}, ${which}`,
    denyRule: denyRuleFor(rules, t.name, denied, cwd),
  };
}

/** The call as usualApproval judges it, worked out by approvalFor. */
interface JudgedCall {
  tool: string;
  /** The arguments rules are matched against, once for each file the call reads (see judgedAs). */
  judged: Record<string, unknown>[];
  risk: Risk;
  /** What the permission rules say about the call. */
  rule: Decision;
  /** An exec call that runs code (not desktop input), so an unasked run goes in the sandbox. */
  runsCode: boolean;
}

/** The decision once deny rules, recovered calls, alwaysAsk and the egress guard have had their say. */
function usualApproval({ tool, judged, risk, rule, runsCode }: JudgedCall, s: ApprovalState): Approval {
  if (rule === 'ask') return { ask: true, reason: 'an "ask" rule in your permissions' };
  if (risk === 'safe' || rule === 'allow') return { ask: false };
  if (risk === 'network') return { ask: !s.autoApproveNetwork && !sessionAllows(s.allowed, tool, judged, s.cwd) };
  const autoRun = s.auto || sessionAllows(s.allowed, tool, judged, s.cwd);
  // An unasked command runs in the sandbox, which can't protect anything when the project is the home folder.
  const rootProblem = autoRun && runsCode && s.ctx.config.sandbox && canSandbox && sandboxRootProblem(s.cwd);
  if (rootProblem) return { ask: true, reason: rootProblem };
  return { ask: !autoRun };
}

/**
 * Whether the session's "don't ask again" answers cover a call. `allowed` holds a tool's name for the whole tool, and
 * for run_command the rule the answer named (`run_command(npm test*)`), which covers a command exactly as the same
 * allow rule in the settings would: every statement matched, and never a line quail can't read.
 */
function sessionAllows(allowed: Set<string>, tool: string, judged: Record<string, unknown>[], cwd: string): boolean {
  if (allowed.has(tool)) return true;
  const allow = [...allowed].filter((rule) => rule.startsWith(`${tool}(`));
  if (!allow.length) return false;
  return judged.every((args) => decide({ allow, deny: [], ask: [] }, tool, args, cwd) === 'allow');
}
