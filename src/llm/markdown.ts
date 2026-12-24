/** What the end of a reply's text stands in, so that a tag or a call it only shows is told from a real one. */

/**
 * The code block still open at the end of `text`: its fence, of three or more backticks or tildes, and its label. Both
 * are empty when none is open. A block ends at a fence of its own kind and at least its own length, so one that shows
 * Markdown can hold others.
 */
export function openBlock(text: string): { fence: string; label: string } {
  let open = { fence: '', label: '' };
  for (const [, fence, after] of text.matchAll(/^[ \t]*(`{3,}|~{3,})([^\n]*)$/gm)) {
    const label = after.trim();
    if (!open.fence) open = label.includes('`') ? open : { fence, label };
    else if (!label && fence.startsWith(open.fence)) open = { fence: '', label: '' };
  }
  return open;
}

/** Whether inline code is still open at the end of `line`: a run of one or two backticks, or `<code>`, with no other. */
export function endsInInlineCode(line: string): boolean {
  const ticks = line.replace(/`{3,}/g, '').match(/`+/g) ?? [];
  return ticks.length % 2 === 1 || /<code\b[^>]*>\s*$/i.test(line);
}
