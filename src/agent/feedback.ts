import { randomUUID } from 'node:crypto';
import { apiIndex } from '../apidocs';
import { missingMemberHints } from '../apidocs/lookup';
import { condenseOutput } from '../checks';
import type { Config } from '../config';
import { lspFor } from '../lsp';
import { formatDiagnostics } from '../lsp/diagnostics';
import { resolvePath } from '../pathutil';
import type { Offline } from '../sandbox';
import { runCheck, type Settings } from '../settings';
import type { ToolResult } from '../tools/registry';
import type { AgentEvent } from './events';

/**
 * What goes back to the model after a successful edit in code mode, so it fixes what it broke in the same turn:
 * the configured `afterEdit` check's failure, or else the language server's errors for the file. Both carry the real
 * members of documented library types the errors name.
 */

/** For "X has no member Y" errors on documented library types, the real members ('' when there are none). */
export function apiHints(config: Config, cwd: string, errors: string): string {
  if (config.apiDocs?.auto === false) return '';
  try {
    const idx = apiIndex(config, cwd);
    return idx ? missingMemberHints(idx, errors) : '';
  } catch {
    return '';
  }
}

const withHints = (text: string, hints: string) =>
  hints ? `${text}\n\n<api_reference>\n${hints}\n</api_reference>` : text;

/** Errors the language server reports for a file right after an edit (undefined when clean or unavailable). */
async function editDiagnostics(
  config: Config,
  cwd: string,
  path: string,
): Promise<{ text: string; errors: number } | undefined> {
  const abs = resolvePath(cwd, path);
  try {
    // A cold server (first edit) gets a few seconds to start; it keeps starting in the background either way.
    const client = await Promise.race([
      lspFor(cwd, abs, config.lsp),
      new Promise<undefined>((r) => setTimeout(r, 8000)),
    ]);
    if (!client) return;
    const diags = await client.diagnostics(abs, 6000);
    const errors = diags.filter((d) => (d.severity ?? 1) === 1);
    if (!errors.length) return;
    const text = formatDiagnostics(path, errors, 1, 20);
    return { text: withHints(text, apiHints(config, cwd, text)), errors: errors.length };
  } catch {
    return;
  }
}

/**
 * A successful edit's result with the check's failure or the compiler errors appended. `notice` is what the check
 * itself reported to the user (a sandbox warning, say). Only code mode checks edits.
 */
export async function editFeedback(
  result: ToolResult,
  o: {
    config: Config;
    cwd: string;
    mode: string;
    checks: Settings['checks'];
    path: unknown;
    signal: AbortSignal;
    sandbox: boolean;
    /** Set once the conversation is tainted: the check runs with the network off (see runCheck). */
    offline?: Offline;
    /** Set when the check can't run offline after a taint: it is skipped, and this says why. */
    skip?: string;
  },
): Promise<{ result: ToolResult; notice?: string }> {
  const check = o.mode === 'code' ? o.checks.afterEdit : '';
  if (check && o.skip) return { result, notice: o.skip };
  if (check && !o.signal.aborted) {
    const c = await runCheck(check, o.cwd, o.signal, 120, o.sandbox, o.offline);
    if (c.ok) return { result, notice: c.notice };
    const failure = `[automatic check \`${check}\` failed after this edit — fix it]\n${condenseOutput(c.output, 4000)}`;
    return {
      result: {
        ...result,
        output: `${result.output}\n\n${withHints(failure, apiHints(o.config, o.cwd, c.output))}`,
        summary: `${result.summary ?? 'done'} · check failed`,
      },
      notice: c.notice,
    };
  }
  if (o.mode !== 'code' || o.checks.lspDiagnostics === false || typeof o.path !== 'string' || o.signal.aborted)
    return { result };
  const diag = await editDiagnostics(o.config, o.cwd, o.path);
  if (!diag) return { result };
  return {
    result: {
      ...result,
      output: `${result.output}\n\n[compiler errors in ${o.path} after this edit — fix them]\n${diag.text}`,
      summary: `${result.summary ?? 'done'} · ${diag.errors} error${diag.errors === 1 ? '' : 's'}`,
    },
  };
}

/**
 * Run the turn's `verify` check, shown in the transcript as a 'check' call. Returns the check's result; when it
 * failed, `message` is the harness message that sends the failure (and any API hints) back to the model.
 */
export async function* runVerify(
  command: string,
  o: { config: Config; cwd: string; signal: AbortSignal; sandbox: boolean; offline?: Offline },
): AsyncGenerator<AgentEvent, { ok: boolean; message: string }> {
  const id = randomUUID();
  yield { type: 'tool_start', id, name: 'check', label: command };
  const started = Date.now();
  const r = await runCheck(command, o.cwd, o.signal, 300, o.sandbox, o.offline);
  if (r.notice) yield { type: 'notice', text: r.notice };
  const lines = r.output ? r.output.split('\n').length : 0;
  yield {
    type: 'tool_end',
    id,
    name: 'check',
    label: command,
    ms: Date.now() - started,
    result: {
      output: r.output,
      isError: !r.ok,
      summary: r.ok ? `passed · ${lines} lines` : `failed (exit ${r.code})`,
      display: r.ok ? undefined : r.output.split('\n').slice(-8).join('\n'),
    },
  };
  if (r.ok) return { ok: true, message: '' };
  const failure = `[automatic check] \`${command}\` failed (exit ${r.code}). Fix the problems, then finish:\n\`\`\`\n${condenseOutput(r.output, 6000)}\n\`\`\``;
  return { ok: false, message: withHints(failure, apiHints(o.config, o.cwd, r.output)) };
}
