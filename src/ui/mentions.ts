import type { Session } from '../agent/session';
import { expandMentions, extractImages, noVisionNotice, stripContext, withAttached } from '../attachments';
import { modelCapabilities } from '../llm/client';
import { hasLocalProjector } from '../localmodels';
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
  // Images come from what was typed alone: the file contents expandMentions appended go to the model as they are.
  const att = extractImages(value, cwd, rules);
  const text = withAttached(att.text, [...mentions.blocks, ...att.skipped]);
  const shown = mentions.files.length || att.images.length ? stripContext(text) : typed;
  const chips = attachmentChips(mentions.files, att.names);
  const display = shown !== undefined ? (chips ? `${typed ?? shown}  ${chips}` : shown) : undefined;
  return { text, display, images: att.images.length ? att.images : undefined };
}

/**
 * A message as the session's model can take it: prepareMessage, plus the images the message already carried
 * (`kept`: a retried or edited message keeps what was pasted with it), refused with a sentence when it has an image
 * and the model can't see. Every send goes through here, so a typed message, a retry and an edit are checked alike.
 * With `ownWords` false the message is text quail wrote (a custom command's, say) being sent again: nothing it names
 * is attached.
 */
export async function readyMessage(
  s: Session,
  value: string,
  typed?: string,
  kept: string[] = [],
  ownWords = true,
): Promise<PreparedMessage | { refused: string }> {
  const prepared: PreparedMessage = ownWords ? prepareMessage(value, typed, s.cwd, s.settings.rules) : { text: value };
  const { text, display, images: mentioned } = prepared;
  const images = [...kept, ...(mentioned ?? [])];
  if (!images.length) return { text, display };
  const caps = await modelCapabilities(s.config.host, s.model);
  if (!caps.includes('vision')) return { refused: noVisionNotice(s.model, hasLocalProjector(s.config, s.model)) };
  return { text, display, images };
}

/** The path list for input with no `@` in it: one array, so it never resets the completer's ranking memo. */
const NO_PATHS: string[] = [];

/** The paths the completer offers: the folder's files once the input has an `@`, otherwise none (and no listing). */
export function mentionCandidates(value: string, cwd: string, paths: (cwd: string) => string[]): string[] {
  return value.includes('@') ? paths(cwd) : NO_PATHS;
}
