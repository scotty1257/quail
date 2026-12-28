import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { z } from 'zod';
import { missingKeyAdvice } from '../advice';
import { type Config, routeModel } from '../config';
import { questionText } from '../interaction/question';
import { isHosted, missingKey, remoteModel } from '../llm/providers';
import { inOneLook, realTarget, resolvePath } from '../pathutil';
import { type LineRange, linesInFile } from '../util/filetext';
import { bytes } from '../util/format';
import { specialFileNote, specialKind } from '../util/plainfile';
import { inOneLine } from '../util/text';
import { isInside, splitLineSuffix } from './fs';
import { notFoundHint } from './nearfiles';
import {
  defineTool,
  type ExpertAnswer,
  type ExpertFile,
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

/** The files as they are read: each once, without the line a `path:line` names, since a file is sent from its start. */
function plainFiles(files: string[]): string[] {
  return [...new Set(files.map((file) => splitLineSuffix({ path: file.trim() }).path))];
}

/**
 * Why a file needs the owner's yes in every mode before it leaves for the expert: `.env (an environment file)`,
 * `~/notes.md (a file outside the project)`. Undefined for an ordinary file of the project.
 */
function guarded(file: string, cwd: string): string | undefined {
  const abs = resolvePath(cwd, file);
  const secret = secretReadReason(abs, cwd);
  if (secret) return secret;
  return isInside(cwd, abs) ? undefined : `${displayPath(cwd, abs)} (a file outside the project)`;
}

/** What keeps a call from being asked at all, whatever its files hold. */
function unaskable(args: { question: string }, ctx: ToolContext): ToolResult | undefined {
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
  const { length: count } = filesOf(args);
  if (count > EXPERT_FILES)
    return fail(
      `ask_expert takes at most ${EXPERT_FILES} files and got ${count}, so nothing was sent. Send the ones that matter most.`,
      'too many files',
    );
}

/** A file's text for the expert, undefined when it has none: the one place that reads it, whatever its kind. */
const readText = (path: string, signal: AbortSignal): Promise<LineRange | undefined> =>
  linesInFile(path, { start: 1, count: Number.POSITIVE_INFINITY, room: READ_CHARS, perLine: 1, signal });

/** The file a call names as `file`, read from `real`, or what the model is told when it can't be sent. */
async function readForExpert(file: string, real: string, ctx: ToolContext): Promise<ExpertFile | ToolResult> {
  const info = await stat(real).catch(() => undefined);
  if (!info)
    return fail(
      `File not found: ${file}.${notFoundHint(file, ctx)} Nothing was sent. files is a list of paths, like ["src/a.ts", "src/b.ts"].`,
      'file not found',
    );
  if (info.isDirectory())
    return fail(`${file} is a folder, so nothing was sent. Name the files in it that matter.`, 'is a folder');
  const special = specialKind(info);
  if (special) return fail(`${specialFileNote(file, special)} Nothing was sent.`, 'not a regular file');
  const text = await readText(real, ctx.signal);
  if (!text)
    return fail(
      `${file} is a binary file, so nothing was sent. Leave it out, and put what matters of it in the question.`,
      'binary file',
    );
  return { name: inOneLine(displayPath(ctx.cwd, resolvePath(ctx.cwd, file))), ...text };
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

/** A file's size as the question shows it. */
function sizeText({ size }: Stats): string {
  if (size < 1000) return `${size} bytes`;
  return size < 1e6 ? `${(size / 1000).toFixed(1)} KB` : bytes(size);
}

/** A file as the question to the owner lists it: its name, why it needs their yes, where a link leads, its size. */
async function fileLine(file: string, cwd: string): Promise<string> {
  const abs = resolvePath(cwd, file);
  const real = realTarget(abs);
  const name = displayPath(cwd, abs);
  const place = real === undefined || isInside(cwd, abs) ? name : displayPath(cwd, real);
  const info = await stat(abs).catch(() => undefined);
  const parts = [guarded(file, cwd) ?? name, ...(place === name ? [] : [`really ${place}`])];
  return `- ${inOneLine(parts.join(', '))}, ${info ? sizeText(info) : 'not found'}`;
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
      .describe(`Paths of the text files it should read, at most ${EXPERT_FILES}`),
  }),
  risk: 'write',
  traits: traitsFor({ underReadRules: true, readsFiles: filesOf, sendsOut: true, measured: 'never' }),
  fixArgs: ({ files, ...rest }) => {
    const plain = plainFiles(files ?? []);
    return plain.length ? { ...rest, files: plain } : rest;
  },
  label: (a) => questionText(a.question),
  // The files stand before the question, which can be long: text in it can't pass for the list of files.
  async preview(args, ctx) {
    const expert = expertFor(ctx.config, ctx.model ?? '');
    if ('problem' in expert) return undefined;
    const files = await Promise.all(filesOf(args).map((file) => fileLine(file, ctx.cwd)));
    return [
      `To ${expert.model}, a hosted model`,
      '',
      ...(files.length ? ['With these files:', ...files] : ['With no files.']),
      '',
      'The question:',
      args.question.trim(),
    ].join('\n');
  },
  alwaysAsk: (args, ctx) => {
    const files = filesOf(args).flatMap((file) => guarded(file, ctx.cwd) ?? []);
    if (files.length) return `it sends ${files.join(' and ')} to ${routeModel(ctx.config, ctx.config.models.heavy)}`;
  },
  async refusal(args, ctx) {
    const problem = unaskable(args, ctx);
    if (problem) return problem;
    for (const file of filesOf(args)) {
      const abs = resolvePath(ctx.cwd, file);
      const real = realTarget(abs);
      // Nothing is said of a file the owner has to allow first, not even whether it is there.
      if (real === undefined || guarded(file, ctx.cwd) || (ctx.readBlocked?.(ASK_EXPERT, abs) ?? true)) continue;
      const read = await readForExpert(file, real, ctx);
      if ('output' in read) return read;
    }
  },
  async run(args, ctx) {
    const problem = unaskable(args, ctx);
    if (problem) return problem;
    const files: ExpertFile[] = [];
    for (const file of filesOf(args)) {
      const real = sendable(file, ctx);
      if (real === undefined)
        return fail(
          `Nothing was sent: ${file} is not a file the user allowed for this question. Ask without it, or ask again.`,
          'file not allowed',
        );
      const read = await readForExpert(file, real, ctx);
      if ('output' in read) return read;
      files.push(read);
    }
    const expert = expertFor(ctx.config, ctx.model ?? '');
    if ('problem' in expert || !ctx.askExpert) return fail('Nothing was sent: there is no expert here.', 'no expert');
    try {
      return asAdvice(expert.model, await ctx.askExpert(args.question.trim(), files));
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      const why = (e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
      return fail(`${expert.model} couldn't answer: ${why}. Go on without it.`, 'no answer');
    }
  },
});
