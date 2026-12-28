import { basename } from 'node:path';
import type { ToolCall } from 'ollama';
import { shellRunOf } from '../attachments';
import { realTarget, resolvePath } from '../pathutil';
import { builtinTool, savedArgs, type ToolDef, traitsOf } from '../tools/registry';
import { normalizeText } from '../util/text';
import { kindOf } from './kind';
import { canonicalArguments, type StoredMessage, unwrapCall } from './request';
import { isCompacted, ranTool } from './storedcall';
import { asAnswered, withoutEditedNote } from './toolcall';

/**
 * What the conversation says stands on each line of a file, by line number; a line it says nothing certain about has
 * no entry. Going by the number as well as the text keeps rows apart that read the same: twenty of forty rows of
 * `0,0`, shown twice, are still twenty (#446).
 */
export type KnownLines = ReadonlyMap<number, string>;

const NOTHING: KnownLines = new Map();

/**
 * How each tool numbers a line: read_file, the edit tools' answers, and `cat -n`. The text of a document (a PDF, a Word
 * file) is numbered with another bar (src/tools/readdocument.ts), since it isn't the file's own lines.
 */
const NUMBERED = { read: /^\s*(\d+)│(.*)$/s, answer: /^ *(\d+) {2}(.*)$/s, command: /^\s*(\d+)\t(.*)$/s };

/** The note where the middle of a long text was cut out (capOutput, truncate, a big attachment). */
const CUT = /^(?:\[…|… \[)/;

/** What run_command writes after a command's own output. */
const AFTER_OUTPUT = /^\[(?:exit|note:|hint:) /;

/**
 * A command that does nothing but print one file, from its first line or from the one it names. What any other prints
 * may be from anywhere.
 */
const PRINTS_FILE =
  /^(?:cat|head(?: -n ?\d+| -\d+)?|tail (?:-n ?)?\+(?<tail>\d+)|sed -n (?<q>['"]?)(?<sed>\d+)(?:,(?:\d+|\$))?p\k<q>|(?<numbered>cat -n|nl -ba)) (?<p>['"]?)(?<path>[^\s'"]+)\k<p>$/;

/** A command that changes a file it names, other than by a redirect. */
const CHANGES_FILE =
  /\b(?:sed|perl)\b.*\s-\w*i|--(?:in-place|write|fix)\b|\b(?:mv|cp|tee|dd|truncate|patch|git (?:checkout|restore|apply))\s/;

/** The lines of `text` as the model is shown them. One with a lone \r keeps it: shown, it would look like two. */
const linesOf = (text: string) =>
  text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.split('\r').map(normalizeText).join('\r'));

/** `lines` by number, the first of them being line `from` of the file. */
const numbered = (lines: readonly string[], from: number): KnownLines =>
  new Map(lines.map((line, k) => [from + k, line]));

/** Whether two lines are the same but for spaces at the end, which a command's last line loses. */
const isSame = (a: string, b: string) => a.trimEnd() === b.trimEnd();

/** The lines of a text that starts at line `from` of the file, up to a cut or to what a tool wrote after it. */
function plainLines(text: string, from: number): KnownLines {
  const lines = linesOf(text);
  const end = lines.findIndex((line) => CUT.test(line) || AFTER_OUTPUT.test(line));
  if (end < 0) return numbered(lines, from);
  // The line before a cut may be only the start of one.
  return numbered(lines.slice(0, CUT.test(lines[end]) ? Math.max(0, end - 1) : end), from);
}

/** The lines that `text` shows with their numbers, but not the two beside a cut: either may be a part of one. */
function numberedLines(text: string, form: RegExp): KnownLines {
  const known = new Map<number, string>();
  let last = 0;
  let afterCut = false;
  for (const line of linesOf(text)) {
    if (CUT.test(line)) {
      known.delete(last);
      afterCut = true;
      continue;
    }
    const [, number, rest] = (!afterCut && form.exec(line)) || [];
    if (line) afterCut = false;
    if (number === undefined) continue;
    last = Number(number);
    known.set(last, rest);
  }
  return known;
}

/** The part of the file that an answer of the edit tools shows, after an edit or when they refuse one. */
function linesInAnswer(answer: string): KnownLines {
  const shown = /(?:now read|The whole file is|The closest text in the file is):\n((?: *\d+ {2}[^\n]*(?:\n|$))+)/;
  return numberedLines(shown.exec(answer)?.[1] ?? '', NUMBERED.answer);
}

/** `known` with `shown` added, or only `shown` when they disagree: the file has changed in between. */
function withShown(known: KnownLines, shown: KnownLines): KnownLines {
  const agrees = [...shown].every(([n, line]) => isSame(known.get(n) ?? line, line));
  return agrees ? new Map([...known, ...shown]) : shown;
}

/** The parts of a file that are known without a gap, in order. */
function partsOf(known: KnownLines): { start: number; lines: string[] }[] {
  const parts: { start: number; lines: string[] }[] = [];
  for (const [n, line] of [...known].sort(([a], [b]) => a - b)) {
    const part = parts.at(-1);
    if (part && part.start + part.lines.length === n) part.lines.push(line);
    else parts.push({ start: n, lines: [line] });
  }
  return parts;
}

/**
 * `known` after an edit put `to` in place of `from`, with the lines below moved to their new numbers. An edit matches
 * one place in the file. When that isn't in a part that is known, no line's number is certain any more.
 */
function withEdit(known: KnownLines, from: string, to: string): KnownLines {
  const old = linesOf(from).join('\n');
  const places = partsOf(known).filter(({ lines }) => lines.join('\n').includes(old));
  const before = places[0]?.lines.join('\n') ?? '';
  if (!old || places.length !== 1 || before.indexOf(old) !== before.lastIndexOf(old)) return NOTHING;
  const { start, lines } = places[0];
  const after = before.replace(old, () => linesOf(to).join('\n')).split('\n');
  const moved = after.length - lines.length;
  const others = [...known].filter(([n]) => n < start || n >= start + lines.length);
  return new Map([
    ...others.map(([n, line]): [number, string] => [n < start ? n : n + moved, line]),
    ...numbered(after, start),
  ]);
}

/** What is known after a call of an edit tool, going by its answer: one that was refused or failed changed nothing. */
function withChange(known: KnownLines, args: Record<string, unknown>, answer: string): KnownLines {
  if (isCompacted(answer)) return NOTHING;
  const content = linesOf(String(args.content ?? ''));
  const isWhole = !args.append && answer.startsWith(`${args.path} already has exactly this content`);
  if (isWhole || /^(?:Created|Wrote) /.test(answer)) return numbered(content, 1);
  const [, added, total] = /^Appended (\d+) lines? to .* \(now (\d+) lines?\)/s.exec(answer) ?? [];
  if (total)
    return new Map([...known, ...numbered(content.slice(0, Number(added)), Number(total) - Number(added) + 1)]);
  // The answer to an edit of several places, or one matched without its spaces, goes on before the full stop.
  if (answer.startsWith(`Edited ${args.path}.`))
    return withEdit(known, String(args.old_string ?? ''), String(args.new_string ?? ''));
  return answer.startsWith('Edited ') ? NOTHING : known;
}

/** Whether a command may change the file called `name`: what was known of its lines then isn't certain any more. */
function mayChange(command: string, name: string): boolean {
  const written = [...command.matchAll(/>\s*(['"]?)([^\s'";|&]+)\1/g)].some(([, , path]) => path.endsWith(name));
  return written || (command.includes(name) && CHANGES_FILE.test(command));
}

/** What an answered call makes of what is known of the file; `seen` when the model has read the answer. */
type Effect = (known: KnownLines, answer: string, seen: boolean) => KnownLines;

/** The effect of a command on what is known of the file at `abs`, which `isIt` tells by its path. */
function commandEffect(command: string, abs: string, isIt: (path: unknown) => boolean): Effect {
  const print = PRINTS_FILE.exec(command.trim().replace(/[ \t]+/g, ' '))?.groups;
  if (!print || !isIt(print.path)) return (known) => (mayChange(command, basename(abs)) ? NOTHING : known);
  return (known, answer, seen) => {
    if (!seen || isCompacted(answer)) return known;
    const from = Number(print.tail ?? print.sed ?? 1);
    return withShown(known, print.numbered ? numberedLines(answer, NUMBERED.command) : plainLines(answer, from));
  };
}

/** The effect of a call on what is known of the file at `abs`, undefined when it is about something else. */
function effectOf(
  tool: ToolDef | undefined,
  args: Record<string, unknown>,
  abs: string,
  isIt: (path: unknown) => boolean,
): Effect | undefined {
  if (traitsOf(tool).runsCommand) return commandEffect(String(args.command ?? ''), abs, isIt);
  if (!isIt(args.path)) return;
  return (known, answer, seen) => {
    const now = traitsOf(tool).writesPath ? withChange(known, args, answer) : known;
    if (!seen) return now;
    return withShown(now, traitsOf(tool).writesPath ? linesInAnswer(answer) : numberedLines(answer, NUMBERED.read));
  };
}

/**
 * A stored call as it ran, going by its `result`: the tool, the arguments it was given, with what the owner changed in
 * them before they said yes, and what it answered.
 */
function asItRan(call: ToolCall, result: string, tools: ReadonlyMap<string, ToolDef>) {
  const name = ranTool(call, result);
  const tool = tools.get(name) ?? builtinTool(name);
  const args = canonicalArguments(unwrapCall(call.function.name, call.function.arguments).args);
  const { said, edit } = withoutEditedNote(asAnswered(result));
  return { tool, args: { ...((tool && savedArgs(tool, args).at(-1)) ?? args), ...edit }, answer: said };
}

/** The files attached to a user's message (expandMentions), each with its text. */
const attachedFiles = (content: string) =>
  [...content.matchAll(/<file path="([^"\n]*)">\n([\s\S]*?)\n<\/file>/g)].map(([, path, text]) => ({ path, text }));

/**
 * What `messages` say of the file at real path `abs`: attached or printed by the user, answered by a tool that was
 * given its path, or written there by the model. The same lines from another file or a script say nothing about this
 * one: the model doesn't know that they are in it (#489). It goes by what is in the conversation now, so a line cut
 * short, a result capped on its way there and a part lost to compaction are not known.
 */
export function knownLines(
  abs: string,
  messages: readonly StoredMessage[],
  cwd: string,
  tools: ReadonlyMap<string, ToolDef>,
): KnownLines {
  const isIt = (path: unknown) => typeof path === 'string' && realTarget(resolvePath(cwd, path)) === abs;
  // The model hadn't read the answers to its last reply when it wrote it, though those calls may have changed the file.
  const lastReply = messages.findLastIndex((m) => m.role === 'assistant');
  let known = NOTHING;
  // The calls still without an answer: answers follow a reply in the order of its calls.
  let owed: ToolCall[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === 'assistant') owed = [...(m.tool_calls ?? [])];
    else if (m.role === 'tool') {
      const call = owed.shift();
      if (!call) continue;
      const { tool, args, answer } = asItRan(call, m.content, tools);
      known = effectOf(tool, args, abs, isIt)?.(known, answer, i < lastReply) ?? known;
    } else if (kindOf(m) === 'shell') {
      const run = shellRunOf(m.content);
      if (run) known = commandEffect(run.command, abs, isIt)(known, run.output, true);
    } else if (m.role === 'user')
      for (const f of attachedFiles(m.content)) if (isIt(f.path)) known = withShown(known, plainLines(f.text, 1));
  }
  return known;
}

/**
 * The first line (1-based) of a file's `text` that isn't known to stand there, or undefined when all are. In doubt a
 * line counts as unseen: one read too many costs a call, one too few the owner's text. Blank lines don't count.
 */
export function firstUnseenLine(text: string, known: KnownLines): number | undefined {
  const at = linesOf(text).findIndex((line, k) => line.trim() !== '' && !isSame(known.get(k + 1) ?? '', line));
  return at < 0 ? undefined : at + 1;
}

/** Whether `answer`, one of read_file about a file, shows a line of it that isn't known. */
export function showsMore(answer: string, known: KnownLines): boolean {
  return [...numberedLines(answer, NUMBERED.read)].some(([n, line]) => !isSame(known.get(n) ?? '', line));
}
