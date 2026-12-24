/**
 * Where a line stands in a file of any language: the names of the functions, classes and other blocks around it, read
 * from the indents. Tells a placeholder that was in a function before from one that stands in for its code (#369).
 */

/** A line that opens a block without a name: what is in an `if` is in the function around it. */
const CONTROL =
  /^(?:if|else|elif|elsif|unless|for|foreach|while|until|loop|do|switch|select|case|when|default|match|try|catch|except|rescue|finally|ensure|with|async (?:with|for)|using|begin|return)\b/;
/** A line that belongs to the header above it: the end of a signature on several lines, or a brace of its own. */
const REST_OF_HEADER = /^(?:[)\]}]|\{$)/;
/** A comment, or a line for the C preprocessor, which can be at any indent without ending a block. */
const COMMENT = /^(?:\/\/|\/\*|\*|#|<!--|--|;)/;
/** The name a header declares, or the one before its parameters. A call with a title (`it('reads', …`) has none. */
const NAME =
  /\b(?:class|interface|struct|enum|trait|impl|type|module|namespace|function|func|fn|fun|def|const|let|var)\s+([\w$]+)|\b(?!function\b)([\w$]+)\((?!['"`])/;

export const indentWidth = (l: string) => l.length - l.trimStart().length;

/** What a block is called by its first line: its name, or the whole line when it has none, as an HTML tag. */
function nameOf(header: string): string {
  const [, declared, called] = NAME.exec(header) ?? [];
  return declared ?? called ?? header;
}

/** For each line, the names of the blocks around it, the outermost first. */
function placesIn(lines: string[]): string[][] {
  const open: { width: number; name?: string }[] = [];
  return lines.map((line) => {
    const text = line.trim();
    const width = indentWidth(line);
    const around = open.flatMap((b) => (b.width < width && b.name !== undefined ? [b.name] : []));
    if (!text || COMMENT.test(text)) return around;
    const isRest = REST_OF_HEADER.test(text);
    while (open.length && (isRest ? open.at(-1)!.width > width : open.at(-1)!.width >= width)) open.pop();
    if (!isRest) open.push(CONTROL.test(text) ? { width } : { width, name: nameOf(text) });
    return around;
  });
}

/**
 * Which of the lines `at` of `lines` were not in the same place among the lines `oldAt` of `oldLines`, or are there
 * more often now. A block that only one of the texts has doesn't count: it was renamed, or put around the line.
 */
export function newInPlace(lines: string[], at: number[], oldLines: string[], oldAt: number[]): Set<number> {
  const [now, old] = [placesIn(lines), placesIn(oldLines)];
  const names = [now, old].map((places) => new Set(places.flat()));
  // The blocks around a line by the names from the outermost on, so a method of one class isn't taken for another's.
  const blocksOf = (place: string[]) => {
    const known = place.filter((name) => names.every((n) => n.has(name)));
    return known.map((_, i) => JSON.stringify(known.slice(0, i + 1)));
  };
  const blocks = [now, old].map((places) => new Set(places.flatMap(blocksOf)));
  const keyOf = (line: string, place: string[]) =>
    `${blocksOf(place).findLast((block) => blocks.every((b) => b.has(block))) ?? ''} ${line.trim()}`;
  const left = new Map<string, number>();
  for (const i of oldAt) {
    const key = keyOf(oldLines[i], old[i]);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return new Set(
    at.filter((i) => {
      const key = keyOf(lines[i], now[i]);
      const count = left.get(key) ?? 0;
      left.set(key, count - 1);
      return count <= 0;
    }),
  );
}
