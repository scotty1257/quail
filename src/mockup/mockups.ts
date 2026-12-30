import type { PictureSize } from './picture';
import {
  emptyStore,
  findSet,
  type Letter,
  type MockupStore,
  type MockupSummary,
  mockupStoreSchema,
  openVersion,
  type Pointed,
  pickVersion,
  pointAt,
  removeMockup,
  showVersion,
  summaryOf,
  type WidthName,
} from './store';

/**
 * What a pane drew of a version: the outline always (as the mockup page reports it), and the PNG with its sizes, or
 * the pane's own reason there is no picture (a browser that won't let a page read its own picture, say).
 */
export interface PictureAnswer {
  outline: string;
  /** Base64 PNG, checked by the engine to be a picture of the version's width, at most MODEL_PICTURE_SIDE a side. */
  png?: string;
  size?: PictureSize;
  error?: string;
}

/** The way to the panes that show mockups. Set by a host that has clients; absent means no pane. */
export interface MockupLink {
  changed(summary: MockupSummary): void;
  /** Whether a pane could be asked now: a client follows the conversation. */
  canDraw(): boolean;
  /** Rejects with a MockupError the model reads: no pane answered, its picture was unreadable, or the turn stopped. */
  picture(set: string, letter: Letter, signal: AbortSignal): Promise<PictureAnswer>;
}

/** What a restore says when the saved store can't be trusted. */
const DAMAGED =
  "The saved mockups for this conversation couldn't be read, so they were dropped. Ask for them again to see them.";

/**
 * One conversation's mockups, the link to whoever shows them, and the owner's news for the next message's
 * <context>. Created once per conversation and handed to every Session it passes through (/code and /chat build a new
 * Session) and to its subagents, as Viewer3d is; never kept in a tool's closure. Shared with the browser client, so it
 * imports no Node built-ins.
 */
export class Mockups {
  link?: MockupLink;
  private current: MockupStore = emptyStore();
  /** Something was shown, changed or restored: the store is worth saving, even once emptied. */
  private used = false;
  /** A restore dropped a damaged save: the next save clears it. */
  private dropped = false;
  private news: string[] = [];
  /** Where in `news` the pending point's line is, so a later point replaces it rather than adding another. */
  private pointedAt?: number;
  private notices: string[] = [];

  get store(): MockupStore {
    return this.current;
  }

  /**
   * What a session should save: the store; null once a restore dropped a damaged save (so the column is cleared);
   * undefined while the conversation has never had mockups.
   */
  get saved(): MockupStore | null | undefined {
    if (this.used) return this.current;
    return this.dropped ? null : undefined;
  }

  /**
   * Puts back a store as the session database saved it (JSON text). It is checked against mockupStoreSchema and never
   * trusted: one that doesn't parse or doesn't match is dropped, with a notice saying so.
   */
  restoreSaved(json: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      parsed = undefined;
    }
    const checked = mockupStoreSchema.safeParse(parsed);
    if (checked.success) {
      this.current = checked.data;
      this.used = true;
      return;
    }
    this.current = emptyStore();
    this.dropped = true;
    this.notices.push(DAMAGED);
  }

  /** Adds or replaces a version (see showVersion); a MockupError leaves everything as it was. */
  show(a: Parameters<typeof showVersion>[1]): ReturnType<typeof showVersion> {
    const result = showVersion(this.current, a);
    this.set(result.store);
    return result;
  }

  /** Removes a version, or a whole set; returns the words for what went. */
  remove(name: string, letter?: Letter): string {
    const { store, removed } = removeMockup(this.current, name, letter);
    this.set(store);
    return removed;
  }

  /** Removes every set; returns how many there were. */
  clear(): number {
    const count = this.current.sets.length;
    this.set(emptyStore());
    return count;
  }

  /** Removes every set and all that was still to be told of them, as if there had never been any. */
  forget(): void {
    this.takeOwnerNews();
    this.takeNotices();
    if (this.current.sets.length) this.clear();
  }

  /** A version's page and width, for a pane that draws it. */
  html(set: string, letter: Letter): { html: string; width: WidthName } | undefined {
    const version = findSet(this.current, set)?.versions.find((v) => v.letter === letter);
    return version && { html: version.html, width: version.width };
  }

  /** The owner opened a version in the pane. Not news for the model: <context> names what is open anyway. */
  ownerOpened(set: string, letter: Letter): void {
    this.set(openVersion(this.current, set, letter));
  }

  /** The owner pressed Use this on a version. */
  ownerPicked(set: string, letter: Letter): void {
    const store = pickVersion(this.current, set, letter);
    this.set(store);
    this.news.push(`The user picked ${findSet(store, set)?.name} ${letter}`);
  }

  /**
   * The owner pointed at an element. What it says comes from the mockup page, which the model wrote, so the line says
   * so; its text and path are quoted as JSON, and its tag is a bare tag name (pointAt), so none can pass for words of
   * quail's own.
   */
  ownerPointed(p: Pointed): void {
    const store = pointAt(this.current, p);
    this.set(store);
    const at = store.pointed;
    if (!at) return;
    const what = [at.tag, at.text ? JSON.stringify(at.text) : '', at.path ? `at ${JSON.stringify(at.path)}` : ''];
    const said = what.filter(Boolean).join(' ') || 'an element';
    const line = `In ${at.set} ${at.letter} the user pointed at: ${said}, as the mockup page reports it`;
    // Only the latest point matters to the model, and one line per turn bounds what a page posting points can add.
    if (this.pointedAt === undefined) this.pointedAt = this.news.push(line) - 1;
    else this.news[this.pointedAt] = line;
  }

  /**
   * The owner kept a version as a file; `shownPath` is how the path is shown (relative to the session folder). The
   * owner typed it, but it is quoted as JSON as a pointed path is, so a name with a newline stays one line.
   */
  ownerKept(set: string, letter: Letter, shownPath: string): void {
    const name = findSet(this.current, set)?.name ?? set.trim();
    this.news.push(`The user kept ${name} ${letter} as ${JSON.stringify(shownPath)}`);
  }

  /** The owner's picks, points and keeps since the last call, as <context> lines, once. */
  takeOwnerNews(): string[] {
    const out = this.news;
    this.news = [];
    this.pointedAt = undefined;
    return out;
  }

  /** Notices from a restore, once. */
  takeNotices(): string[] {
    const out = this.notices;
    this.notices = [];
    return out;
  }

  private set(next: MockupStore): void {
    this.current = next;
    this.used = true;
    this.link?.changed(summaryOf(next));
  }
}
