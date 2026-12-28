import { canSandbox, sandboxRootProblem } from '../sandbox';
import { decide, denyRuleFor, type Rules } from '../settings';
import { type Risk, type ToolContext, type ToolDef, traitsOf } from '../tools/registry';
import { displayPath } from '../tools/sensitive';
import { desktopReason, egressReason, sendsOnlyThroughCode, sendsOut } from './egress';

/** Whether a tool call runs, asks the human first (and why), or is refused by a deny rule (`denyRule`, as written). */
export type Approval = { ask: boolean; reason?: string; deny?: string; denyRule?: string };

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

/** What approvalFor reads from the session. */
export interface ApprovalState {
  rules: Rules;
  cwd: string;
  ctx: ToolContext;
  auto: boolean;
  /** What the session's "don't ask again" answers cover: tools by name, and command rules (see sessionAllows). */
  allowed: Set<string>;
  autoApproveNetwork?: boolean;
  /** What tainted the conversation, when the egress guard is on (`[permissions] askNetworkAfterSecrets`). */
  egress?: string;
  /**
   * Whether a command that runs unasked runs with the network off (the sandbox is on and works here). Only `true`
   * lets a script run unasked after a taint; without it every exec command counts as sending data out.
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
 * under an allow rule and in auto mode; then, once the conversation is tainted (`egress`, see egress.ts), a call that
 * can send data out asks the same way, and after the owner's private data (`privateTaint`) so do keys and clicks in
 * another app; then ask and allow rules; then the tool's risk with auto mode and "always allow" answers.
 *
 * After a taint, a command whose only way out is code it runs (`swift build`, sendsOnlyThroughCode) is judged as
 * usual where the sandbox runs it offline (`egressOffline`): run unasked, it runs in the sandbox with the network off
 * (ToolRunner, sandbox.ts offline), so it can't send anything. When the usual answer is to ask, it asks as a network
 * call instead, since a command approved by hand runs outside the sandbox, online.
 */
export function approvalFor(t: ToolDef, args: Record<string, unknown>, risk: Risk, s: ApprovalState): Approval {
  // A call that reads a file its arguments don't name is judged as if it named it (ToolDef.ruleTarget).
  const target = t.ruleTarget?.(args as never, s.ctx);
  const judged = target === undefined ? args : { ...args, path: target };
  const rule = decide(s.rules, t.name, judged, s.cwd);
  if (rule === 'deny')
    return {
      ask: false,
      deny:
        target === undefined
          ? 'a deny rule in your permissions'
          : `a deny rule in your permissions, which covers ${displayPath(s.cwd, target)}, the file it reads`,
      denyRule: denyRuleFor(s.rules, t.name, judged, s.cwd),
    };
  if (s.recovered && asksAsText(t, risk)) return { ask: true, reason: RECOVERED_REASON };
  const reason = t.alwaysAsk?.(args as never, s.ctx);
  if (reason) return { ask: true, reason };
  // Desktop input (the screen tool) runs no code, so whether the sandbox can cut the network off doesn't matter to it.
  const { desktopInput } = traitsOf(t);
  const runsCode = risk === 'exec' && !desktopInput;
  if (s.privateTaint && risk === 'exec' && desktopInput) return { ask: true, reason: desktopReason(s.privateTaint) };
  if (s.egress && (sendsOut(t, args, risk) || (runsCode && s.egressOffline === false))) {
    const egress = { ask: true, reason: egressReason(s.egress) };
    if (s.egressOffline !== true || !sendsOnlyThroughCode(t, args, risk)) return egress;
    const usual = usualApproval({ tool: t.name, judged, risk, rule, runsCode }, s);
    return usual.ask ? egress : usual;
  }
  return usualApproval({ tool: t.name, judged, risk, rule, runsCode }, s);
}

/** The call as usualApproval judges it, worked out by approvalFor. */
interface JudgedCall {
  tool: string;
  /** The arguments rules are matched against (a read's target path filled in, see ToolDef.ruleTarget). */
  judged: Record<string, unknown>;
  risk: Risk;
  /** What the permission rules say about the call. */
  rule: ReturnType<typeof decide>;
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
function sessionAllows(allowed: Set<string>, tool: string, args: Record<string, unknown>, cwd: string): boolean {
  if (allowed.has(tool)) return true;
  const rules = [...allowed].filter((rule) => rule.startsWith(`${tool}(`));
  return rules.length > 0 && decide({ allow: rules, deny: [], ask: [] }, tool, args, cwd) === 'allow';
}
