import { suggestRule } from '../settings';
import { runCommandTool } from '../tools/shell';
import type { Approval } from './approval';
import type { ApprovalAnswer, ApprovalRequest } from './events';

/** Why quail asks before running a build command it found on its own. */
const REASON =
  'quail found this project\'s build command and wants to run it after edits, so compiler errors go straight back to the model (set checks.auto = "off" to stop)';

/**
 * The approval for build and test commands quail detects (checks.auto). They run project code, so they go through
 * the same approval as run_command, once per command per session: the answer is remembered, a deny rule refuses it
 * without asking, and a command the rules already allow runs without asking.
 */
export class AutoCheckGate {
  /** Commands decided this session: allowed (true) or declined (false). */
  private decided = new Map<string, boolean>();
  /** Commands the user approved by hand: they run like an approved run_command, outside the sandbox. */
  private approvedByUser = new Set<string>();

  /**
   * Whether `command` may run. `approval` is the session's decision for a run_command call; `allowForProject` saves
   * the rule when the user answers "always for this project".
   */
  async allow(
    command: string,
    o: {
      cwd: string;
      approval: (args: { command: string }) => Approval;
      approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
      allowForProject: (rule: string) => void;
    },
  ): Promise<boolean> {
    const known = this.decided.get(command);
    if (known !== undefined) return known;
    const args = { command };
    const need = o.approval(args);
    if (need.deny || !need.ask) {
      this.decided.set(command, !need.deny);
      return !need.deny;
    }
    const rule = suggestRule('run_command', args, o.cwd);
    const answer = await o.approve({ tool: runCommandTool, label: command, args, risk: 'exec', reason: REASON, rule });
    const ok = answer === 'yes' || answer === 'always' || answer === 'project';
    if (answer === 'project' && rule) o.allowForProject(rule);
    if (ok) this.approvedByUser.add(command);
    this.decided.set(command, ok);
    return ok;
  }

  /** Whether a detected check runs in the sandbox: unless the user approved it by hand, when the sandbox is on. */
  sandboxed(command: string, sandboxOn: boolean): boolean {
    return sandboxOn && !this.approvedByUser.has(command);
  }
}
