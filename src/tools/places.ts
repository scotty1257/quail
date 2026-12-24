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

/** A text as newInPlace compares it: the blocks around each line, and all its lines but the placeholders `at`. */
function readBlocks(lines: string[], at: number[]) {
  const places = placesIn(lines);
  const placeholders = new Set(at);
  const code = lines.map((l, i) => (placeholders.has(i) ? '' : l.trim()));
  const read = new Map<string, string[]>();
  /** The code in the block that `place` names, however deep. */
  const codeIn = (place: string[]) => {
    const key = JSON.stringify(place);
    const found = read.get(key) ?? code.filter((l, i) => l && isWithin(places[i], place));
    read.set(key, found);
    return found;
  };
  return { places, code: new Set(code), codeIn };
}

const isWithin = (place: string[], block: string[]) => block.every((name, depth) => place[depth] === name);

/**
 * Which of the lines `at` of `lines` were not in the same place among the lines `oldAt` of `oldLines`, or are there
 * more often now. A block that only one of the texts has may be one of the other's under a new name, or be put around
 * the line: then the code beside the line tells whether it was there (isTheSame).
 */
export function newInPlace(lines: string[], at: number[], oldLines: string[], oldAt: number[]): Set<number> {
  const [now, old] = [readBlocks(lines, at), readBlocks(oldLines, oldAt)];
  const names = [now, old].map(({ places }) => new Set(places.flat()));
  // The blocks around a line by the names from the outermost on, so a method of one class isn't taken for another's.
  const blocksOf = (place: string[]) => {
    const known = place.filter((name) => names.every((n) => n.has(name)));
    return known.map((_, i) => known.slice(0, i + 1));
  };
  const blocks = [now, old].map(({ places }) => new Set(places.flatMap(blocksOf).map((b) => JSON.stringify(b))));
  /** The innermost block around a line that both texts have. */
  const blockInBoth = (place: string[]) =>
    blocksOf(place).findLast((block) => blocks.every((b) => b.has(JSON.stringify(block)))) ?? [];
  const isInBoth = (place: string[]) => blockInBoth(place).at(-1) === place.at(-1);

  /** The blocks that only the old text has, when some of their code is nowhere in the new one. */
  let cut: string[][] | undefined;
  const cutBlocks = () => {
    const gone = new Map(old.places.filter((p) => !isInBoth(p)).map((p) => [JSON.stringify(p), p]));
    return [...gone.values()].filter((p) => old.codeIn(p).some((l) => !now.code.has(l)));
  };
  /**
   * Whether a placeholder in the block `place` can be the one that the old block `was` had. When a block has another
   * name now, or was put around the line or taken away, its code tells: at least half of it is still beside the
   * placeholder, and less of any block that was cut. With as much of one of those, `place` may be that one, and the
   * placeholder stands for its code (#517).
   */
  const isTheSame = (place: string[], was: string[]) => {
    if (isInBoth(place) && isInBoth(was)) return true;
    const code = new Set(now.codeIn(place));
    const kept = (block: string[]) => old.codeIn(block).filter((l) => code.has(l)).length;
    const own = kept(was);
    cut ??= cutBlocks();
    if (isInBoth(was)) return cut.every((block) => kept(block) < own);
    // Without any code of its own, a block that was taken away can't be told from one that was removed.
    if (own * 2 < old.codeIn(was).length || (own === 0 && isInBoth(place))) return false;
    return cut.every((block) => kept(block) < own || isWithin(was, block) || isWithin(block, was));
  };

  const keyOf = (line: string, place: string[]) => `${JSON.stringify(blockInBoth(place))} ${line.trim()}`;
  const left = new Map<string, string[][]>();
  for (const i of oldAt) {
    const key = keyOf(oldLines[i], old.places[i]);
    const places = left.get(key);
    if (places) places.push(old.places[i]);
    else left.set(key, [old.places[i]]);
  }
  return new Set(
    at.filter((i) => {
      const place = now.places[i];
      const were = left.get(keyOf(lines[i], place)) ?? [];
      const from = were.findIndex((was) => isTheSame(place, was));
      if (from >= 0) were.splice(from, 1);
      return from < 0;
    }),
  );
}
