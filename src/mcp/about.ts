/**
 * What a server says one of its tools, resources or prompts is, on one line: the first line with text in `texts`,
 * which are tried in order (a description, then a title). '' when none has any. A FastMCP description is the Python
 * docstring as written, which starts on a new line, and a server may send null where the protocol has a string.
 */
export function aboutLine(...texts: unknown[]): string {
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    const line = text.split('\n').find((l) => l.trim());
    if (line) return line.trim();
  }
  return '';
}
