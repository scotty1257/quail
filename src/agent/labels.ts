import { lookupProblem, yours } from '../autonomy/decide';
import {
  type DataKind,
  FILE_TEXT,
  fromSite,
  type Holds,
  join,
  type Label,
  labelInChat,
  OWNER_SAID,
  QUAIL_SAID,
  savable,
  UNLABELLED,
} from '../autonomy/label';
import { splitInput } from '../interaction/pipedtext';
import { gatedKinds } from '../llm/share';

/**
 * What a conversation has read so far, beside EgressGuard and in its shape: whose words are in it, and which of the
 * owner's private data. It only gets stricter; /clear starts again. Security-sensitive: what nobody can account for is
 * UNLABELLED, never clean.
 */
export class LabelGuard {
  private read: Label = QUAIL_SAID;

  /** QUAIL_SAID in a new conversation. */
  get label(): Label {
    return this.read;
  }

  note(label: Label): void {
    this.read = join(this.read, savable(label));
  }

  /** The label as it is saved with the conversation (sessions.label). */
  get toSave(): string {
    return JSON.stringify(this.read);
  }

  /**
   * Take up a conversation where it was left. `saved` is null for one from before labels were kept: with messages in it,
   * nobody knows what it read. After text that can't be read it is held to every kind (labelInChat).
   */
  resume(saved: string | null | undefined, hasMessages: boolean): void {
    if (saved == null && !hasMessages) return;
    this.note(labelInChat(saved));
  }

  /** A fresh conversation (/clear). */
  reset(): void {
    this.read = QUAIL_SAID;
  }
}

/** A call that would send something out, as privateTaint judges it. */
export interface Outgoing {
  /**
   * Its words go to a service quail's own code names (web_search, weather, places, route, a quote), or it opens an address
   * the owner typed or a search gave. False for any other address, a command and an MCP tool.
   */
  known: boolean;
  /** Its arguments, as text. */
  words: string;
}

/** What a command sends, and where, nobody can say. */
export const ANYWHERE: Outgoing = { known: false, words: '' };

/**
 * What of the owner's data in a chat makes this call ask first, as a phrase after "this conversation": "read your mail".
 * Undefined when it goes as it does today. A background session refuses what a chat asks about (lookupProblem), so
 * there is one rule for both: with only a shared calendar, a short look-up is free; anything else is not.
 */
export function privateTaint(read: Label, out: Outgoing, shared: readonly DataKind[]): string | undefined {
  const kinds = gatedKinds(read);
  const first = kinds.find((k) => k !== 'calendar') ?? kinds[0];
  if (!first) return undefined;
  const holds: Holds = Object.fromEntries(kinds.map((k) => [k, read.holds[k]]));
  if (out.known && !lookupProblem({ ...read, holds }, out.words, shared)) return undefined;
  return `read ${yours(first)}`;
}

/** What came with a message, as the turn that starts with it was told. */
interface MessageWords {
  ownWords?: string;
  typedLine?: string;
  images?: readonly string[];
}

/**
 * The label of the message that starts a turn, whose whole text is `text`. Only what the owner typed is theirs: a
 * command file, a briefing and piped text can hold anybody's words.
 */
export function labelOfMessage(text: string, { ownWords, typedLine, images }: MessageWords): Label {
  if (ownWords === undefined || typedLine !== undefined) return UNLABELLED;
  if (splitInput(ownWords).input) return UNLABELLED;
  return text === ownWords && !images?.length ? OWNER_SAID : join(OWNER_SAID, FILE_TEXT);
}

/**
 * The label of what an automatic web search puts in front of a message: the search's words and those of its pages.
 * `hits` are all that the model is given, as webHits leaves them, and not the sources an answer can link to, which can
 * be fewer (buildSources). Asked again for the pages it read, by the addresses they came from.
 */
export function labelOfSearch(hits: readonly { url: string }[]): Label {
  return join(fromSite('search'), ...hits.map((h) => fromSite(new URL(h.url).hostname)));
}
