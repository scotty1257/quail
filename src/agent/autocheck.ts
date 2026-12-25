import { suggestRule } from '../settings';
import { runCommandTool } from '../tools/shell';
import type { Approval } from './approval';
import type { ApprovalAnswer, ApprovalRequest } from './events';
import { deniedEdit, editedCall } from './toolcall';

/** Why quail asks before running a build command it found on its own. */
const REASON =
  'quail found this project\'s build command and wants to run it after edits, so compiler errors go straight back to the model (set checks.auto = "off" to stop)';

/**
 * The approval for build and test commands quail detects (checks.auto). They run project code, so they go through
 * the same approval as run_command, once per command per session: the answer is remembered, a deny rule refuses it
 * without asking, and a command the rules already allow runs without asking.
 */
export class AutoCheckGate {
  /** What runs for each command decided this session: itself, what the user changed it to, or nothing. */
  private decided = new Map<string, string | undefined>();
  /** Commands the user approved by hand: they run like an approved run_command, outside the sandbox. */
  private approvedByUser = new Set<string>();

  /**
   * What to run for the detected `command`: itself, or what the user changed it to, which then stands for it all
   * session. Nothing when it may not run; `notice` says why when that is not what the user chose. `approval` is the
   * session's decision for a run_command call; `allowForProject` saves the rule when the user answers "always for this
   * project".
   */
  async allow(
    command: string,
    o: {
      cwd: string;
      approval: (args: { command: string }) => Approval;
      approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
      allowForProject: (rule: string) => void;
    },
  ): Promise<{ run?: string; notice?: string }> {
    if (this.decided.has(command)) return { run: this.decided.get(command) };
    const args = { command };
    const need = o.approval(args);
    if (need.deny || !need.ask) {
      return this.decide(command, need.deny ? undefined : command);
    }
    const rule = suggestRule('run_command', args, o.cwd);
    const answer = await o.approve({ tool: runCommandTool, label: command, args, risk: 'exec', reason: REASON, rule });
    if (typeof answer === 'object' && 'edit' in answer) {
      const changed = changedCheck(args, answer.edit, o.approval);
      // Not decided: they want a check, so quail asks again rather than leave it off for the session.
      if ('problem' in changed)
        return {
          notice: `Nothing was run: the build check can't run as you changed it (${changed.problem}). quail will ask about the check again.`,
        };
      this.approvedByUser.add(changed.command);
      return this.decide(command, changed.command);
    }
    const ok = answer === 'yes' || answer === 'always' || answer === 'project';
    if (answer === 'project' && rule) o.allowForProject(rule);
    if (ok) this.approvedByUser.add(command);
    return this.decide(command, ok ? command : undefined);
  }

  private decide(command: string, run: string | undefined): { run?: string } {
    this.decided.set(command, run);
    return { run };
  }

  /** Whether a detected check runs in the sandbox: unless the user approved it by hand, when the sandbox is on. */
  sandboxed(command: string, sandboxOn: boolean): boolean {
    return sandboxOn && !this.approvedByUser.has(command);
  }
}

/** The check as the user changed it, or why it can't run: a deny rule covers it, or more than its command changed. */
function changedCheck(
  args: { command: string },
  edit: Record<string, unknown>,
  approval: (args: { command: string }) => Approval,
): { command: string } | { problem: string } {
  const edited = editedCall(runCommandTool, args, edit);
  if ('problem' in edited) return edited;
  if (Object.keys(edit).some((key) => key !== 'command')) return { problem: 'only its command can be changed' };
  const command = String(edited.args.command);
  if (!command.trim()) return { problem: 'the command is empty' };
  const need = approval({ command });
  return need.deny ? { problem: deniedEdit(need) } : { command };
}
