import { isAbsolute, relative, resolve } from 'node:path';
import type { FailureKind } from './failures';
import { WRITE_TOOLS } from './toolcall';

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
}

/**
 * The rule: two failed command runs, each preceded since the run before it by an edit to the same file F. A command
 * that passes starts over; a rerun with no edits in between keeps the earlier edits in view; reads change nothing (a
 * model that re-read F and still edits blindly is the case this is for). Only `command_failed` counts: a timeout says
 * nothing about the edit. Fires at most once per watch, and the session keeps one watch per turn.
 */
export class StuckWatch {
  /** Files edited since the last command run. */
  private sinceRun = new Set<string>();
  /** Files edited before the last failed run (and after the run before it). */
  private beforeFail = new Set<string>();
  private fired = false;

  /** Observe a finished call. Returns the files to name when this call is the one the nudge goes on. */
  observe(call: WatchedCall): string[] | undefined {
    if (WRITE_TOOLS.has(call.tool)) {
      if (call.ok && call.path) this.sinceRun.add(call.path);
      return;
    }
    if (call.tool !== 'run_command') return;
    if (call.ok) {
      this.sinceRun.clear();
      this.beforeFail.clear();
      return;
    }
    if (call.kind !== 'command_failed' || !this.sinceRun.size) return;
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
    `[quail] The tests failed again after you edited ${names}.`,
    `Before editing again: find the failing assertion in the output above, re-read ${names}, and say in one line what is wrong and why your last edit didn't fix it.`,
  ].join('\n');
}

/** An edit's `path` argument as one name per file, relative to the project, so `a.py` and `./a.py` match. */
export function projectPath(cwd: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || !path) return;
  const rel = relative(cwd, resolve(cwd, path));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : resolve(cwd, path);
}
