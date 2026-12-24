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
export function typedAfterEdit({ text: before, typedLine }: UserTurn, text: string): string | undefined {
  if (typedLine === undefined || !sharesWords(before, text)) return undefined;
  const [line, ...earlier] = typedLine.split('\n');
  const kept = earlier.filter((passage) => text.includes(passage));
  return [line, ...kept, ...added(before, text)].filter(Boolean).join('\n');
}

/** A word, as WORD has it, or one sign: what an edit is compared by. */
const TOKEN = new RegExp(`${WORD.source}|\\S`, 'gu');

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
  const old = before.match(TOKEN) ?? [];
  const now = [...text.matchAll(TOKEN)].map((m) => ({ token: m[0], from: m.index, to: m.index + m[0].length }));
  const shorter = Math.max(1, Math.min(old.length, now.length));
  const parts = diffArrays(
    old,
    now.map((t) => t.token),
    { maxEditLength: Math.max(Math.sqrt(DIFF_BUDGET), DIFF_BUDGET / shorter) },
  );
  const passages: string[] = [];
  let at = 0;
  for (const part of parts ?? []) {
    if (part.removed) continue;
    const from = at;
    at += part.value.length;
    if (part.added) passages.push(text.slice(now[from].from, now[at - 1].to));
  }
  return passages.filter((passage) => /[\p{L}\p{N}]/u.test(passage));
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
  const words = (s: string): string[] => s.toLowerCase().match(WORD) ?? [];
  const pairs = (all: string[]) => all.slice(1).map((word, i) => `${all[i]} ${word}`);
  const before = words(piped);
  const after = words(text);
  if (after.length < 2) return before.includes(after[0] ?? '');
  const held = new Set(pairs(before));
  return pairs(after).some((pair) => held.has(pair));
}
