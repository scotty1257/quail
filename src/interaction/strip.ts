/** Remove injected context (web results, git status, hooks, attachments) from a stored user message, for display. */
export function stripContext(content: string): string {
  // A summary rides on whatever message comes first after a compaction, a `!` run included.
  const shell = content.replace(LEADING_SUMMARY, '').match(/^<user_shell command=("(?:[^"\\]|\\.)*")/);
  if (shell) {
    try {
      return `! ${JSON.parse(shell[1])}`;
    } catch {}
  }
  let out = content
    .replace(/\n\n<reminder>[\s\S]*<\/reminder>$/, '')
    .replace(/\n\n<attached_files>[\s\S]*<\/attached_files>$/, '');
  // Blocks the harness puts in front of what you typed, in whatever order they were added.
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out
      .replace(LEADING_SUMMARY, '')
      .replace(/^<context>[\s\S]*?<\/context>\n\n/, '')
      .replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '')
      .replace(/^<git_status>[\s\S]*?<\/git_status>\n\n/, '')
      .replace(/^<api_reference>[\s\S]*?<\/api_reference>\n\n/, '')
      .replace(/^<hook_context>[\s\S]*?<\/hook_context>\n\n/, '');
  }
  return out;
}

/**
 * The summary block compaction puts in front of the first kept message (see `withSummary` in src/agent/compaction.ts).
 * The one definition: compaction replaces it, the harness-message and owner-message tests skip it, and a session
 * looks for it to know whether any message still carries the summary.
 */
export const LEADING_SUMMARY = /^<conversation_summary>[\s\S]*?<\/conversation_summary>\n\n/;

/**
 * Messages quail sends in the user's role to steer the model — plan approval or feedback, a failed automatic check,
 * a stop hook, the finish check or the continue nudge — rather than something you typed. Compaction puts its summary
 * in front of the first kept message, which can be one of these, so the summary is skipped before the tag is matched.
 * It lives here, free of Node imports, so the browser client can tell these apart too; src/attachments.ts re-exports it.
 */
export function isHarnessMessage(content: string): boolean {
  return /^\[(plan feedback|plan approved[^\]]*|automatic check|Stop hook|finish check|continue|try it)\]/.test(
    content.replace(LEADING_SUMMARY, ''),
  );
}

/** The line a harness message is known by: its first, once a compaction summary in front of it is set aside. */
export function harnessNoteLine(content: string): string {
  return content.replace(LEADING_SUMMARY, '').split('\n')[0];
}

/**
 * What the session ends an interrupted reply with, so the model knows it was cut off (see the agent loop's
 * `finally`). A reply that is only this note says nothing of its own, which a client folding a turn needs to know.
 */
export const INTERRUPTED_NOTE = '[Interrupted by the user — stop here unless asked to continue.]';
