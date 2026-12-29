/** The longest chart that is drawn: a longer one would take a noticeable moment, and nobody could read it. */
export const FLOWCHART_MAX = 20_000;

/**
 * Whether a fenced block has its closing line, at least as long as the opening one and of the same character. marked
 * keeps both in `raw`, and draws a block still streaming in as if it ended with the text.
 */
function isClosed(raw: string): boolean {
  const lines = raw.trimEnd().split('\n');
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0])?.[1];
  const last = lines.length > 1 ? lines[lines.length - 1].trim() : '';
  return !!opening && last.length >= opening.length && last === opening[0].repeat(last.length);
}

/** What Mermaid allows above a chart's first line: front matter, `%%{init}%%` directives, comments and blank lines. */
const PREAMBLE = /^(?:\s*---[ \t]*\n[\s\S]*?\n[ \t]*---[ \t]*(?:\n|$))?(?:\s*%%\{[\s\S]*?\}%%|\s*%%[^\n]*(?:\n|$))*\s*/;

/**
 * The chart in a code block that can be drawn as a flowchart: a closed ```` ```mermaid ```` fence that starts with
 * `flowchart` or `graph`. Undefined for any other block, and for one still streaming in, which show as code.
 */
export function flowchartSource(token: { raw: string; text: string; lang?: string }): string | undefined {
  if (token.lang?.trim().split(/\s/)[0].toLowerCase() !== 'mermaid') return undefined;
  if (token.text.length > FLOWCHART_MAX || !isClosed(token.raw)) return undefined;
  return /^(?:flowchart|graph)(?!\w)/.test(token.text.replace(PREAMBLE, '')) ? token.text : undefined;
}
