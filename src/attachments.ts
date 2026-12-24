import { readFileSync, type Stats, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Message } from 'ollama';
import type { StoredMessage } from './agent/request';
import { shareDocument } from './interaction/share';
import { LEADING_SUMMARY, stripContext } from './interaction/strip';
import { realTarget, resolvePath, within } from './pathutil';
import { folderEntries } from './repo/tree';
import { decide, type Rules, readBlocked } from './settings';
import { imageMime } from './tools/toolimages';
import { convertPicture, uprightPhoto } from './util/convertpicture';
import { decodeText } from './util/filetext';
import { mentionsIn, PATH_SPACE, pathsIn } from './util/pathwords';

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic)$/i;
/** Sentence punctuation after a path: `see shot.png.` and `look at shot.png,` name shot.png. */
const PUNCTUATION = ',.;:!?)';
/** Why a mention or a typed image path a deny rule covers is left out. */
const DENIED = 'a deny rule in your permissions covers it';
/** The largest image quail attaches from disk. */
const MAX_IMAGE_BYTES = 20_000_000;

/**
 * A path as written, without the sentence punctuation after it. An escaped character is part of the name, and so is a
 * `)` that closes a `(` in it: `@Notes\ (old).` names `Notes (old)`, `(see @notes.md)` names notes.md.
 */
function withoutPunctuation(raw: string): string {
  let unopened = raw.split(')').length - raw.split('(').length;
  let end = raw.length;
  while (end > 0 && PUNCTUATION.includes(raw[end - 1]) && raw[end - 2] !== '\\') {
    if (raw[end - 1] === ')' && unopened-- <= 0) break;
    end--;
  }
  return raw.slice(0, end);
}

/** The path that text written like this names: its backslash escapes undone, without the punctuation after it. */
const writtenPath = (raw: string) => withoutPunctuation(raw).replace(/\\(.)/g, '$1');
/** A candidate as the path it names, with or without an `@`. */
const pathToken = (raw: string) => writtenPath(raw.replace(/^@/, ''));
/** No mention or path to leave unread. */
const NONE: ReadonlySet<string> = new Set();

/** A stretch of a message and what goes in its place. */
interface Replacement {
  start: number;
  end: number;
  text: string;
}

/** `text` with the replacements, which are in order and don't overlap, made in place: a name may be in it twice. */
function withReplacements(text: string, replacements: Replacement[]): string {
  let out = '';
  let from = 0;
  for (const r of replacements) {
    out += text.slice(from, r.start) + r.text;
    from = r.end;
  }
  return out + text.slice(from);
}

/** What a message names and quail leaves out of it, and why: `path` is over 2 MB, `path` isn't there. */
export interface NotAttached {
  path: string;
  why: string;
}

/** Why a file that is there wasn't read. */
const unreadable = (e: unknown) => `couldn't read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`;

/** Whether a file system error says that quail may not look, not that nothing is there. */
const isDenied = (e: unknown) => ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * What is at `p` (absolute): its stats, or why it may not be read; undefined when nothing is there. `refuses` is asked
 * before quail looks: "not found" would tell a sender held to its folders what there is outside them.
 */
function lookAt(p: string, refuses?: Refuses): { info: Stats } | { why: string } | undefined {
  const refused = refuses?.(p);
  if (refused) return { why: refused };
  try {
    return { info: statSync(p) };
  } catch (e) {
    return isDenied(e) ? { why: unreadable(e) } : undefined;
  }
}

/**
 * What `read` finds at `p`, or why it isn't attached. `refuses` is asked again once it is read, since the path may lead
 * elsewhere by then than when `lookAt` asked. Its answer goes before what was read, and before an error.
 */
function readStill<T>(p: string, refuses: Refuses | undefined, read: () => T): T | { why: string } {
  let found: T | { why: string };
  try {
    found = read();
  } catch (e) {
    found = { why: unreadable(e) };
  }
  const refused = refuses?.(p);
  return refused ? { why: refused } : found;
}

/**
 * An image file as the base64 a model gets, or why it isn't attached. Its bytes say what it is, whatever its name
 * says: a type models don't read (a HEIC photo, a BMP) is converted where quail can, and a photo that lies on its side
 * is turned upright.
 */
function readImage(p: string): { data: string } | { why: string } {
  if (statSync(p).size > MAX_IMAGE_BYTES) return { why: 'it is over 20 MB' };
  const bytes = readFileSync(p);
  const readable = imageMime(bytes) ? uprightPhoto(bytes) : convertPicture(bytes);
  if (!readable) return { why: "models read PNG, JPEG, GIF and WebP images, and quail couldn't convert this one" };
  return { data: readable.toString('base64') };
}

/**
 * Find image paths in a message (typed, pasted, or dragged into the terminal, which escapes characters with a
 * backslash or wraps the path in quotes) and turn them into attachments, each once however often it is named.
 *
 * `text` is only ever what the owner typed or pasted: run over attached file contents, a file that merely named an
 * image (`"icon": "/somewhere/passport.png"`) sent it to the model (#230). A read deny rule (or `refuses`) wins here as
 * it does for @file mentions, with a note in `skipped`; so does an image over 20 MB, or one quail has no permission to
 * read. A path that isn't there is left as prose. The marker left in the text is the path from `cwd`, so the egress
 * guard (userTaint) can tell an image from outside the project; `names` are the file names, for the transcript's chips.
 */
export function extractImages(
  text: string,
  cwd: string,
  rules: Rules,
  unread: ReadonlySet<string> = NONE,
  refuses?: Refuses,
): { text: string; images: string[]; names: string[]; skipped: NotAttached[] } {
  const images: string[] = [];
  const names: string[] = [];
  const skipped = new Map<string, NotAttached>();
  const attached = new Set<string>();
  const markers: Replacement[] = [];
  for (const { start, end, raw } of pathsIn(text)) {
    const token = pathToken(raw);
    if (!IMAGE_RE.test(token) || unread.has(token)) continue;
    const p = resolvePath(cwd, token);
    const rel = relative(cwd, p) || token;
    const found = lookAt(p, refuses);
    if (!found) continue;
    if ('why' in found) {
      skipped.set(rel, { path: rel, why: found.why });
      continue;
    }
    if (!found.info.isFile()) continue;
    if (decide(rules, 'read_file', { path: p }, cwd) === 'deny') {
      skipped.set(rel, { path: rel, why: DENIED });
      continue;
    }
    if (!attached.has(p)) {
      const image = readStill(p, refuses, () => readImage(p));
      if ('why' in image) {
        skipped.set(rel, { path: rel, why: image.why });
        continue;
      }
      attached.add(p);
      images.push(image.data);
      names.push(basename(p));
    }
    const punctuation = raw.slice(withoutPunctuation(raw).length);
    markers.push({ start, end, text: `[image: ${rel}]${punctuation}` });
  }
  return { text: withReplacements(text, markers), images, names, skipped: [...skipped.values()] };
}

/**
 * `message` with what was attached, and notes about what wasn't, in an <attached_files> block after it. Always a new
 * block: a message that itself ends like one is the owner's text, and nothing is merged into it.
 */
export function withAttached(message: string, blocks: string[]): string {
  return blocks.length ? `${message}\n\n<attached_files>\n${blocks.join('\n')}\n</attached_files>` : message;
}

/** Whitespace between words, but not the kind a terminal escaped inside a path. */
const UNESCAPED_SPACE = new RegExp(`(?<!\\\\)[${PATH_SPACE}]+`);

/** A word without the quotes and brackets around it. */
function withoutBrackets(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && `"'(<[`.includes(word[start])) start++;
  while (end > start && `"'>]`.includes(word[end - 1])) end--;
  return word.slice(start, end);
}

/**
 * Every path `text` could have quail attach: its @mentions and bare or quoted image paths, keyed as expandMentions
 * and extractImages read them. An edit compares the old message's with the new one's, so that only paths the owner
 * added are read. It over-collects (a word in quotes is tried both ways), which only ever attaches less.
 */
export function namedPaths(text: string): Set<string> {
  const paths = new Set<string>();
  for (const { raw } of mentionsIn(text)) paths.add(writtenPath(raw));
  for (const { raw } of pathsIn(text)) {
    const token = pathToken(raw);
    if (IMAGE_RE.test(token)) paths.add(token);
  }
  for (const word of text.split(UNESCAPED_SPACE)) {
    const token = pathToken(withoutBrackets(word));
    if (IMAGE_RE.test(token)) paths.add(token);
  }
  return paths;
}

/** Where piped input (`curl page | quail ask "summarise"`) starts in a message: always after the owner's words. */
const INPUT_MARK = '\n\n<input>\n';
const INPUT_END = '\n</input>';

/** The start of a closing tag that would end the block early, in any spelling a model reads as one. */
const CLOSING_TAG = /<(?=\s*\/\s*input\b)/gi;

/**
 * `input` in the <input> block a message carries it in, after the owner's words. A closing tag of its own is written
 * `<\/input>`: a page that closed the block could put what follows it in the owner's mouth.
 */
export const inputBlock = (input: string) => `${INPUT_MARK}${input.replace(CLOSING_TAG, '<\\')}${INPUT_END}`;

/**
 * The stored words of a message that is piped text and nothing else. The text is kept as it came: pipedAlone reads it
 * back from here for the model, which never sees this block.
 */
export const untypedBlock = (input: string) => `${INPUT_MARK}${input}${INPUT_END}`;

/**
 * A message split into the owner's typed words and the piped input after them, which is never read for mentions or
 * image paths, on the first send or on a retry or an edit. The split is at the first <input> marker: the owner's words
 * come first, so text in the input can't move it earlier, and a marker the owner typed themselves only means less is
 * read. Scanning the two apart also keeps a quote in the typed words from pairing with one in the input.
 */
export function splitInput(text: string): { owned: string; input: string } {
  const at = text.indexOf(INPUT_MARK);
  return at < 0 ? { owned: text, input: '' } : { owned: text.slice(0, at), input: text.slice(at) };
}

/**
 * What the owner typed of a message, from the words stored with it (StoredMessage.ownWords): the only part that memory,
 * the summaries it recalls and a title may take as said by them. Nothing for text that was piped in, and nothing for a
 * message without stored words, which quail or a repository wrote (a briefing, a command file).
 */
export const typedWords = (ownWords: string | undefined): string =>
  typeof ownWords === 'string' ? splitInput(ownWords).owned : '';

/** Whether a message with these stored words puts piped text in front of the model in an <input> block. */
export const hasInputBlock = (ownWords: string | undefined): boolean =>
  typeof ownWords === 'string' && pipedAlone(ownWords) === undefined && splitInput(ownWords).input !== '';

/**
 * The piped text of a message with nothing typed (`quail -p "" < question.txt`), or undefined when something was. That
 * text is the whole message, so the model gets it without the <input> block. The stored words keep the block, which is
 * how whatever looks back at the message, or sends it again, knows that nobody typed it.
 */
export function pipedAlone(ownWords: string): string | undefined {
  if (!ownWords.startsWith(INPUT_MARK)) return undefined;
  return ownWords.slice(INPUT_MARK.length, ownWords.endsWith(INPUT_END) ? -INPUT_END.length : undefined);
}

/**
 * The images a message names with `@` (`@shot.png`), read: what a sender whose images arrive as data (a page, the
 * desktop app, quail -p) attaches from disk. Only `@` tokens: a bare path (`optimise assets/icons/logo.png`) is
 * something to work on with the tools, not to look at. An attached one becomes `[image: <path as written>]`, so the
 * model can still name it to its tools, and userTaint can tell what was read. Read rules apply as for @file mentions
 * (expandMentions): a deny rule or `refuses` skips the image with a note in `skipped`; a secret or a file outside the
 * project is attached, since the owner named it, and taints the conversation for the egress guard. One that isn't
 * there has its note from expandMentions, as every such mention does.
 */
export function readImageMentions(
  text: string,
  cwd: string,
  rules: Rules,
  refuses?: Refuses,
  unread: ReadonlySet<string> = NONE,
): { text: string; images: string[]; names: string[]; skipped: NotAttached[] } {
  const images: string[] = [];
  const names: string[] = [];
  const skipped = new Map<string, NotAttached>();
  const attached = new Set<string>();
  const markers: Replacement[] = [];
  for (const { start, raw } of mentionsIn(text)) {
    const path = writtenPath(raw);
    if (!IMAGE_RE.test(path) || unread.has(path)) continue;
    const p = resolvePath(cwd, path);
    const rel = relative(cwd, p) || path;
    const found = lookAt(p, refuses);
    if (!found) continue;
    if ('why' in found) {
      skipped.set(rel, { path: rel, why: found.why });
      continue;
    }
    if (decide(rules, 'read_file', { path: p }, cwd) === 'deny') {
      skipped.set(rel, { path: rel, why: DENIED });
      continue;
    }
    if (!attached.has(p)) {
      const image = found.info.isFile() ? readStill(p, refuses, () => readImage(p)) : { why: 'not a regular file' };
      if ('why' in image) {
        skipped.set(rel, { path: rel, why: image.why });
        continue;
      }
      attached.add(p);
      images.push(image.data);
      names.push(basename(p));
    }
    const end = start + 1 + withoutPunctuation(raw).length;
    markers.push({ start, end, text: `[image: ${path}]` });
  }
  return { text: withReplacements(text, markers), images, names, skipped: [...skipped.values()] };
}

/**
 * Why a mention of the resolved path `abs` may not be attached, on top of the read rules; undefined when it may. The
 * hub uses it to hold a browser to its folders (outsideFolders).
 */
export type Refuses = (abs: string) => string | undefined;

/**
 * Refuses what is not inside one of `roots` (real paths) once symlinks are followed, so a client that isn't at this
 * machine can't have quail read its own keys or another part of the disk by naming them. Fails closed: a path quail
 * can't follow is refused, in the same words, since others would say that there is something there.
 *
 * A path that isn't in them or in `cwd` (the conversation's folder, however its path is written) by name is refused
 * without looking at the disk, so it is answered alike whatever is there.
 */
export function outsideFolders(roots: string[], cwd: string): Refuses {
  return (abs) => {
    const real = [...roots, cwd].some((root) => within(root, abs)) ? realTarget(abs) : undefined;
    const inside = real !== undefined && roots.some((root) => within(root, real));
    return inside ? undefined : 'it is outside the folders quail may use here';
  };
}

/** Render a conversation as Markdown for /export (src/interaction/share.ts builds it). */
export function toMarkdown(title: string, model: string, messages: Message[]): string {
  return shareDocument(messages, { format: 'markdown', title, model });
}

/**
 * `@path` mentions: attach the file (or a directory listing) to the message.
 * The text keeps the mention; the contents go in an <attached_files> block at the end.
 * Only regular files and directories are read: a device (`@/dev/zero`) never ends and a named pipe blocks until
 * something writes to it. A mention that can't be read is skipped with a one-line note, so the send still goes through.
 * A path-like mention that doesn't exist gets a note too, so the model knows the file was never read.
 *
 * Read rules apply as they do to read_file, with one difference: the user typed the mention, so an ask rule counts as
 * approved. A deny rule still wins, and a directory listing leaves out what a deny rule covers. Secret paths
 * (secretPathReason) are attached without asking, because the user named them explicitly.
 */
export function expandMentions(
  text: string,
  cwd: string,
  rules: Rules,
  refuses?: Refuses,
  unread: ReadonlySet<string> = NONE,
): { text: string; files: string[]; blocks: string[]; skipped: NotAttached[] } {
  const files: string[] = [];
  const blocks: string[] = [];
  const skipped: NotAttached[] = [];
  const noted = new Set<string>();
  /** Notes the file at `p` once, by the first of the ways it is written. */
  const skip = (p: string, path: string, why: string) => {
    if (noted.has(p)) return;
    noted.add(p);
    skipped.push({ path, why });
    blocks.push(skippedNote({ path, why }));
  };
  let budget = MENTION_BUDGET;
  for (const { raw: written } of mentionsIn(text)) {
    const raw = writtenPath(written);
    if (unread.has(raw)) continue;
    const found = findMention(cwd, raw, refuses);
    if (!found) {
      if (looksLikePath(withoutPunctuation(written))) skip(resolvePath(cwd, raw), raw, 'not found in the project');
      continue;
    }
    if (IMAGE_RE.test(raw)) continue; // images are attached, or refused, separately (src/agent/ready.ts)
    const { p } = found;
    const rel = relative(cwd, p) || '.';
    if (files.includes(rel)) continue;
    if ('why' in found) {
      skip(p, rel, found.why);
      continue;
    }
    const { info } = found;
    if (!info.isDirectory() && !info.isFile()) {
      skip(p, rel, 'not a regular file');
      continue;
    }
    if (decide(rules, info.isDirectory() ? 'list_dir' : 'read_file', { path: p }, cwd) === 'deny') {
      skip(p, rel, DENIED);
      continue;
    }
    const cap = Math.min(30_000, budget);
    if (info.isFile() && info.size > 2_000_000) {
      skip(p, rel, 'it is over 2 MB');
      continue;
    }
    if (info.isFile() && cap <= 0) {
      skip(p, rel, `the ${MENTION_BUDGET.toLocaleString('en-US')}-character limit for attached files was used up`);
      continue;
    }
    const block = readStill(p, refuses, () =>
      info.isDirectory() ? { text: directoryBlock(p, rel, rules, cwd), chars: 0 } : fileBlock(p, rel, cap),
    );
    if ('why' in block) {
      skip(p, rel, block.why);
      continue;
    }
    budget -= block.chars;
    blocks.push(block.text);
    files.push(rel);
  }
  return { text: withAttached(text, blocks), files, blocks, skipped };
}

/** Why a file named in piped text isn't attached: nothing in it is read, whoever typed the name there. */
const IN_PIPED = 'it is inside text that was piped in';

/**
 * The files `piped` names, less those in `known`: the names it came with, and the ones the typed words name. What is
 * left is what the owner typed into it in an edit, expecting it to be attached. An `@word` that names no file and
 * doesn't look like one is passed over, as expandMentions does, and a path without an `@` unless it is a picture that
 * `barePaths` would attach.
 */
export function namedInPiped(piped: string, cwd: string, known: ReadonlySet<string>, barePaths = false): NotAttached[] {
  const mentioned = new Set([...mentionsIn(piped)].map(({ raw }) => writtenPath(raw)));
  return [...namedPaths(piped)].flatMap((name) => {
    if (known.has(name) || !(mentioned.has(name) || barePaths)) return [];
    const found = statMention(cwd, name);
    if (!found && !(mentioned.has(name) && looksLikePath(name))) return [];
    return [{ path: (found && relative(cwd, found.p)) || name, why: IN_PIPED }];
  });
}

/** The characters of file text one message may attach in all; a file past it is skipped with a note. */
const MENTION_BUDGET = 60_000;

/** The note left in place of a mention that wasn't attached, so the model knows why it's missing. */
export const skippedNote = ({ path, why }: NotAttached) => `<skipped path="${path}">${why}</skipped>`;

/** How many files notAttachedLine names: pasted code is full of `@app.route`s, which read as paths that aren't there. */
const NAMED = 5;

/**
 * The same said to the owner, on one line, each file once; undefined when nothing was left out. Without control
 * characters, which a name in pasted text could carry to the terminal.
 */
export function notAttachedLine(skipped: readonly NotAttached[]): string | undefined {
  const reasons = new Map<string, string>();
  for (const { path, why } of skipped) if (!reasons.has(path)) reasons.set(path, why);
  if (!reasons.size) return undefined;
  const files = [...reasons].slice(0, NAMED).map(([path, why]) => `${path} (${why})`);
  const more = reasons.size > NAMED ? ` and ${reasons.size - NAMED} more` : '';
  return `Not attached: ${files.join(', ')}${more}`.replace(/\p{Cc}/gu, '');
}

/**
 * Only a mention written with a dot, a slash or an escaped character (`@Notes\ (old)`) is noted when it isn't found:
 * `@alice` in prose is a name, not a missed file, and a note for it would mislead the model.
 */
const looksLikePath = (written: string) => /[./\\]/.test(written);

/**
 * The path a mention names, with its stats or why it may not be read; undefined when neither the name nor the name
 * without a location suffix is there. The full name is tried first, so a file that really is called `a:2` still wins.
 */
function findMention(
  cwd: string,
  raw: string,
  refuses?: Refuses,
): { p: string; info: Stats } | { p: string; why: string } | undefined {
  for (const name of [raw, withoutLocation(raw)].filter((n): n is string => n !== undefined)) {
    const p = resolvePath(cwd, name);
    const found = lookAt(p, refuses);
    if (found) return { p, ...found };
  }
  return undefined;
}

/**
 * Editors, compilers and grep print a location after a path (`notes.md:2`, `notes.md:2-5`, `notes.md:2:7`), and people
 * paste it. Returns the path before that suffix, or undefined when there is no suffix.
 */
function withoutLocation(raw: string): string | undefined {
  return raw.match(/^(.+?):\d+(?:[-:]\d+)?$/)?.[1];
}

/** The most entries of an attached directory that are listed. */
const MAX_DIRECTORY_ENTRIES = 200;

/**
 * A directory's first MAX_DIRECTORY_ENTRIES entries, without node_modules, .git and what a deny rule covers. The
 * directory itself counts as approved (the user named it), so ask rules inside it don't hide anything, as readBlocked
 * does for grep.
 */
function directoryBlock(p: string, rel: string, rules: Rules, cwd: string): string {
  const shown: string[] = [];
  // The rules are checked one entry at a time, until enough are shown: each check resolves a real path on the disk.
  for (const e of folderEntries(p)) {
    if (shown.length >= MAX_DIRECTORY_ENTRIES) break;
    if (['node_modules', '.git'].includes(e.name)) continue;
    if (readBlocked(rules, 'list_dir', join(p, e.name), cwd, p)) continue;
    shown.push(`${e.name}${e.isDirectory() ? '/' : ''}`);
  }
  return `<directory path="${rel}">\n${shown.join('\n')}\n</directory>`;
}

/** A text file cut to `cap` characters and the characters it used, or why not for a binary file (a NUL byte). */
function fileBlock(p: string, rel: string, cap: number): { text: string; chars: number } | { why: string } {
  let body = decodeText(readFileSync(p));
  if (body.includes('\u0000')) return { why: 'it is a binary file, not text' };
  if (body.length > cap) body = `${body.slice(0, cap)}\n… [truncated; read_file ${rel} with offset for the rest]`;
  return { text: `<file path="${rel}">\n${body}\n</file>`, chars: body.length };
}

/** What the user ran with `!cmd`, as context for the next turn. */
export function shellContext(command: string, output: string, code: number | null): string {
  return `<user_shell command=${JSON.stringify(command)} exit="${code}">\n${output.slice(-12000)}\n</user_shell>`;
}

/**
 * What a `!cmd` run adds to the conversation: its output in the user's role, stored as a shell run (never a numbered
 * message or a turn), and a short acknowledgement that keeps the roles alternating. No model call is made for it.
 */
export function shellRunMessages(command: string, output: string, code: number | null): StoredMessage[] {
  return [
    { role: 'user', kind: 'shell', content: shellContext(command, output, code) },
    { role: 'assistant', content: `(Noted the output of \`${command}\`.)` },
  ];
}

export { LEADING_SUMMARY, stripContext };

/**
 * Why an image can't go to `model`, and what to do. A `local/…` model on llama-server sees images once its folder has
 * the vision projector, which the server loads when it starts: `hasProjector` says one is there already, so the
 * server only needs a restart. For any other model, pick one that can.
 */
export function noVisionNotice(model: string, hasProjector = false): string {
  if (model.startsWith('local/') && hasProjector)
    return `${model} can't see images: its folder has a vision projector, but llama-server started before it was added: restart llama-server (pkill llama-server; quail starts it again)`;
  if (model.startsWith('local/'))
    return `${model} can't see images: put its vision projector (mmproj-….gguf) in the model's folder under [local] models, then restart llama-server (pkill llama-server; quail starts it again)`;
  return `${model} can't see images: switch with /model to one marked “vision” (e.g. qwen3.5:4b)`;
}
