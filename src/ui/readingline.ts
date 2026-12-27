import { READING_LABEL, type Reading, readingCount } from '../interaction/reading';
import { compactTokens } from './barlayout';
import { displayWidth } from './graphemes';

/** A bar shorter than this says less than the count beside it. */
const BAR_MIN = 8;
const BAR_MAX = 20;

/** The busy line while the model reads, but for its label: the bar's two parts when it fits, the count, the details. */
export interface ReadingLine {
  bar?: { read: string; left: string };
  count: string;
  detail: string;
}

/** The end of the busy line, from all the turn's details to the least it may say: the key that stops the turn. */
export interface LineDetails {
  full: string;
  timed: string;
  key: string;
}

/**
 * How far the model has read, said in a row of `width` columns. As the row narrows, the turn's counts go first, then
 * the word "tokens" and the time, then the bar, and last the count, for a percentage. The key that stops the turn
 * stays. `plain` (a screen reader) has no bar, whose glyphs would be read out one by one.
 */
export function readingLine(reading: Reading, details: LineDetails, width: number, plain = false): ReadingLine {
  const { full, timed, key } = details;
  const long = readingCount(reading, compactTokens);
  const short = long.replace(/ tokens$/, '');
  const percent = `${Math.floor(share(reading) * 100)}%`;
  /** What the row has left once everything else on it is drawn: the spinner, the label, the count and the details. */
  const room = (count: string, detail: string) =>
    width - displayWidth(`* ${READING_LABEL} ${count} (${detail})`) - (plain ? 1 : 0);

  const withBar: [string, string][] = [
    [long, full],
    [long, timed],
    [short, timed],
    [short, key],
  ];
  for (const [count, detail] of plain ? [] : withBar) {
    const cells = Math.min(BAR_MAX, room(count, detail) - 1);
    if (cells >= BAR_MIN) return { bar: barOf(reading, cells), count, detail };
  }
  const [count, detail] = withBar.find(([c, d]) => room(c, d) >= 0) ?? [percent, key];
  return { count, detail };
}

const share = ({ processed, total }: Reading): number => Math.min(1, processed / total);

/** The bar in `cells` columns. It is full only once all is read. */
function barOf(reading: Reading, cells: number): { read: string; left: string } {
  const read = Math.floor(share(reading) * cells);
  return { read: '━'.repeat(read), left: '─'.repeat(cells - read) };
}
