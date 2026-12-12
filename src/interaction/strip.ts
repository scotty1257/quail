/** Remove injected context (web results, git status, hooks, attachments) from a stored user message, for display. */
export function stripContext(content: string): string {
  const shell = content.match(/^<user_shell command=("(?:[^"\\]|\\.)*")/);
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
      .replace(/^<conversation_summary>[\s\S]*?<\/conversation_summary>\n\n/, '')
      .replace(/^<context>[\s\S]*?<\/context>\n\n/, '')
      .replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '')
      .replace(/^<git_status>[\s\S]*?<\/git_status>\n\n/, '')
      .replace(/^<api_reference>[\s\S]*?<\/api_reference>\n\n/, '')
      .replace(/^<hook_context>[\s\S]*?<\/hook_context>\n\n/, '');
  }
  return out;
}
