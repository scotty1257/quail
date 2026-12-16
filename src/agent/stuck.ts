import { isAbsolute, relative } from 'node:path';
import { resolvePath } from '../pathutil';
import { traitsByName } from '../tools/registry';
import type { FailureKind } from './failures';

/**
 * The stuck nudge (checks.stuckNudge, off by default): notice a model that keeps editing one file and rerunning tests
 * that keep failing, and ask it once a turn to read the failing assertion before it edits again. In 126 recorded
 * qwen3.5:4b runs, 15 ended at the step limit and about 12 of those looped edit F → test → fail → edit F, up to six
 * times, without ever reading what failed. It complements the repeat guard (src/agent/repeats.ts), which catches
 * identical calls, not different edits that fail the same way.
 */

/** One finished tool call, as the watch needs it. */
export interface WatchedCall {
  /** The tool as the model meant it (unwrapped from call_tool). */
  tool: string;
  ok: boolean;
  kind?: FailureKind;
  /** The file an edit_file or write_file call changed, relative to the project. */
  path?: string;
  /** run_command's command text. */
  command?: string;
  /** run_command started a background job: its "ok" says nothing about whether anything passes. */
  background?: boolean;
}

/**
 * The rule: two failed command runs, each preceded since the run before it by an edit to the same file F. Only a
 * command that failed earlier in this watch passing (same text) starts over: `cat F`, `ls` or a background job
 * passing says nothing about the tests, so they are ignored, as are reads (a model that re-read F and still edits
 * blindly is the case this is for). A rerun with no edits in between keeps the earlier edits in view. Only
 * `command_failed` counts as a failure: a timeout says nothing about the edit. Fires at most once per watch, and the
 * session keeps one watch per turn.
 */
export class StuckWatch {
  /** Files edited since the last command run. */
  private sinceRun = new Set<string>();
  /** Files edited before the last failed run (and after the run before it). */
  private beforeFail = new Set<string>();
  /** Commands that failed in this watch (trimmed); one of them passing means the loop is over. */
  private failed = new Set<string>();
  private fired = false;

  /** Observe a finished call. Returns the files to name when this call is the one the nudge goes on. */
  observe(call: WatchedCall): string[] | undefined {
    if (traitsByName(call.tool).writesPath) {
      if (call.ok && call.path) this.sinceRun.add(call.path);
      return;
    }
    if (call.tool !== 'run_command') return;
    const command = call.command?.trim() ?? '';
    if (call.ok) {
      if (call.background || !this.failed.has(command)) return;
      this.sinceRun.clear();
      this.beforeFail.clear();
      this.failed.clear();
      return;
    }
    if (call.kind !== 'command_failed') return;
    this.failed.add(command);
    if (!this.sinceRun.size) return;
    const again = [...this.sinceRun].filter((p) => this.beforeFail.has(p)).sort();
    this.beforeFail = this.sinceRun;
    this.sinceRun = new Set();
    if (!again.length || this.fired) return;
    this.fired = true;
    return again;
  }
}

/** The note appended to the failed command's result, after its output, naming the files edited before both failures. */
export function stuckNote(files: string[]): string {
  const names = files.length > 1 ? `${files.slice(0, -1).join(', ')} and ${files.at(-1)}` : files[0];
  return [
    `[quail] The command failed again after you edited ${names}.`,
    `Before editing again: find what failed in the output above (the error or failing check), re-read ${names}, and say in one line what is wrong and why your last edit didn't fix it.`,
  ].join('\n');
}

/**
 * An edit's `path` argument as one name per file, so `a.py`, `./a.py` and its absolute path match: relative to the
 * project inside it, absolute outside it (`~/x.py` expanded, as the file tools do).
 */
export function projectPath(cwd: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || !path) return;
  const abs = resolvePath(cwd, path);
  const rel = relative(cwd, abs);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs;
}
