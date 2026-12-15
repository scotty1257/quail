import { existsSync, readdirSync, readFileSync, type Stats, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Message } from 'ollama';
import { shareDocument } from './interaction/share';
import { isHarnessMessage, LEADING_SUMMARY, stripContext } from './interaction/strip';
import { realTarget, resolvePath, within } from './pathutil';
import { decide, type Rules, readBlocked } from './settings';

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic)$/i;
/** Sentence punctuation after a path: `see shot.png.` and `look at shot.png,` name shot.png. */
const TRAILING_PUNCT = /[,.;:!?)]+$/;
/** Why a mention or a typed image path a deny rule covers is left out. */
const DENIED = 'a deny rule in your permissions covers it';

/** What could be an image path in a message: a quoted span, or a word with any "\ " spaces. */
const PATH_CANDIDATES = /'([^']+)'|"([^"]+)"|((?:[^\s\\]|\\ )+)/g;
/** A candidate as the path it names: without `@`, escaped spaces and the sentence punctuation after it. */
const pathToken = (raw: string) => raw.replace(/^@/, '').replace(/\\ /g, ' ').replace(TRAILING_PUNCT, '');
/** No mention or path to leave unread. */
const NONE: ReadonlySet<string> = new Set();

/**
 * Find image paths in a message (typed, pasted, or dragged into the terminal — which
 * escapes spaces as "\ " or wraps the path in quotes) and turn them into attachments.
 *
 * `text` is only ever what the owner typed or pasted: run over attached file contents, a file that merely named an
 * image (`"icon": "/somewhere/passport.png"`) sent it to the model (#230). A read deny rule wins here as it does for
 * @file mentions, with a note in `skipped`. The marker left in the text is the path from `cwd`, so the egress guard
 * (userTaint) can tell an image from outside the project; `names` are the file names, for the transcript's chips.
 */
export function extractImages(
  text: string,
  cwd: string,
  rules: Rules,
  unread: ReadonlySet<string> = NONE,
): { text: string; images: string[]; names: string[]; skipped: string[] } {
  const images: string[] = [];
  const names: string[] = [];
  const skipped = new Set<string>();
  let out = text;
  for (const m of text.matchAll(PATH_CANDIDATES)) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (!raw) continue;
    const token = pathToken(raw);
    if (!IMAGE_RE.test(token) || unread.has(token)) continue;
    const p = resolvePath(cwd, token);
    const punct = raw.match(TRAILING_PUNCT)?.[0] ?? '';
    try {
      if (!existsSync(p) || statSync(p).size > 20_000_000) continue;
      const rel = relative(cwd, p);
      if (decide(rules, 'read_file', { path: p }, cwd) === 'deny') {
        skipped.add(skippedNote(rel, DENIED));
        continue;
      }
      images.push(readFileSync(p).toString('base64'));
      names.push(basename(p));
      out = out.replace(m[0], `[image: ${rel}]${punct}`);
    } catch {
      // Unreadable: leave the path in the text as typed.
    }
  }
  return { text: out, images, names, skipped: [...skipped] };
}

/**
 * `message` with what was attached, and notes about what wasn't, in an <attached_files> block after it. Always a new
 * block: a message that itself ends like one is the owner's text, and nothing is merged into it.
 */
export function withAttached(message: string, blocks: string[]): string {
  return blocks.length ? `${message}\n\n<attached_files>\n${blocks.join('\n')}\n</attached_files>` : message;
}

/**
 * Every path `text` could have quail attach: its @mentions and bare or quoted image paths, keyed as expandMentions
 * and extractImages read them. An edit compares the old message's with the new one's, so that only paths the owner
 * added are read. It over-collects (a word in quotes is tried both ways), which only ever attaches less.
 */
export function namedPaths(text: string): Set<string> {
  const paths = new Set<string>();
  for (const m of text.matchAll(AT_TOKEN)) paths.add(atPath(m[2]));
  for (const m of text.matchAll(PATH_CANDIDATES)) {
    const token = pathToken(m[1] ?? m[2] ?? m[3]);
    if (IMAGE_RE.test(token)) paths.add(token);
  }
  for (const word of text.split(/(?<!\\)\s+/)) {
    const token = pathToken(word.replace(/^["'(<[]+|["'>\]]+$/g, ''));
    if (IMAGE_RE.test(token)) paths.add(token);
  }
  return paths;
}

/** `@path` tokens in a message: the path, with a dragged-in path's escaped spaces and trailing punctuation undone. */
const AT_TOKEN = /(^|\s)@((?:[^\s\\]|\\ )+)/g;
const atPath = (raw: string) => raw.replace(/\\ /g, ' ').replace(TRAILING_PUNCT, '');

/** The image paths a message names with `@` (`@shot.png`), as written. Nothing is read. */
export function imageMentions(text: string): string[] {
  return [...text.matchAll(AT_TOKEN)].map((m) => atPath(m[2])).filter((p) => IMAGE_RE.test(p));
}

/**
 * Attach the images a message names with `@` (quail -p, and a page's message). Only `@` tokens: a bare path
 * (`optimise assets/icons/logo.png`) is something to work on with the tools, not to look at. An attached one becomes
 * `[image: <path as written>]`, so the model can still name it to its tools, and userTaint can tell what was read.
 * Read rules apply as for @file mentions (expandMentions): a deny rule skips the image with a note; a secret or a file
 * outside the project is attached, since the user named it, and taints the conversation for the egress guard.
 */
export function attachImageMentions(text: string, cwd: string, rules: Rules): { text: string; images: string[] } {
  const seen = readImageMentions(text, cwd, rules);
  return { text: withAttached(seen.text, seen.skipped), images: seen.images };
}

/** attachImageMentions with its notes apart, for a caller that puts them in one block with the files'. */
function readImageMentions(
  text: string,
  cwd: string,
  rules: Rules,
  refuses?: Refuses,
  unread: ReadonlySet<string> = NONE,
): { text: string; images: string[]; skipped: string[] } {
  const images: string[] = [];
  const skipped: string[] = [];
  let out = text;
  for (const m of text.matchAll(AT_TOKEN)) {
    const path = atPath(m[2]);
    if (!IMAGE_RE.test(path) || unread.has(path)) continue;
    const p = resolvePath(cwd, path);
    const rel = relative(cwd, p) || path;
    const refused = refuses?.(p) ?? (decide(rules, 'read_file', { path: p }, cwd) === 'deny' ? DENIED : undefined);
    if (refused) {
      skipped.push(skippedNote(rel, refused));
      continue;
    }
    try {
      const info = statSync(p);
      if (!info.isFile()) skipped.push(skippedNote(rel, 'not a regular file'));
      else if (info.size > 20_000_000) skipped.push(skippedNote(rel, 'it is over 20 MB'));
      else {
        images.push(readFileSync(p).toString('base64'));
        out = out.replace(`@${m[2].replace(TRAILING_PUNCT, '')}`, `[image: ${path}]`);
      }
    } catch (e) {
      skipped.push(skippedNote(rel, `couldn't read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`));
    }
  }
  return { text: out, images, skipped };
}

/**
 * Why a mention of the resolved path `abs` may not be attached, on top of the read rules; undefined when it may. The
 * hub uses it to hold a browser to its folders (outsideFolders).
 */
export type Refuses = (abs: string) => string | undefined;

/**
 * Refuses what is not inside one of `roots` (real paths) once symlinks are followed, so a client that isn't at this
 * machine can't have quail read its own keys or another part of the disk by naming them. Fails closed: a path quail
 * can't follow is refused.
 */
export function outsideFolders(roots: string[]): Refuses {
  return (abs) => {
    const real = realTarget(abs);
    if (real === undefined) return "quail can't tell where it leads";
    if (!roots.some((root) => within(root, real))) return 'it is outside the folders quail may use here';
  };
}

/**
 * The @mentions of a message a client sent, attached as the terminal attaches them: files and folders
 * (expandMentions) and images (attachImageMentions). `typed` must be the owner's own words; both read their mentions
 * from it alone, never from a file they attached. Without `images`, image mentions are left as written; `unread` are
 * paths in it that aren't the owner's (namedPaths). `ownWords` is the message without what was attached, to keep for
 * a retry.
 */
export function attachMentions(
  typed: string,
  cwd: string,
  rules: Rules,
  o: { images: boolean; refuses?: Refuses; unread?: ReadonlySet<string> },
): { text: string; images: string[]; ownWords: string } {
  const seen = o.images
    ? readImageMentions(typed, cwd, rules, o.refuses, o.unread)
    : { text: typed, images: [], skipped: [] };
  const { blocks } = expandMentions(typed, cwd, rules, o.refuses, o.unread);
  return { text: withAttached(seen.text, [...blocks, ...seen.skipped]), images: seen.images, ownWords: seen.text };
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
): { text: string; files: string[]; blocks: string[] } {
  const files: string[] = [];
  const blocks: string[] = [];
  let budget = 60_000;
  for (const m of text.matchAll(/(^|\s)@((?:[^\s\\]|\\ )+)/g)) {
    const raw = m[2].replace(/\\ /g, ' ').replace(TRAILING_PUNCT, '');
    if (unread.has(raw)) continue;
    const found = statMention(cwd, raw);
    if (!found) {
      if (looksLikePath(raw)) blocks.push(skippedNote(raw, 'not found in the project'));
      continue;
    }
    if (IMAGE_RE.test(raw)) continue; // images are attached separately by extractImages
    const { p, info } = found;
    const rel = relative(cwd, p) || '.';
    if (files.includes(rel)) continue;
    const refused = refuses?.(p);
    if (refused) {
      blocks.push(skippedNote(rel, refused));
      continue;
    }
    if (!info.isDirectory() && !info.isFile()) {
      blocks.push(skippedNote(rel, 'not a regular file'));
      continue;
    }
    if (decide(rules, info.isDirectory() ? 'list_dir' : 'read_file', { path: p }, cwd) === 'deny') {
      blocks.push(skippedNote(rel, DENIED));
      continue;
    }
    const cap = Math.min(30_000, budget);
    if (info.isFile() && info.size > 2_000_000) {
      blocks.push(skippedNote(rel, 'it is over 2 MB'));
      continue;
    }
    if (info.isFile() && cap <= 0) break;
    let block: { text: string; chars: number } | undefined;
    try {
      block = info.isDirectory() ? { text: directoryBlock(p, rel, rules, cwd), chars: 0 } : fileBlock(p, rel, cap);
    } catch (e) {
      blocks.push(skippedNote(rel, `couldn't read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`));
      continue;
    }
    if (!block) continue;
    budget -= block.chars;
    blocks.push(block.text);
    files.push(rel);
  }
  return { text: withAttached(text, blocks), files, blocks };
}

/** The note left in place of a mention that wasn't attached, so the model knows why it's missing. */
const skippedNote = (rel: string, why: string) => `<skipped path="${rel}">${why}</skipped>`;

/**
 * Only a token with a dot or a slash is noted when it isn't found: `@alice` in prose is a name, not a missed file,
 * and a note for it would mislead the model.
 */
const looksLikePath = (raw: string) => raw.includes('.') || raw.includes('/');

/**
 * The path a mention names and its stats, or undefined when neither the name nor the name without a location suffix
 * is there. The full name is tried first, so a file that really is called `a:2` still wins.
 */
function statMention(cwd: string, raw: string): { p: string; info: Stats } | undefined {
  for (const name of [raw, withoutLocation(raw)].filter((n): n is string => n !== undefined)) {
    const p = resolvePath(cwd, name);
    try {
      return { p, info: statSync(p) };
    } catch {
      // Not there: try the next name.
    }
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

/**
 * A directory's first 200 entries, without node_modules, .git and what a deny rule covers. The directory itself
 * counts as approved (the user named it), so ask rules inside it don't hide anything, as readBlocked does for grep.
 */
function directoryBlock(p: string, rel: string, rules: Rules, cwd: string): string {
  const entries = readdirSync(p, { withFileTypes: true })
    .filter((e) => !['node_modules', '.git'].includes(e.name))
    .filter((e) => !readBlocked(rules, 'list_dir', join(p, e.name), cwd, p))
    .slice(0, 200)
    .map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`);
  return `<directory path="${rel}">\n${entries.join('\n')}\n</directory>`;
}

/** A text file cut to `cap` characters and the characters it used, or undefined for a binary file (a NUL byte). */
function fileBlock(p: string, rel: string, cap: number): { text: string; chars: number } | undefined {
  let body = readFileSync(p, 'utf8');
  if (body.includes('\u0000')) return undefined;
  if (body.length > cap) body = `${body.slice(0, cap)}\n… [truncated; read_file ${rel} with offset for the rest]`;
  return { text: `<file path="${rel}">\n${body}\n</file>`, chars: body.length };
}

/** What the user ran with `!cmd`, as context for the next turn. */
export function shellContext(command: string, output: string, code: number | null): string {
  return `<user_shell command=${JSON.stringify(command)} exit="${code}">\n${output.slice(-12000)}\n</user_shell>`;
}

export { isHarnessMessage, LEADING_SUMMARY, stripContext };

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
