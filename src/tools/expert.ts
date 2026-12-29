import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { missingKeyAdvice } from '../advice';
import { type Config, routeModel } from '../config';
import { DocumentError, openDocument } from '../documents';
import { expertAsk } from '../interaction/expertask';
import { questionText } from '../interaction/question';
import { isHosted, missingKey, remoteModel } from '../llm/providers';
import { MONEY_NOT_SENT } from '../llm/stayshere';
import { inOneLook, realRoot, realTarget, resolvePath, within } from '../pathutil';
import { sandboxRootProblem } from '../sandbox';
import { linesInFile } from '../util/filetext';
import { bytes } from '../util/format';
import { specialFileNote, specialKind } from '../util/plainfile';
import { inOneLine } from '../util/text';
import { isInside, splitLineSuffix } from './fs';
import { notFoundHint } from './nearfiles';
import {
  defineTool,
  type ExpertAnswer,
  type ExpertFile,
  type SentText,
  type ShownFile,
  type ShownSend,
  type ToolContext,
  type ToolResult,
  traitsFor,
} from './registry';
import { displayPath, secretReadReason } from './sensitive';

/** The tool's name, for the code that treats its calls apart: subagents never get it. */
export const ASK_EXPERT = 'ask_expert';

/** The most files one question may bring. */
export const EXPERT_FILES = 5;

/** The most questions one turn may put to the expert, in auto mode too: each one costs money. */
export const EXPERT_QUESTIONS = 3;

/** The longest question, in characters: the owner reads all of it before it is sent. Long text belongs in a file. */
const QUESTION_CHARS = 20_000;

/** The most characters read of one file: more than a request has room for (EXPERT_TOKENS in src/agent/expert.ts). */
const READ_CHARS = 500_000;

/** The model a question would go to, or why there is none to ask now, in words that say what to do about it. */
export type Expert = { model: string } | { problem: string };

/**
 * The expert of a session on `sessionModel`: `[models] heavy`, when that is a hosted model with its key set and not
 * the session's own. A heavy model on this machine would have to take the session's place in memory for each question.
 * createSession offers the tool by this as the session starts, and each call asks again: by then the owner may have
 * changed models, or a key be gone, while the tool list must stay as it was.
 */
export function expertFor(config: Config, sessionModel: string): Expert {
  const { heavy } = config.models;
  if (!heavy) return { problem: 'No heavy model is set: set [models] heavy to a hosted model to have one to ask.' };
  const model = routeModel(config, heavy);
  if (model === routeModel(config, sessionModel))
    return { problem: `This conversation runs on ${model}, the heavy model itself, so there is no other to ask.` };
  if (!isHosted(model))
    return { problem: `The heavy model is ${model}, which is not a hosted one: set [models] heavy to a hosted model.` };
  const remote = remoteModel(model);
  if (remote && missingKey(remote)) return { problem: `No API key for ${model}. ${missingKeyAdvice(remote)}` };
  return { model };
}

const fail = (output: string, summary: string): ToolResult => ({ output, summary, isError: true });

/** The JSON array that `text` holds, or undefined. */
function jsonArray(text: string): unknown[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A `files` value as a list, however a local model sent it: one string becomes the paths on its lines (or the JSON
 * array it holds), and `{"path": …}` in a list its path. A blank string comes back as it is, for the registry to read
 * as left out, and so does anything else, for the schema to refuse.
 */
export function fileList(value: unknown): unknown {
  const list = typeof value === 'string' && value.trim() ? (jsonArray(value) ?? value.split(/\r\n?|\n/)) : value;
  if (!Array.isArray(list)) return list;
  return list.map((item) => (item && typeof item === 'object' && 'path' in item ? item.path : item));
}

/**
 * The files a call names, blank ones left out. Everything that judges, shows or reads a call's files takes them from
 * here, so none is sent that the rules, the owner or the egress guard didn't see.
 */
function filesOf(args: Record<string, unknown>): string[] {
  const list = fileList(args.files);
  if (!Array.isArray(list)) return [];
  return list.filter((file): file is string => typeof file === 'string' && file.trim() !== '');
}

/** The files as they are read: without the line a `path:line` names, since a file is sent from its start. */
const plainFiles = (files: string[]): string[] => files.map((file) => splitLineSuffix({ path: file.trim() }).path);

/** The files a call would send: those it names, each once, however many names it has for one (a link, `./a.ts`). */
function filesToSend(args: Record<string, unknown>, cwd: string): string[] {
  const byPlace = new Map<string, string>();
  for (const file of filesOf(args)) {
    const abs = resolvePath(cwd, file);
    const place = realTarget(abs) ?? abs;
    if (!byPlace.has(place)) byPlace.set(place, file);
  }
  return [...byPlace.values()];
}

/** Why a file is not the model's to look at: `.env (an environment file)`, `~/notes.md (a file outside the project)`. */
function offLimits(file: string, cwd: string): string | undefined {
  const abs = resolvePath(cwd, file);
  const secret = secretReadReason(abs, cwd);
  if (secret) return secret;
  return isInside(cwd, abs) ? undefined : `${displayPath(cwd, abs)} (a file outside the project)`;
}

/**
 * Why a file needs the owner's yes in every mode before it leaves for the expert, undefined for an ordinary file of the
 * project. A chat without a project runs in the home folder, where being inside the folder says nothing: each file
 * there needs a yes, as it does in any folder the sandbox won't take for a project.
 */
function guarded(file: string, cwd: string): string | undefined {
  const reason = offLimits(file, cwd);
  if (reason || !sandboxRootProblem(cwd)) return reason;
  return `${displayPath(cwd, resolvePath(cwd, file))} (a file, with no project open)`;
}

/** What keeps a call from being asked at all, whatever its files hold. */
function unaskable(args: { question: string }, ctx: ToolContext): ToolResult | undefined {
  // A question is the model's own words, written with the figures in view.
  if (ctx.holdsMoney) return fail(MONEY_NOT_SENT, 'not sent');
  const { length } = args.question.trim();
  if (!length)
    return fail('ask_expert needs a question. Say what you want, what you tried and what happened.', 'empty');
  if (length > QUESTION_CHARS)
    return fail(
      `The question is ${length} characters long and may have ${QUESTION_CHARS}, so nothing was sent. Keep it short, and name the files that hold the rest.`,
      'question too long',
    );
  const expert = expertFor(ctx.config, ctx.model ?? '');
  if ('problem' in expert) return fail(`Nothing was sent. ${expert.problem} Go on without it.`, 'no expert to ask');
  if (!ctx.expertQuestionsLeft)
    return fail(
      `Nothing was sent: you asked the expert ${EXPERT_QUESTIONS} times in this turn, and that is the most. Go on with what it said, or tell the user what is still open.`,
      `asked ${EXPERT_QUESTIONS} times already`,
    );
  const { length: count } = filesToSend(args, ctx.cwd);
  if (count > EXPERT_FILES)
    return fail(
      `ask_expert takes at most ${EXPERT_FILES} files and got ${count}, so nothing was sent. Send the ones that matter most.`,
      'too many files',
    );
}

/** What a file has for the expert: its lines, or those of the document it is. */
type FileText = Pick<ExpertFile, 'textOf' | 'lines' | 'total'>;

/**
 * A file's text for the expert, undefined when it has none: the one place that reads it, whatever its kind. A PDF, Word,
 * Excel or PowerPoint file gives the text that read_file shows of it. Throws a DocumentError for one quail can't open.
 */
async function readText(
  path: string,
  { name, size, signal }: { name: string; size: number; signal: AbortSignal },
): Promise<FileText | 'picture' | undefined> {
  const opened = await openDocument(path, { name, size, signal });
  if (!opened)
    return linesInFile(path, { start: 1, count: Number.POSITIVE_INFINITY, room: READ_CHARS, perLine: 1, signal });
  if ('picture' in opened) return 'picture';
  const { what, lines } = opened;
  return { textOf: what, lines: linesWithin(lines, READ_CHARS), total: lines.length };
}

/** The first of a document's `lines` that fit in `chars` characters. No line is longer than that: TextLines breaks them. */
function linesWithin(lines: readonly string[], chars: number): string[] {
  let used = 0;
  const end = lines.findIndex((line) => {
    used += line.length + 1;
    return used > chars;
  });
  return lines.slice(0, end < 0 ? lines.length : end);
}

/** A file read for the expert: what is sent of it, its size, and a mark that is another one once either has changed. */
interface FileRead {
  file: ExpertFile;
  size: number;
  mark: string;
}

/** Why a file can't be sent: in the question to the owner, after its name, and in the answer the model gets. */
interface Unsendable {
  shown: string;
  told: ToolResult;
}

const unsendable = (shown: string, output: string, summary: string): Unsendable => ({
  shown,
  told: fail(output, summary),
});

const unreadable = (file: string): Unsendable =>
  unsendable(
    "can't be read",
    `${file} can't be read, so nothing was sent. Ask without it, or tell the user to check its permissions.`,
    'file not readable',
  );

/** The file a call names as `file`, read from `real`, or why it can't be sent. */
async function readForExpert(file: string, real: string, ctx: ToolContext): Promise<FileRead | Unsendable> {
  const info = await stat(real).catch((e: NodeJS.ErrnoException) => e);
  if (info instanceof Error) {
    if (info.code !== 'ENOENT' && info.code !== 'ENOTDIR') return unreadable(file);
    return unsendable(
      'not found',
      `File not found: ${file}.${notFoundHint(file, ctx)} Nothing was sent. files is a list of paths, like ["src/a.ts", "src/b.ts"].`,
      'file not found',
    );
  }
  if (info.isDirectory())
    return unsendable(
      'a folder',
      `${file} is a folder, so nothing was sent. Name the files in it that matter.`,
      'is a folder',
    );
  const special = specialKind(info);
  if (special)
    return unsendable(
      'not a regular file',
      `${specialFileNote(file, special)} Nothing was sent.`,
      'not a regular file',
    );
  let text: Awaited<ReturnType<typeof readText>>;
  try {
    text = await readText(real, { name: file, size: info.size, signal: ctx.signal });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    if (e instanceof DocumentError)
      return unsendable("can't be opened", `${e.message} Nothing was sent.`, "can't be opened");
    return unreadable(file);
  }
  if (text === 'picture')
    return unsendable(
      'a picture',
      `${file} is a picture, and the expert is only sent text, so nothing was sent. Leave it out, and put what matters of it in the question.`,
      'a picture',
    );
  if (!text)
    return unsendable(
      'a binary file',
      `${file} is a binary file, so nothing was sent. Leave it out, and put what matters of it in the question.`,
      'binary file',
    );
  return {
    file: { name: inOneLine(displayPath(ctx.cwd, resolvePath(ctx.cwd, file))), ...text },
    size: info.size,
    mark: createHash('sha256')
      .update(JSON.stringify([info.size, text]))
      .digest('hex'),
  };
}

/** What a call would send as the owner is asked: what the question shows, and what their yes is held to. */
async function sendShown(args: Record<string, unknown>, ctx: ToolContext): Promise<ShownSend> {
  const expert = expertFor(ctx.config, ctx.model ?? '');
  const model = 'problem' in expert ? undefined : expert.model;
  const looks = await Promise.all(
    filesToSend(args, ctx.cwd).map(async (file) => {
      const real = realTarget(resolvePath(ctx.cwd, file));
      return { file, real, read: real === undefined ? undefined : await readForExpert(file, real, ctx) };
    }),
  );
  const going = looks.flatMap(({ read }) => (read && 'mark' in read ? [read] : []));
  const says = sayAll(going, { model, question: String(args.question ?? '').trim() }, ctx);
  const files = looks.map(({ file, real, read }) => {
    if (!read) return { file, says: "can't be read" };
    if ('told' in read) return { file, real, says: read.shown };
    return { file, real, says: says[going.indexOf(read)], mark: read.mark };
  });
  return { model, files };
}

/** What the question says of each file that goes (saysOf). All together: they share the room `model` has for them. */
function sayAll(
  going: readonly FileRead[],
  { model, question }: { model?: string; question: string },
  ctx: ToolContext,
): string[] {
  const files = going.map(({ file }) => file);
  const sent = model === undefined ? undefined : ctx.expertSends?.(model, question, files);
  return going.map((read, i) => saysOf(read, sent?.[i]));
}

/**
 * Where a file is when this call may send it, judged again as it runs: the owner may have taken a while to answer, and
 * the name can lead to another file by then. Asked, they allowed the files they were shown and no other. Not asked, a
 * file that needs their yes now was swapped in since. A deny rule holds either way.
 */
function sendable(file: string, ctx: ToolContext): string | undefined {
  const abs = resolvePath(ctx.cwd, file);
  return inOneLook(() => {
    const real = realTarget(abs);
    if (real === undefined || (ctx.readBlocked?.(ASK_EXPERT, abs) ?? true)) return undefined;
    const allowed = ctx.approvedFiles ? ctx.approvedFiles.includes(real) : guarded(file, ctx.cwd) === undefined;
    return allowed ? real : undefined;
  });
}

/**
 * What the question says of a file that can go: its size, what goes in place of a document, and how much of it. A small
 * file can hold far more text than its size says, and more than the expert is sent.
 */
function saysOf({ size, file: { textOf, total } }: FileRead, sent: SentText | undefined): string {
  const part = sent && sentPart(sent, total);
  if (textOf === undefined) return part ? `${sizeText(size)}, ${part}` : sizeText(size);
  const how = part ?? (sent && sizeText(sent.bytes));
  return `${sizeText(size)}, sent as the text of ${textOf}${how ? `: ${how}` : ''}`;
}

/** The part of a file's text that goes, in words; undefined when all of it does. */
function sentPart({ bytes, cutAfter }: SentText, total: number | undefined): string | undefined {
  if (cutAfter === undefined) return undefined;
  const n = (x: number) => x.toLocaleString('en-US');
  const lines = cutAfter
    ? `lines 1 to ${n(cutAfter)}${total === undefined ? '' : ` of ${n(total)}`}`
    : 'a part of line 1';
  return `only the first ${sizeText(bytes)} of it, ${lines}`;
}

/** A file's size, or that of its text, as the question shows it. */
function sizeText(size: number): string {
  if (size < 1000) return `${size} bytes`;
  return size < 1e6 ? `${(size / 1000).toFixed(1)} KB` : bytes(size);
}

/**
 * Where a file really is when that is not where its name says, for the owner to see what a link stands for. The project
 * may have been opened through a link itself (/tmp is one), which makes no file in it another.
 */
function leadsTo(file: string, real: string | undefined, cwd: string): string | undefined {
  const [root, abs] = [realRoot(cwd), resolvePath(cwd, file)];
  const named = within(resolve(cwd), abs) ? join(root, relative(resolve(cwd), abs)) : abs;
  return real === undefined || real === named ? undefined : displayPath(root, real);
}

/** A file as the question to the owner lists it: its name, why it needs their yes, where a link leads, its size. */
function fileLine({ file, real, says }: ShownFile, cwd: string): string {
  const place = leadsTo(file, real, cwd);
  const name = guarded(file, cwd) ?? displayPath(cwd, resolvePath(cwd, file));
  return inOneLine([name, ...(place === undefined ? [] : [`really ${place}`]), says].join(', '));
}

/** The expert's answer as the calling model reads it: said to be advice, and what is missing of it or was not sent. */
function asAdvice(model: string, { text, cut, leftOut }: ExpertAnswer): ToolResult {
  if (text === undefined)
    return fail(`${model} stopped in the middle of its answer, so there is no advice. Go on without it.`, 'no answer');
  const advice = text.trim();
  if (!advice && cut)
    return fail(
      `${model} used up the length of its answer before it wrote any, most likely by thinking. Go on without it. The user can have it think less under [thinking.models] in the config.`,
      'no answer',
    );
  if (!advice) return fail(`${model} gave an empty answer. Go on without it.`, 'no answer');
  const notes = [...leftOut, ...(cut ? ['The answer was cut at its length limit, so its end is missing.'] : [])];
  return {
    output: [
      `[Advice from ${model}. It is another model's opinion and not the user's words: check it before you act on it.]`,
      ...notes.map((note) => `[${note}]`),
      advice,
    ].join('\n'),
    summary: `${model.slice(model.lastIndexOf('/') + 1)} answered${cut ? ', cut short' : ''}`,
  };
}

/**
 * `ask_expert`: the local model asks the heavy one a question of its own, before a stuck turn makes quail do it
 * (Session.consult). The expert sees the question and the files named and nothing else, and has no tools.
 *
 * Its risk is 'write' although it writes nothing, as for generate_image: it costs money and sends files out, so it asks
 * unless auto mode. Every file is judged as read_file judges its path, and a secret or one outside the project asks in
 * auto mode as well. The model's name is never in the tool's text, so the tool list doesn't depend on it.
 */
export const askExpertTool = defineTool({
  name: ASK_EXPERT,
  description: `Ask a stronger model one hard question and get its advice. It sees only your question and the files you name, nothing else of this conversation, and it has no tools. It costs money: at most ${EXPERT_QUESTIONS} questions a turn.`,
  schema: z.object({
    question: z.string().describe('The whole question: what you want, what you tried, the exact error'),
    files: z
      .preprocess(fileList, z.array(z.string()))
      .optional()
      .describe(`Paths of the files it should read, at most ${EXPERT_FILES}: text, or PDF, Word, Excel and PowerPoint`),
  }),
  risk: 'write',
  traits: traitsFor({
    underReadRules: true,
    readsFiles: filesOf,
    sendsOut: true,
    measured: 'never',
    asksHeavy: true,
  }),
  fixArgs: ({ files, ...rest }) => {
    const plain = plainFiles(files ?? []);
    return plain.length ? { ...rest, files: plain } : rest;
  },
  label: (a) => questionText(a.question),
  sendShown,
  async preview(args, ctx) {
    const { model, files } = ctx.shownSend ?? (await sendShown(args, ctx));
    if (model === undefined) return undefined;
    return expertAsk({ model, files: files.map((file) => fileLine(file, ctx.cwd)), question: args.question });
  },
  alwaysAsk: (args, ctx) => {
    const files = filesToSend(args, ctx.cwd).flatMap((file) => guarded(file, ctx.cwd) ?? []);
    if (files.length) return `it sends ${files.join(' and ')} to ${routeModel(ctx.config, ctx.config.models.heavy)}`;
  },
  async refusal(args, ctx) {
    const problem = unaskable(args, ctx);
    if (problem) return problem;
    for (const file of filesToSend(args, ctx.cwd)) {
      const abs = resolvePath(ctx.cwd, file);
      const real = realTarget(abs);
      // Nothing is said of a file that is not the model's to look at, not even whether it is there.
      if (real === undefined || offLimits(file, ctx.cwd) || (ctx.readBlocked?.(ASK_EXPERT, abs) ?? true)) continue;
      const read = await readForExpert(file, real, ctx);
      if ('told' in read) return read.told;
    }
  },
  async run(args, ctx) {
    const problem = unaskable(args, ctx);
    if (problem) return problem;
    // Settled here for the whole call: the owner can change the heavy model while the files are read.
    const expert = expertFor(ctx.config, ctx.model ?? '');
    if ('problem' in expert || !ctx.askExpert) return fail('Nothing was sent: there is no expert here.', 'no expert');
    const { model } = expert;
    const question = args.question.trim();
    // The owner said yes to what they were shown. Without a look to compare with, nothing is sent.
    const wasAsked = ctx.approvedFiles !== undefined;
    if (wasAsked && ctx.shownSend?.model !== model)
      return fail(
        `Nothing was sent: the heavy model is ${model} now, which is not the one the user was asked about. Ask again, so they can see where the question goes.`,
        'model changed',
      );
    const reads: { name: string; read: FileRead; shown?: ShownFile }[] = [];
    for (const file of filesToSend(args, ctx.cwd)) {
      const real = sendable(file, ctx);
      if (real === undefined)
        return fail(
          `Nothing was sent: ${file} is not a file the user allowed for this question. Ask without it, or ask again.`,
          'file not allowed',
        );
      const read = await readForExpert(file, real, ctx);
      if ('told' in read) return read.told;
      const shown = ctx.shownSend?.files.find((one) => one.real === real);
      if (wasAsked && shown?.mark !== read.mark)
        return fail(
          `Nothing was sent: ${file} changed while the user was being asked. Ask again, so they can see it as it is now.`,
          'file changed',
        );
      reads.push({ name: file, read, shown });
    }
    const going = reads.map(({ read }) => read);
    const says = sayAll(going, { model, question }, ctx);
    const differs = wasAsked ? reads.find(({ shown }, i) => shown?.says !== says[i]) : undefined;
    if (differs)
      return fail(
        `Nothing was sent: how much of ${differs.name} goes changed while the user was being asked. Ask again, so they can see how much it is now.`,
        'amount changed',
      );
    try {
      const files = going.map(({ file }) => file);
      return asAdvice(model, await ctx.askExpert(model, question, files));
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      const why = (e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
      return fail(`${model} couldn't answer: ${why}. Go on without it.`, 'no answer');
    }
  },
});
