import { isPlainLine } from '../../src/interaction/plainline';
import { nameInOneLine } from '../../src/util/text';
import { isPicture } from './attachment';
import { mentionText } from './composer';
import { isPackage, MAX_MENTIONED_FILES } from './desktop';
import { isFolder } from './filedrop';

/*
 * What files dropped in the app become: a picture is attached, and any other file is mentioned, `@docs/notes.md`, by
 * the path the app has for it (DesktopBridge.droppedPaths). A mention is only text until the message goes, and the
 * engine reads the file then, under the rules of one that was typed.
 */

/**
 * What a drop holds, each kind in the order it came. Folders, and packages, which Finder shows as files, are left as
 * their names: they are only said to be left out.
 */
export interface Dropped {
  pictures: File[];
  files: File[];
  folders: string[];
  packages: string[];
}

/** Sorts what was dropped. The text that can come with files is not looked at. */
export function sortDropped(items: Iterable<DataTransferItem>): Dropped {
  const dropped: Dropped = { pictures: [], files: [], folders: [], packages: [] };
  for (const item of items) {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    if (!file) continue;
    if (isFolder(item)) (isPackage(file.name) ? dropped.packages : dropped.folders).push(file.name);
    else (isPicture(file) ? dropped.pictures : dropped.files).push(file);
  }
  return dropped;
}

/** The longest path a mention is made of: macOS allows none this long. */
const MAX_PATH_CHARS = 4096;

/**
 * Whether the engine reads the mention of `path` as that path. To it a backslash belongs to the character after it, and
 * a mark at the end to the sentence, as does a `)` that closes no `(` (withoutPunctuation in src/attachments.ts, which
 * a page can't load; test/web-filemention.test.ts holds the two together).
 */
function readsBack(path: string): boolean {
  const closesNothing = path.endsWith(')') && path.split(')').length > path.split('(').length;
  return !closesNothing && !/\\|[,.;:!?]$/.test(path);
}

/** What becomes of the files of a drop that are no pictures. */
export interface Mentions {
  /** The paths to mention, in order. */
  paths: string[];
  /** Files that are not on the disk, such as one a script made: only attaching one can say why it won't do. */
  pathless: File[];
  /** Why anything was left out. */
  refusal?: string;
}

/**
 * The mentions of dropped files, given the path of each of the first MAX_MENTIONED_FILES. A path that would show
 * otherwise than it is, or that the engine would read as another file's, is refused and never put in the message.
 */
export function mentionsOf(
  { files, folders, packages }: Omit<Dropped, 'pictures'>,
  given: readonly (string | undefined)[],
): Mentions {
  const paths: string[] = [];
  const pathless: File[] = [];
  const unseen: string[] = [];
  const misread: string[] = [];
  files.slice(0, MAX_MENTIONED_FILES).forEach((file, i) => {
    const path = given[i];
    if (!path) pathless.push(file);
    else if (!isPlainLine(path, MAX_PATH_CHARS)) unseen.push(file.name);
    else if (!readsBack(path)) misread.push(file.name);
    else paths.push(path);
  });
  const lines = [
    ...(unseen.length ? [NOT_MENTIONED.unseen(unseen)] : []),
    ...(misread.length ? [NOT_MENTIONED.misread(misread)] : []),
    ...(folders.length ? [NOT_MENTIONED.folder(folders)] : []),
    ...(packages.length ? [NOT_MENTIONED.package(packages)] : []),
    ...(files.length > MAX_MENTIONED_FILES ? [tooMany(files.length)] : []),
  ];
  return { paths, pathless, ...(lines.length ? { refusal: lines.join(' ') } : {}) };
}

/** What is said of names that were left out, by why. */
const NOT_MENTIONED: Record<'unseen' | 'misread' | 'folder' | 'package', (names: string[]) => string> = {
  unseen: (names) =>
    names.length === 1
      ? `“${nameInOneLine(names[0])}” was not mentioned, because its name or a folder’s has a character that can’t be seen or that breaks the line. Rename that, then drop it again.`
      : `${names.length} files were not mentioned, because their names or their folders’ have characters that can’t be seen or that break the line. Rename those, then drop them again.`,
  misread: (names) =>
    names.length === 1
      ? `“${nameInOneLine(names[0])}” was not mentioned, because after an @ its path would be read as another. Rename what has a backslash in it, or a mark such as ? at its end, then drop it again.`
      : `${names.length} files were not mentioned, because after an @ their paths would be read as others. Rename what has a backslash in it, or a mark such as ? at its end, then drop them again.`,
  folder: (names) =>
    names.length === 1
      ? `“${nameInOneLine(names[0])}” was not mentioned, because it is a folder. Drop it by itself to start a conversation there.`
      : `${names.length} folders were not mentioned. Drop one by itself to start a conversation there.`,
  package: (names) =>
    names.length === 1
      ? `“${nameInOneLine(names[0])}” was not mentioned, because Finder shows it as a file but it is a folder. Drop the folder it is in by itself to start a conversation there.`
      : `${names.length} packages were not mentioned, because Finder shows them as files but they are folders. Drop the folder they are in by itself to start a conversation there.`,
};

const tooMany = (all: number): string =>
  `Only the first ${MAX_MENTIONED_FILES} of ${all.toLocaleString('en')} files were mentioned. To point Quail at all of them, write @ and the path of the folder they are in.`;

/** A line of a Markdown quote. Its words are someone else's, so the engine reads no mention in it. */
const QUOTE_LINE = /^ {0,3}>/;

/** Where the quote that `at` stands in ends; undefined when `at` is on no line of one. */
function quoteEnd(text: string, at: number): number | undefined {
  const lineEnd = (from: number) => {
    const end = text.indexOf('\n', from);
    return end < 0 ? text.length : end;
  };
  const isQuote = (start: number) => QUOTE_LINE.test(text.slice(start, lineEnd(start)));
  if (!isQuote(text.slice(0, at).lastIndexOf('\n') + 1)) return undefined;
  let end = lineEnd(at);
  while (end < text.length && isQuote(end + 1)) end = lineEnd(end + 1);
  return end;
}

/**
 * The message with `paths` mentioned at `at`, each as a completed @ writes it, and the caret after the last. They stand
 * apart from the words on both sides: an @ inside a word is no mention. A space that is there already serves as the
 * last one's. In a quote they go on a line of their own below it.
 */
export function withMentions(text: string, at: number, paths: readonly string[]): { value: string; caret: number } {
  const below = quoteEnd(text, at);
  const before = below === undefined ? text.slice(0, at) : `${text.slice(0, below)}\n`;
  const after = text.slice(below ?? at);
  const words = `${/[^ \t\n\r\f\v]$/.test(before) ? ' ' : ''}${paths.map(mentionText).join('')}`;
  const written = after.startsWith(' ') ? words.replace(/ $/, '') : words;
  return { value: before + written + after, caret: before.length + words.length };
}

/** Whether the text that came with dropped files only names them, one on each line, as another app may add. */
export function namesOnly(words: string, files: readonly File[]): boolean {
  const names = new Set(files.map((f) => f.name));
  const lastPart = (line: string) => line.slice(line.lastIndexOf('/') + 1);
  return words
    .split('\n')
    .filter((line) => line.trim())
    .every((line) => names.has(lastPart(line)) || (line.startsWith('file:') && names.has(decoded(lastPart(line)))));
}

/** A part of an address as it is written on the disk; as it is when it can't be read. */
function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
