import { expandMentions, extractImages, stripContext } from '../attachments';
import type { Rules } from '../settings';

/** A typed message ready to send: what the model gets, what the transcript shows, and any pasted images. */
export interface PreparedMessage {
  /** The message with @-mentioned files appended and image paths swapped for `[image: name]`. */
  text: string;
  /** The transcript line, with a chip per attachment; undefined to show `text` as it is. */
  display?: string;
  /** Base64 images, when the message names any. */
  images?: string[];
}

/** One chip per attachment for the transcript line: 📄 for a mentioned file or folder, 📎 for an image. */
export function attachmentChips(files: string[], images: string[]): string {
  return [...files.map((f) => `📄 ${f}`), ...images.map((n) => `📎 ${n}`)].join('  ');
}

/**
 * Expand a message's @mentions and image paths. `typed` is the input as the user typed it (before pasted blocks
 * were expanded), which the transcript shows in place of the expanded text when there is one.
 */
export function prepareMessage(value: string, typed: string | undefined, cwd: string, rules: Rules): PreparedMessage {
  const mentions = expandMentions(value, cwd, rules);
  const att = extractImages(mentions.text, cwd);
  const shown = mentions.files.length || att.images.length ? stripContext(att.text) : typed;
  const chips = attachmentChips(mentions.files, att.names);
  const display = shown !== undefined ? (chips ? `${typed ?? shown}  ${chips}` : shown) : undefined;
  return { text: att.text, display, images: att.images.length ? att.images : undefined };
}

/** The path list for input with no `@` in it: one array, so it never resets the completer's ranking memo. */
const NO_PATHS: string[] = [];

/** The paths the completer offers: the folder's files once the input has an `@`, otherwise none (and no listing). */
export function mentionCandidates(value: string, cwd: string, paths: (cwd: string) => string[]): string[] {
  return value.includes('@') ? paths(cwd) : NO_PATHS;
}
