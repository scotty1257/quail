/** One statement of Python: its indent, and whether a block has to follow it. */
type Statement = { indent: string; opens: boolean };

/** What can start or end a string, a bracket or a comment. */
const MARKS = /\\.|"""|'''|["'#([{)\]}]/g;

/**
 * The statements of some Python, one for each that starts a line. The lines inside its brackets and strings belong to
 * it, and blank lines and comments to none, as Python reads them.
 */
function statementsOf(text: string): Statement[] {
  const statements: Statement[] = [];
  let depth = 0;
  let quote = '';
  let continued = false;
  for (const line of text.split(/\r?\n/)) {
    const starts = depth === 0 && !quote && !continued;
    let end = line.length;
    for (const { 0: mark, index } of line.matchAll(MARKS)) {
      if (quote) quote = mark === quote ? '' : quote;
      else if (mark === '#') {
        end = index;
        break;
      } else if ('([{'.includes(mark)) depth++;
      else if (')]}'.includes(mark)) depth = Math.max(0, depth - 1);
      else if (!mark.startsWith('\\')) quote = mark;
    }
    if (quote.length === 1) quote = ''; // it ends with its line
    const code = line.slice(0, end).trimEnd();
    continued = code.endsWith('\\');
    if (starts && code.trim()) statements.push({ indent: line.slice(0, line.search(/[^ \t]/)), opens: false });
    const statement = statements.at(-1);
    if (statement && code.trim() && depth === 0 && !quote) statement.opens = code.endsWith(':');
  }
  return statements;
}

/** Whether every block of some Python is where it has to be: deeper than the line that opens it, and nowhere else. */
function hasGoodBlocks(statements: Statement[]): boolean {
  const levels = [''];
  let opened = false;
  for (const { indent, opens } of statements) {
    const level = levels.at(-1)!;
    if (opened) {
      if (indent === level || !indent.startsWith(level)) return false;
      levels.push(indent);
    } else {
      while (levels.length && levels.at(-1) !== indent) levels.pop();
      if (!levels.length) return false;
    }
    opened = opens;
  }
  return !opened;
}

/**
 * Whether an edit that turned `before` into `after`, both Python, left a line outside every block or a block empty.
 * False when `before` had its blocks wrong already: then this can't tell what the edit did.
 */
export function breaksBlocks(before: string, after: string): boolean {
  return hasGoodBlocks(statementsOf(before)) && !hasGoodBlocks(statementsOf(after));
}
