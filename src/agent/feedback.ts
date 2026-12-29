import { randomUUID } from 'node:crypto';
import { apiIndex } from '../apidocs';
import { missingMemberHints } from '../apidocs/lookup';
import type { Config } from '../config';
import { LspStartError, lspFor } from '../lsp';
import { QUIET_MS } from '../lsp/client';
import { formatDiagnostics } from '../lsp/diagnostics';
import { hasTsConfig, highConfidenceErrors } from '../lsp/inferred';
import { resolvePath } from '../pathutil';
import type { Offline } from '../sandbox';
import { runCheck, type Settings } from '../settings';
import type { ToolResult } from '../tools/registry';
import { condenseOutput } from '../tools/testoutput';
import { countOf } from '../util/count';
import { untilStopped, within } from '../util/within';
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

/** What the user has already been told of servers that won't start: the folder, the server, and what to do about it. */
const reportedStartFailures = new Set<string>();

/**
 * The notice for a language server that failed to start, the first time it happens for that server in `cwd`; '' after
 * that. Without it a broken server meant no checks at all, silently (typescript-language-server in a project without
 * its own typescript), and the user had no way to know their model was editing blind.
 *
 * One that didn't start without the network may be broken as well, which shows in a conversation that has it: there is
 * something else to do about that, so it is told too.
 */
function startFailureNotice(cwd: string, e: LspStartError): string {
  const key = [cwd, e.server, e.fix].join('\0');
  if (reportedStartFailures.has(key)) return '';
  reportedStartFailures.add(key);
  return [`Checks after edits are off in this folder: the ${e.message}`, e.fix].join('\n');
}

/**
 * Errors the language server reports for a file right after an edit: `text` and `errors` when there are some, and
 * `failed` when the server failed to start. Undefined when clean or no server is known for the file.
 */
async function editDiagnostics(
  config: Config,
  cwd: string,
  path: string,
  isOffline: boolean,
): Promise<{ text: string; errors: number } | { failed: LspStartError } | undefined> {
  const abs = resolvePath(cwd, path);
  try {
    // A cold server (first edit) gets a few seconds to start; it keeps starting in the background either way.
    const client = await within(8000, lspFor(cwd, abs, config.lsp, { isOffline, isSandboxed: config.sandbox }));
    if (!client) return;
    const diags = await client.diagnostics(abs, 6000, QUIET_MS);
    // Not checked: the server hadn't reported on this text in time. Say nothing rather than guess.
    if (!diags) return;
    const all = diags.filter((d) => (d.severity ?? 1) === 1);
    const errors = client.server.id === 'typescript' && !hasTsConfig(abs) ? highConfidenceErrors(all) : all;
    if (!errors.length) return;
    const text = formatDiagnostics(path, errors, 1, 20);
    return { text: withHints(text, apiHints(config, cwd, text)), errors: errors.length };
  } catch (e) {
    return e instanceof LspStartError ? { failed: e } : undefined;
  }
}

/**
 * A successful edit's result with the check's failure or the compiler errors appended, and marked `warning`: the edit
 * stands, but it is no clean success. `notice` is what the check itself reported to the user (a sandbox warning, say).
 * Only code mode checks edits.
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
        warning: true,
      },
      notice: c.notice,
    };
  }
  if (o.mode !== 'code' || o.checks.lspDiagnostics === false || typeof o.path !== 'string' || o.signal.aborted)
    return { result };
  // `skip` says too that the conversation has read a secret.
  const isOffline = !!(o.offline || o.skip);
  const diag = await untilStopped(o.signal, editDiagnostics(o.config, o.cwd, o.path, isOffline));
  if (!diag) return { result };
  if ('failed' in diag) {
    const notice = startFailureNotice(o.cwd, diag.failed);
    return notice ? { result, notice } : { result };
  }
  return {
    result: {
      ...result,
      output: `${result.output}\n\n[compiler errors in ${o.path} after this edit — fix them]\n${diag.text}`,
      summary: `${result.summary ?? 'done'} · ${diag.errors} error${diag.errors === 1 ? '' : 's'}`,
      warning: true,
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
      summary: r.ok ? `passed · ${countOf(lines, 'line')}` : `failed (exit ${r.code})`,
      display: r.ok ? undefined : r.output.split('\n').slice(-8).join('\n'),
    },
  };
  if (r.ok) return { ok: true, message: '' };
  const failure = `[automatic check] \`${command}\` failed (exit ${r.code}). Fix the problems, then finish:\n\`\`\`\n${condenseOutput(r.output, 6000)}\n\`\`\``;
  return { ok: false, message: withHints(failure, apiHints(o.config, o.cwd, r.output)) };
}
