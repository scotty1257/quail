import {
  expandMentions,
  extractImages,
  inputBlock,
  namedInPiped,
  namedPaths,
  notAttachedLine,
  noVisionNotice,
  outsideFolders,
  pipedAlone,
  readImageMentions,
  skippedNote,
  splitInput,
  stripContext,
  untypedBlock,
  withAttached,
} from '../attachments';
import { type Config, routeModel } from '../config';
import { modelVision } from '../llm/client';
import { hasLocalProjector } from '../models/local';
import type { Rules } from '../settings';
import { imageMimeOf } from '../tools/toolimages';
import { withoutQuotes } from '../util/mdtext';

/**
 * The one pipeline every front end (the terminal, the desktop app and quail web, quail -p) puts a user's message
 * through before Session.run: attach what the owner's words name, within the sender's limits, then check the model
 * can take what is going. A message that can't go comes back as a refusal sentence and nothing is sent.
 */

/** Who sent a message, and so what its words may attach. */
export interface Sender {
  /**
   * The folders a sender that isn't at this machine (a browser) may reach: a mention that leads outside them, once
   * symlinks are followed, is refused. Absent for the terminal, the desktop app and quail -p.
   */
  mentionRoots?: string[];
  /**
   * A typed image path attaches without an `@`: the terminal, where a dragged-in file and ctrl+v arrive as a path.
   * Senders whose images come as data leave a bare path as text for the tools.
   */
  barePaths?: boolean;
}

/** A message on its way to the model. */
export interface Draft {
  /** The text, with any pasted blocks already expanded. */
  text: string;
  /** What the terminal's input showed (pasted blocks folded), shown in the transcript in place of `text`. */
  typed?: string;
  /**
   * Text that came with the owner's words but isn't theirs (what was piped into `quail ask`): sent after them in an
   * <input> block, or alone when they typed nothing (pipedAlone). Nothing it names is read, now or on a retry (its
   * paths go in `unread`).
   */
  input?: string;
  /** Images (base64) that came with it: pasted, sent by a page, or kept by a retried or edited message. */
  images?: string[];
  /**
   * Present when `text` is the owner's own words, whose mentions are read; `unread` are paths in it that aren't
   * theirs (namedPaths). Absent for text quail wrote (a briefing, a custom command, a skill): nothing it names is read.
   */
  own?: { unread?: string[] };
}

/** A message ready for Session.run. */
export interface PreparedMessage {
  /** The message with @-mentioned files appended and image paths swapped for `[image: name]`. */
  text: string;
  /** The transcript line, with a chip per attachment; undefined to show `text` as it is. */
  display?: string;
  /** Base64 images: the ones it came with, then the ones it names. */
  images?: string[];
  /**
   * The message without what was attached, to keep for a retry (StoredMessage.ownWords); absent for quail's text. Piped
   * text is in its <input> block here even when `text` is that text alone.
   */
  ownWords?: string;
  /** Paths in `ownWords` that aren't the owner's, to keep for a retry (StoredMessage.unread); absent when none. */
  unread?: string[];
  /** For the owner: the files its words name that were not attached, and why. The model reads it in `text`. */
  notAttached?: string;
}

/** A message ready to send, or the sentence that says why it can't go. */
export type Readied = PreparedMessage | { refused: string };

/** Where a message's mentions are read from, under which rules. */
export interface Reader {
  cwd: string;
  rules: Rules;
  /** False when the model has no read_file (ask mode): a note on a document then doesn't tell it to use it. */
  readsFiles?: boolean;
}

/** What readyMessage reads of a Session. */
export interface ReadySession {
  cwd: string;
  model: string;
  config: Config;
  settings: { rules: Rules };
  tools: { name: string }[];
  /** Session.retrySettings: the project's rules can be back since the last message, and they cover this one too. */
  retrySettings(): void;
  /** Why the message goes to `model` and not to the one its command names (readyOn), said with a refusal of `model`'s. */
  kept?: string;
}

/** Why `model` can't take images, or undefined when it can. Passed in by tests; asks the model's server otherwise. */
export type VisionCheck = (model: string, config: Config) => Promise<string | undefined>;

/** One chip per attachment for the transcript line: 📄 for a mentioned file or folder, 📎 for an image. */
export function attachmentChips(files: string[], images: string[]): string {
  return [...files.map((f) => `📄 ${f}`), ...images.map((n) => `📎 ${n}`)].join('  ');
}

/**
 * A draft with what its owner's words name attached: files and folders (expandMentions) and images (by `@`, or any
 * typed path for a sender with `barePaths`), all read from the owner's words alone, never from a file they attached
 * (#230) or from a quote in them (withoutQuotes). Reads the disk but asks nothing of the model.
 */
export function prepareMessage(draft: Draft, reader: Reader, sender: Sender): PreparedMessage {
  const carried = draft.images ?? [];
  const input = draft.input === undefined ? '' : (draft.text ? inputBlock : untypedBlock)(draft.input);
  if (!draft.own) return { text: draft.text + input, ...(carried.length ? { images: carried } : {}) };
  const { cwd, rules, readsFiles } = reader;
  const { typed } = draft;
  // A retried or edited message keeps its input block after the owner's words: only the words before it are read.
  const { owned: value, input: kept } = splitInput(draft.text);
  const unread = new Set(draft.own.unread);
  // The input's paths are also kept as unread: a second guard for a retry, which splits the stored words again.
  const notOwned = [...unread, ...(draft.input === undefined ? [] : namedPaths(draft.input))];
  const refuses = sender.mentionRoots ? outsideFolders(sender.mentionRoots, cwd) : undefined;
  const mentions = expandMentions(value, cwd, rules, refuses, unread, readsFiles);
  const att = sender.barePaths
    ? extractImages(value, cwd, rules, unread, refuses)
    : readImageMentions(value, cwd, rules, refuses, unread);
  const ownWords = att.text + kept + input;
  // An edit can type a name into the piped text it keeps. It isn't read there, and the owner has to know.
  const inPiped = namedInPiped(kept, cwd, new Set([...unread, ...namedPaths(withoutQuotes(value))]), {
    barePaths: sender.barePaths,
    refuses,
  });
  const notes = [...att.skipped, ...inPiped].map(skippedNote);
  const text = withAttached(pipedAlone(ownWords) ?? ownWords, [...mentions.blocks, ...notes]);
  const notAttached = notAttachedLine([...mentions.skipped, ...att.skipped, ...inPiped]);
  const shown = mentions.files.length || att.images.length ? stripContext(text) : typed;
  const chips = attachmentChips(mentions.files, att.names);
  const display = shown !== undefined ? (chips ? `${typed ?? shown}  ${chips}` : shown) : undefined;
  const images = [...carried, ...att.images];
  return {
    text,
    ...(display !== undefined ? { display } : {}),
    ...(images.length ? { images } : {}),
    ownWords,
    ...(notOwned.length ? { unread: [...new Set(notOwned)] } : {}),
    ...(notAttached ? { notAttached } : {}),
  };
}

/**
 * A draft as the session's model can take it: prepareMessage, then refused when an image it carries is unreadable
 * or the model (as its alias routes) can't see images. Every front end sends through here, so a typed message, a
 * page's message, a queued one, a retry, an edit and a `quail -p` prompt are checked alike.
 */
export async function readyMessage(
  s: ReadySession,
  draft: Draft,
  sender: Sender,
  vision: VisionCheck = visionRefusal,
): Promise<Readied> {
  if (draft.images?.some((image) => !isBase64(image))) return { refused: UNREADABLE_IMAGE };
  if (draft.images?.some((image) => !imageMimeOf(image))) return { refused: OTHER_IMAGE_TYPE };
  s.retrySettings();
  const readsFiles = s.tools.some((tool) => tool.name === 'read_file');
  const prepared = prepareMessage(draft, { cwd: s.cwd, rules: s.settings.rules, readsFiles }, sender);
  if (!prepared.images) return prepared;
  const blind = await vision(routeModel(s.config, s.model), s.config);
  return blind ? { refused: [s.kept, blind].filter(Boolean).join(' ') } : prepared;
}

/** Said when an image that came with a message isn't base64: a client sent something quail can't read. */
const UNREADABLE_IMAGE = "An attached image couldn't be read, so nothing was sent: remove it and attach it again.";

/** Said when an image that came with a message is of a type model servers don't read, such as an SVG or a HEIC photo. */
const OTHER_IMAGE_TYPE =
  'An attached image is not a PNG, JPEG, GIF or WebP, the types models read, so nothing was sent: remove it, save it as a PNG or JPEG and attach that.';

/** Whether `s` is non-empty standard base64, the only form an image goes to a model in. */
const isBase64 = (s: string) => s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);

/**
 * Asks the model's server whether it takes images, and says what to change when it doesn't. When the server can't say,
 * the message goes with its picture, and what the server then answers reaches the user (see pictureFault).
 */
export async function visionRefusal(model: string, config: Config): Promise<string | undefined> {
  if ((await modelVision(config.host, model)) !== false) return undefined;
  return noVisionNotice(model, hasLocalProjector(config, model));
}
