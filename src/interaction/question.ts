import type { ApprovalAnswer } from '../agent/events';
import { displayText, headText } from '../util/text';

/**
 * A multiple-choice question the model puts to the user with ask_user: how a call's loose arguments become a clean
 * question, and how the user's answer becomes the result the model reads. A question rides the approval route (an
 * ApprovalRequest that carries one), so the terminal, the hub and the web page all read this module: it stays pure,
 * with nothing from Node.
 */

export interface Question {
  /** The question, on one line. */
  text: string;
  /** The options, one line each, the model's recommendation first. Every surface lists SOMETHING_ELSE after them. */
  options: string[];
  /** Several options may be ticked, so the answer is `picks`, never `pick`. Left out for a question that takes one. */
  multiple?: true;
}

/** Ticked options, counted from 1, and the user's own words beside them. */
export interface Picks {
  options: number[];
  words?: string;
}

/**
 * How many options a question may hold and how long its text may be. The tool's description asks for 2 to 4; up to
 * 6 are accepted, since a model that sends 5 has still asked a usable question. The caps keep text that came from
 * something the model read from filling the box.
 */
export const QUESTION_LIMITS = { minOptions: 2, maxOptions: 6, questionChars: 300, optionChars: 200 } as const;

/** The line every surface adds after the options: it opens a text box for the user's own answer. */
export const SOMETHING_ELSE = 'Something else (type your answer)';

/**
 * What the model reads when nobody picked: Esc, a headless run or the eval harness (whose approvers answer yes or no
 * to everything), or an answer that names no option. It tells the model to go on, since a skipped question does not
 * end the turn.
 */
export const NO_ANSWER = 'No answer was given. Choose the option you think is best, and say which one you chose.';

/**
 * How each kind of result reads. questionResult writes them and answerSummary reads them back, so a reopened
 * conversation can show an answer from the saved result alone: an answer starts with CHOSE or OWN_WORDS, or for a
 * question that takes several options with the line CHOSE_THESE, and NO_ANSWER is the whole result. After CHOSE_THESE
 * comes a line for each option, marked with OPTION_MARK, then the user's own words after ALSO_OWN_WORDS when they
 * left some. NO_ANSWER_SUMMARY is what the transcript row says for NO_ANSWER.
 */
const CHOSE = 'The user chose: ';
const OWN_WORDS = 'The user answered in their own words: ';
const CHOSE_THESE = 'The user chose these options:';
const OPTION_MARK = '- ';
const ALSO_OWN_WORDS = 'They also answered in their own words: ';
const NO_ANSWER_SUMMARY = 'no answer';

/** What every refusal ends with, so a model that sent a bad list reads what a good one is. */
const WHAT_TO_SEND = 'Give 2 to 4 options, one short line each, your recommendation first.';

/**
 * A list marker a model puts before an option: "1. ", "2) ", "(b) ", "a) ", "B. ", "- ", "* ", "• ". The marker ends
 * at a space or at the end of the option, so an option that is only a marker ("-", "1.") is left empty and dropped,
 * while one that merely starts like a marker ("-O2 flag", "1.5 GB") is kept whole.
 */
const LIST_MARKER = /^(?:\(?(?:\d{1,2}|[a-z])[.)]|[-*•–—])(?:\s+|$)/i;

/** An option that only says "Other" or "Something else", with or without words in brackets after it. */
const OTHER_ONLY = /^(?:other|something else)[\s.:…]*(?:[([][^)\]]*[)\]])?[\s.:…]*$/i;

/**
 * Untrusted text as one line a surface can draw: no terminal escapes or control characters (it can come from
 * something the model read), and runs of whitespace as one space.
 */
function oneLine(value: string): string {
  return displayText(value).replace(/\s+/g, ' ').trim();
}

/** At most the first `max` characters of a line, never half an emoji. */
function capped(line: string, max: number): string {
  return headText(line, max).trimEnd();
}

/** The array a JSON string holds, or undefined when it holds none. */
function jsonArray(text: string): unknown[] | undefined {
  if (!text.trimStart().startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An `options` value as a list, however a local model sent it: one string becomes its lines (or the JSON array it
 * holds), and a number in a list becomes its digits ("How many columns?" with 2, 3, 4). Anything else comes back
 * unchanged. ask_user's schema runs this before validating, so the model can be told the plain shape (an array of
 * strings) while the loose ones still reach readQuestion.
 */
export function optionList(value: unknown): unknown {
  const list = typeof value === 'string' ? (jsonArray(value) ?? value.split(/\r\n?|\n/)) : value;
  if (!Array.isArray(list)) return list;
  return list.map((item) => (typeof item === 'number' ? String(item) : item));
}

/**
 * The options as the box lists them: each on one line without its list marker, empty and repeated ones dropped, and
 * a final "Other" dropped because the box always adds SOMETHING_ELSE. Repeats are judged after the cap and without
 * case, as the user would see them.
 */
function cleanOptions(value: unknown): string[] {
  const list = optionList(value);
  const options: string[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const option = capped(oneLine(item).replace(LIST_MARKER, '').trim(), QUESTION_LIMITS.optionChars);
    const key = option.toLowerCase();
    if (!option || seen.has(key)) continue;
    seen.add(key);
    options.push(option);
  }
  if (options.length && OTHER_ONLY.test(options[options.length - 1])) options.pop();
  return options;
}

/**
 * A question's text as every surface draws it: one line with nothing a surface must not draw (see oneLine), capped,
 * and '' when the value holds no text. readQuestion cleans with it and so does ask_user's label, so a call's row
 * names the same question whether it was asked, refused, or replayed from a saved conversation's raw arguments.
 */
export function questionText(value: unknown): string {
  return typeof value === 'string' ? capped(oneLine(value), QUESTION_LIMITS.questionChars) : '';
}

/**
 * The question a call's arguments hold, cleaned of the loose formatting a local model sends (see cleanOptions) and of
 * anything a surface must not draw (see questionText), or what to send instead.
 */
export function readQuestion(args: Record<string, unknown>): { question: Question } | { error: string } {
  const text = questionText(args.question);
  if (!text) return { error: `ask_user needs a question: one sentence in question. ${WHAT_TO_SEND}` };
  const options = cleanOptions(args.options);
  const { minOptions, maxOptions } = QUESTION_LIMITS;
  if (options.length < minOptions)
    return {
      error: [
        `ask_user needs at least ${minOptions} different options and got ${options.length}.`,
        WHAT_TO_SEND,
        'Leave out "Other": the user can always type their own answer.',
      ].join(' '),
    };
  if (options.length > maxOptions)
    return { error: `ask_user takes at most ${maxOptions} options and got ${options.length}. ${WHAT_TO_SEND}` };
  // Only true itself: the registry has already read a model's "true" or null (parseArgs).
  return { question: { text, options, ...(args.multiple === true ? { multiple: true } : {}) } };
}

/** Whether a value can number an option: a whole number from 1 up, and never a string of digits or a fraction. */
export function isOptionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Whether a value can be the options of `picks`: a list of one or more option numbers, none of them twice. Whether
 * they name options of a question is for pickedOptions, or the broker, to say. Read through a Set, which sees a hole
 * in the list as undefined where every() would step over it.
 */
export function isTickedList(value: unknown): value is number[] {
  if (!Array.isArray(value)) return false;
  const different = new Set<unknown>(value);
  return different.size > 0 && different.size === value.length && [...different].every(isOptionNumber);
}

/** The option a pick names (1-based), or undefined when it names none. */
export function pickedOption(q: Question, pick: unknown): string | undefined {
  return isOptionNumber(pick) ? q.options[pick - 1] : undefined;
}

/**
 * The options `picks` ticks, in the question's order whatever order they were ticked in, or undefined when the list
 * is anything but one or more different numbers that each name an option: one bad number and none of them count.
 */
export function pickedOptions(q: Question, options: unknown): string[] | undefined {
  if (!isTickedList(options) || options.some((n) => n > q.options.length)) return undefined;
  return q.options.filter((_, i) => options.includes(i + 1));
}

/**
 * An answer as the transcript row shows it after the arrow: one line a surface can draw, no longer than a question
 * may be. Typed words can hold anything at any length (a 3,000-character paste was drawn whole, about forty rows),
 * and an answer read back from a saved result comes from disk. An option is already shorter than the cap. Several
 * answers (ticked options, then the words beside them) are joined, each cut by itself, so long words never push an
 * option out. What has nothing to draw is left out, and when nothing is left the row says there was no answer rather
 * than end at the arrow. Only the row is shortened: the result the model reads keeps the user's whole text.
 */
function shownAnswer(...answers: string[]): string {
  const shown = answers.map((answer) => capped(oneLine(answer), QUESTION_LIMITS.questionChars));
  return shown.filter(Boolean).join('; ') || NO_ANSWER_SUMMARY;
}

/** The result for ticked options, the user's own words last (`words` is '' without any). ticksIn reads it back. */
function ticksResult(options: string[], words: string): { output: string; summary: string } {
  const lines = [CHOSE_THESE, ...options.map((option) => `${OPTION_MARK}${option}`)];
  if (words) lines.push(`${ALSO_OWN_WORDS}${words}`);
  return { output: lines.join('\n'), summary: shownAnswer(...options, words) };
}

/**
 * The options and then the words of a result ticksResult wrote, or undefined for any other text. An option is always
 * one line, so the options end at the first line without their mark, and all that follows is the words: they may hold
 * line breaks, and a line of them that looks like an option is still theirs.
 */
function ticksIn(output: string): string[] | undefined {
  const [first, ...lines] = output.split('\n');
  if (first !== CHOSE_THESE) return undefined;
  const unmarked = lines.findIndex((line) => !line.startsWith(OPTION_MARK));
  const end = unmarked < 0 ? lines.length : unmarked;
  if (end === 0) return undefined;
  const options = lines.slice(0, end).map((line) => line.slice(OPTION_MARK.length));
  if (end === lines.length) return options;
  const rest = lines.slice(end).join('\n');
  return rest.startsWith(ALSO_OWN_WORDS) ? [...options, rest.slice(ALSO_OWN_WORDS.length)] : undefined;
}

/**
 * What the model reads for an answer (the spec's table), and the short form the transcript row shows (shownAnswer:
 * typed words are put on one line and shortened there, never in what the model reads). Only typed words, a pick that
 * names an option and, for a question that takes several, ticks that all name one count as an answer: yes, always and
 * no come from approvers that know nothing of questions, and none of them chose anything. answerSummary reads the
 * summary back from the output; keep the two together.
 */
export function questionResult(q: Question, answer: ApprovalAnswer): { output: string; summary: string } {
  if (typeof answer === 'object' && 'pick' in answer && !q.multiple) {
    const option = pickedOption(q, answer.pick);
    if (option !== undefined) return { output: `${CHOSE}${option}`, summary: shownAnswer(option) };
  }
  if (typeof answer === 'object' && 'picks' in answer && q.multiple) {
    const options = pickedOptions(q, answer.picks.options);
    if (options) return ticksResult(options, answer.picks.words?.trim() ?? '');
  }
  if (typeof answer === 'object' && 'feedback' in answer) {
    const words = answer.feedback.trim();
    if (words) return { output: `${OWN_WORDS}${words}`, summary: shownAnswer(words) };
  }
  return { output: NO_ANSWER, summary: NO_ANSWER_SUMMARY };
}

/**
 * The summary questionResult gave for a result it wrote, read back from the result's text: the chosen option or
 * options, the typed words on one line and shortened as they were live, or that nobody answered. Undefined for any
 * other text (a refused or interrupted call, another tool's output), so the caller can tell an answer from the rest.
 * This is how a reopened conversation shows a question's answer: the saved result is all it has, and what a tool
 * printed is otherwise not kept. The text is the result as the model read it, without the "(ran as ask_user)" line
 * quail puts first for a call made under another name (asAnswered removes it).
 */
export function answerSummary(output: string): string | undefined {
  if (output === NO_ANSWER) return NO_ANSWER_SUMMARY;
  const ticks = ticksIn(output);
  if (ticks) return shownAnswer(...ticks);
  const lead = [CHOSE, OWN_WORDS].find((start) => output.startsWith(start));
  return lead === undefined ? undefined : shownAnswer(output.slice(lead.length));
}
