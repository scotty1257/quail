/**
 * The pure pieces of /context (contextReport in ./perf): the cell grid, and the parsers that split the system prompt
 * and quail's added context into named parts. They only read the prompt, so the frozen prefix stays as it is.
 */

/** One category on the grid: the glyph it is drawn with and the tokens it holds. */
export interface GridCategory {
  glyph: string;
  tokens: number;
}

/**
 * Cells for each category by its share of the summed tokens, totalling `size` (largest remainder). A category with
 * any tokens gets at least one cell, taken from the largest, so a 300-token tool list does not vanish from the grid.
 */
export function allotCells(tokens: number[], size: number): number[] {
  const total = tokens.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 0) return tokens.map(() => 0);
  const exact = tokens.map((t) => (Math.max(0, t) / total) * size);
  const cells = exact.map(Math.floor);
  const byRemainder = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0]);
  for (let left = size - cells.reduce((a, b) => a + b, 0), k = 0; left > 0; left--, k++) cells[byRemainder[k][1]]++;
  tokens.forEach((t, i) => {
    if (t <= 0 || cells[i] > 0) return;
    const largest = cells.indexOf(Math.max(...cells));
    if (cells[largest] > 1) {
      cells[largest]--;
      cells[i] = 1;
    }
  });
  return cells;
}

/** The grid as text rows, glyphs spaced so a monospace cell reads square: one cell per 1/(rows × columns) of it. */
export function contextGrid(categories: GridCategory[], shape = { columns: 10, rows: 10 }): string[] {
  const size = shape.columns * shape.rows;
  const cells = allotCells(
    categories.map((c) => c.tokens),
    size,
  );
  const glyphs = categories.flatMap((c, i) => Array<string>(cells[i]).fill(c.glyph));
  const rows: string[] = [];
  for (let r = 0; r < shape.rows; r++) rows.push(glyphs.slice(r * shape.columns, (r + 1) * shape.columns).join(' '));
  return rows;
}

/** A named slice of the system prompt; the texts of all parts join back to the whole prompt. */
export interface PromptPart {
  name: string;
  text: string;
}

/** The longest part name shown, so a heading such as the repo map's long one keeps a table row short. */
const PART_NAME_MAX = 40;

const shortName = (heading: string) =>
  heading.length > PART_NAME_MAX ? `${heading.slice(0, PART_NAME_MAX - 1).trimEnd()}…` : heading;

/**
 * The system prompt cut at each `## ` heading line (the sections src/modes/index.ts joins), outside code fences. The
 * text before the first heading is "Instructions"; it is left out when it is blank.
 */
export function systemPromptParts(system: string): PromptPart[] {
  const parts: PromptPart[] = [{ name: 'Instructions', text: '' }];
  let fenced = false;
  for (const line of system.split(/(?<=\n)/)) {
    if (line.startsWith('```')) fenced = !fenced;
    if (!fenced && line.startsWith('## ')) parts.push({ name: shortName(line.slice(3).trim()), text: '' });
    parts[parts.length - 1].text += line;
  }
  return parts[0].text.trim() ? parts : parts.slice(1);
}

/** A block quail added to a user message, such as `<context>` or `<git_status>`, by its tag name. */
export interface AddedBlock {
  tag: string;
  text: string;
}

/**
 * A tag opening a line and then ending its own, closed on a line of its own: the shape of every block quail adds
 * (context, project_files, git_status, web_results, reminder, attached_files, api_reference, user_shell…). Inline
 * markup a person typed, such as `<b>bold</b>`, does not have it.
 */
const ADDED_BLOCK = /^<([a-z_]+)(?:\s[^>\n]*)?>\n[\s\S]*?\n?<\/\1>/gm;

/**
 * The tagged blocks in a user message, in order. The compaction summary is left out: /context counts it as the
 * earlier conversation, not as added context.
 */
export function addedContextBlocks(content: string): AddedBlock[] {
  return [...content.matchAll(ADDED_BLOCK)]
    .filter((m) => m[1] !== 'conversation_summary')
    .map((m) => ({ tag: m[1], text: m[0] }));
}
