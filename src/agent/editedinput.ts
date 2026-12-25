import { diffArrays } from 'diff';
import { inputBlock, pipedAlone, splitInput, untypedBlock } from '../attachments';
import type { UserTurn } from './revise';

/** A word, for sharesWords. Scripts written without spaces count by the character, or a whole clause is one word. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{N}]+/gu;

/** The start of an <input> block whose blank line was trimmed off, as when the words before it are deleted. */
const BARE_BLOCK = /^<input>\n/;

/**
 * An edited message's text, with what was piped into the old one still marked as piped. An edit is typed into the text
 * that is there, so without this a letter somebody piped in became the owner's words once a typo in it was fixed, and
 * memory could keep a statement from it. Only what can be told apart counts as typed:
 * - with the piped text left whole, whatever is before and after it,
 * - with none of it left, all of the new text.
 * A piped text that was changed stays piped, with whatever was typed into it.
 */
export function editedText(turn: UserTurn, text: string): string {
  const piped = pipedIn(turn);
  if (!piped) return text;
  const marked = BARE_BLOCK.test(text) ? `\n\n${text}` : text;
  if (splitInput(marked).input) return marked;
  const around = linesAround(text, piped);
  if (around === undefined) return sharesWords(piped, text) ? untypedBlock(text) : text;
  return around ? around + inputBlock(piped) : untypedBlock(piped);
}

/**
 * What counts as typed of an edited message whose old text the owner didn't write, or not all of it (typedLine): the
 * line they typed for it, what is left of earlier edits, and what this one adds. The rest came from a command file, its
 * commands' output or a calendar, and stays nobody's words. Undefined when nothing of the old text is left, and for any
 * other message: then the text itself says what was typed.
 */
export function typedAfterEdit(turn: UserTurn, text: string): string | undefined {
  const { text: before } = turn;
  // Saved before quail kept the line, a message that isn't marked as the owner's has nothing in it that is.
  const typedLine = turn.typedLine ?? (turn.own || turn.piped !== undefined ? undefined : '');
  if (typedLine === undefined || !(sharesWords(before, text) || repeatsLine(before, text))) return undefined;
  // The line keeps its place when it is empty, or the next edit would take this one's words for it.
  const [line, ...earlier] = splitInput(typedLine).owned.split('\n');
  const kept = earlier.filter((passage) => passage && text.includes(passage));
  return [line, ...kept, ...added(before, text)].join('\n');
}

/** A word, as WORD has it, or one sign: what an edit is compared by. */
const TOKEN = new RegExp(`${WORD.source}|\\S`, 'gu');

/** A token of the edited text, in small letters, and where it stands. */
interface Token {
  token: string;
  from: number;
  to: number;
}

/**
 * How much comparing two texts may cost, in steps of the diff: well under half a second. An edit that needs more is a
 * new text in all but name.
 */
const DIFF_BUDGET = 4_000_000;

/**
 * The passages of `text` that aren't in `before`, in their order. None when the two are too different to compare: too
 * little counts as typed then, never too much.
 */
function added(before: string, text: string): string[] {
  const old = inSmallLetters(before.match(TOKEN));
  const now = [...text.matchAll(TOKEN)].map(
    (m): Token => ({ token: m[0].toLowerCase(), from: m.index, to: m.index + m[0].length }),
  );
  const shorter = Math.max(1, Math.min(old.length, now.length));
  const parts = diffArrays(
    old,
    now.map((t) => t.token),
    { maxEditLength: Math.max(Math.sqrt(DIFF_BUDGET), DIFF_BUDGET / shorter) },
  );
  const words = wordsOf(before);
  const said = { words: new Set(words), pairs: new Set(pairsOf(words)) };
  const passages: string[] = [];
  let at = 0;
  for (const part of parts ?? []) {
    if (part.removed) continue;
    const from = at;
    at += part.value.length;
    if (!part.added) continue;
    for (const run of newRuns(now.slice(from, at), said, text)) passages.push(text.slice(run[0].from, run.at(-1)?.to));
  }
  return passages.filter((passage) => HAS_WORD.test(passage));
}

const HAS_WORD = /[\p{L}\p{N}]/u;

/** The words of a text, and each two of them that follow each other. */
interface Said {
  words: ReadonlySet<string>;
  pairs: ReadonlySet<string>;
}

/**
 * The runs of an added passage between the words that only repeat the old text. To a diff, a line that was moved or
 * copied is a new one, so a command's output in another order would count as typed. As in sharesWords, two words that
 * follow each other in the old text are a repeat. So is what a line of the passage holds when none of it is new: a list
 * of names keeps no two of them together once it is sorted another way.
 */
function newRuns(passage: Token[], before: Said, text: string): Token[][] {
  const words = passage.filter((t) => HAS_WORD.test(t.token));
  const pairs = pairsOf(words.map((w) => w.token));
  const repeated = new Set([
    ...words.filter((_, i) => before.pairs.has(pairs[i - 1]) || before.pairs.has(pairs[i])),
    ...byLine(words, text).flatMap((line) => (line.every((w) => before.words.has(w.token)) ? line : [])),
  ]);
  const runs: Token[][] = [[]];
  for (const token of passage) {
    if (repeated.has(token)) runs.push([]);
    else runs.at(-1)?.push(token);
  }
  return runs.filter((run) => run.length > 0);
}

/** The words of a passage of `text`, line by line. */
function byLine(words: Token[], text: string): Token[][] {
  const lines: Token[][] = [];
  let end = 0;
  for (const word of words) {
    const line = lines.at(-1);
    if (line && !LINE_BREAK.test(text.slice(end, word.from))) line.push(word);
    else lines.push([word]);
    end = word.to;
  }
  return lines;
}

const LINE_BREAK = /[\r\n]/;

/** Whether a line of `text` has only words that are in `before`: moved about, as when two columns are swapped. */
function repeatsLine(before: string, text: string): boolean {
  const old = new Set(wordsOf(before));
  const lines = text.split(LINE_BREAK).map(wordsOf);
  return lines.some((words) => words.length > 0 && words.every((word) => old.has(word)));
}

/** What was piped into a message, alone or after typed words, as the message holds it; undefined when nothing was. */
function pipedIn(turn: UserTurn): string | undefined {
  if (turn.piped !== undefined) return pipedAlone(turn.piped);
  return turn.own ? pipedAlone(splitInput(turn.text).input) : undefined;
}

/** `text` as a page's text box gives it back: every line ends in a line feed, whatever it ended in. */
const plainLines = (text: string) => text.replace(/\r\n?/g, '\n');

/** What `edited` holds before and after the lines of `input`, or undefined when those aren't all there. */
function linesAround(edited: string, input: string): string | undefined {
  const text = plainLines(edited);
  const piped = plainLines(input);
  const at = `\n${text}\n`.indexOf(`\n${piped}\n`);
  if (at < 0) return undefined;
  const parts = [text.slice(0, at), text.slice(at + piped.length)];
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Whether two words that follow each other in `text` also do in `piped` (or its only word is there). A pair is little
 * enough that no statement gets through, and a common one ("in the") only means that less counts as typed.
 */
function sharesWords(piped: string, text: string): boolean {
  const before = wordsOf(piped);
  const after = wordsOf(text);
  if (after.length < 2) return before.includes(after[0] ?? '');
  const held = new Set(pairsOf(before));
  return pairsOf(after).some((pair) => held.has(pair));
}

/** What was matched, each in small letters: after the match, because a letter such as İ becomes two when it is small. */
const inSmallLetters = (found: string[] | null) => (found ?? []).map((token) => token.toLowerCase());

const wordsOf = (text: string) => inSmallLetters(text.match(WORD));

/** Each word with the one after it. */
const pairsOf = (words: string[]) => words.slice(1).map((word, i) => `${words[i]} ${word}`);
