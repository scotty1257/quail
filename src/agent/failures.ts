/**
 * Why a tool call failed, in a small fixed set, so telemetry can show which failures cost small models an extra round
 * (in the owner's telemetry about 1 in 7 code-mode tool results was a failure).
 */
export type FailureKind =
  | 'not_found' // the file or path doesn't exist, or isn't a file
  | 'no_match' // edit_file's old_string wasn't found, or matched more than once
  | 'invalid_args' // the arguments failed validation, or a required one was missing
  | 'unknown_tool' // a tool that doesn't exist, or isn't available to this agent
  | 'denied' // a permission rule, a hook, plan mode or the user turned it down
  | 'repeated' // the same call made several times; quail didn't run it again
  | 'refused' // quail's own guard turned it down (placeholder code, rewriting a big file)
  | 'command_failed' // run_command exited non-zero or didn't start
  | 'timeout' // run_command was stopped at its time limit, or fetch_url's page took too long
  | 'http_status' // fetch_url got a 4xx or 5xx answer (the code is in ToolOutcome.status)
  | 'blocked' // fetch_url's network guard refused a private address, redirect or DNS answer
  | 'bad_url' // fetch_url was given something that isn't a URL
  | 'empty_page' // fetch_url got an HTML page with no text, or an app shell that needs JavaScript
  | 'bot_check' // fetch_url was turned away by a site's bot check (Cloudflare, AWS WAF, DataDome, PerimeterX, reddit)
  | 'not_text' // fetch_url got a file that isn't a web page, such as a PDF, an image or an archive
  | 'other';

/** One call as a telemetry record carries it: the tool as the model meant it (unwrapped from call_tool). */
export interface ToolOutcome {
  tool: string;
  ok: boolean;
  kind?: FailureKind;
  /** The HTTP code behind an `http_status` failure. */
  status?: number;
  /** The stuck nudge (checks.stuckNudge) was appended to this call's result. */
  stuckNudge?: true;
  /** How quail repaired the call's shape before running it (bash→run_command, file_path→path, command array, path:line). */
  repairs?: string[];
}

/** What the session knows about a finished call. */
export interface FinishedCall {
  /** The tool name, unwrapped from call_tool. */
  tool: string;
  ok: boolean;
  /** The result text the model saw. */
  output?: string;
  /** The tool's one-line summary for the UI; several tools set a fixed one per failure. */
  summary?: string;
  /** Set when quail stopped the call before it ran: the session knows the reason without reading any text. */
  refused?: 'unknown_tool' | 'invalid_args' | 'denied' | 'repeated';
}

/** Messages edit_file gives when the call itself was malformed rather than the text not matching (see changesIn). */
const EDIT_SHAPE = /^(Give old_string|new_string is missing|Send one change per call|old_string is empty)/;

/**
 * run_command's last line (src/tools/shell.ts), and what quail may write after it: where a shortened test run is saved
 * whole (capSummarised), and the note on a command that failed again (stuckNote).
 */
const STATUS_LINE = new RegExp(
  [
    /\n\[(exit (?:\d+|null)|timed out after [\d.]+s|interrupted)\]/,
    /(?:\n\[Full output \([^\n]*\])?/,
    /(?:\n\n\[quail\] The command failed again after [^\n]*\nBefore editing again: [^\n]*)?$/,
  ]
    .map((part) => part.source)
    .join(''),
);

/**
 * How run_command's result says the command ended: `exit 1`, `timed out after 5s` or `interrupted`. Only the end of the
 * result counts: a command can print the same line, but quail's comes after everything it printed.
 */
export function commandStatus(output: string): string | undefined {
  return STATUS_LINE.exec(output)?.[1];
}

/** How run_command's status line says a failed command ended. */
function commandKind(output: string): FailureKind | undefined {
  const status = commandStatus(output);
  if (status?.startsWith('timed out')) return 'timeout';
  if (
    status?.startsWith('exit') ||
    /^Failed to start: /.test(output) ||
    /^Started background job #\d+ \(exited/.test(output)
  )
    return 'command_failed';
}

/** fetch_url's fixed summary per failure (readUrl in src/tools/web.ts). */
const FETCH_SUMMARY_KINDS: Record<string, FailureKind> = {
  'timed out': 'timeout',
  blocked: 'blocked',
  'bad URL': 'bad_url',
  'no readable text': 'empty_page',
  'bot check': 'bot_check',
  'not a web page': 'not_text',
};

/** How fetch_url says a fetch failed, with the HTTP code for an error status. */
function fetchOutcome(summary: string): { kind: FailureKind; status?: number } | undefined {
  const http = summary.match(/^HTTP (\d{3})$/);
  if (http) return { kind: 'http_status', status: Number(http[1]) };
  const kind = FETCH_SUMMARY_KINDS[summary];
  return kind ? { kind } : undefined;
}

/** The kind of a call that ran and failed, from the tool's fixed summary first and its message second. */
function ranKind(tool: string, output: string, summary: string): FailureKind {
  // First: a failed build often prints ENOENT or "not found" itself, and that is still the command failing.
  const command = tool === 'run_command' ? commandKind(output) : undefined;
  if (command) return command;
  if (summary === 'not found' || summary === 'is a directory') return 'not_found';
  if (/^File not found: /.test(output) || /\bENOENT\b/.test(output) || /^No (memory|note|todo) #/.test(output))
    return 'not_found';
  if (tool === 'edit_file' && summary === 'no match') return EDIT_SHAPE.test(output) ? 'invalid_args' : 'no_match';
  if (summary === 'placeholder rejected' || summary.startsWith('rewrite refused')) return 'refused';
  if (summary.startsWith('not run:')) return 'denied';
  if (/^\w+ (is required|needs an? \w+)\b/.test(output)) return 'invalid_args';
  return 'other';
}

/** Classify a finished tool call for telemetry. A successful call has no kind. */
export function classifyCall(c: FinishedCall): ToolOutcome {
  if (c.ok) return { tool: c.tool, ok: true };
  const fetched = !c.refused && c.tool === 'fetch_url' ? fetchOutcome(c.summary ?? '') : undefined;
  if (fetched) return { tool: c.tool, ok: false, ...fetched };
  const kind = c.refused ?? ranKind(c.tool, c.output ?? '', c.summary ?? '');
  return { tool: c.tool, ok: false, kind };
}
