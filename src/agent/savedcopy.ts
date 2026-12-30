import { randomUUID } from 'node:crypto';
import { firstCharacters } from '../interaction/text';
import {
  type AboutColumns,
  aboutColumns,
  emptyConversation,
  endSending,
  inTransaction,
  keepWebChoice,
  type LoadedSession,
  loadSessionById,
  renameSession,
  type SavedAbout,
  type SavedAt,
  type SavedWords,
  type Standing,
  saveAbout,
  saveConversation,
  saveNewConversation,
  standing,
  type Waited,
} from '../store/db';
import { setCapturedUpto, shareCaptured } from '../store/memory';

/** A conversation as its Session has it now, for a save. */
export interface Snapshot {
  /** Conversation.view.generation: the same number means nothing was said or cut since. */
  generation: number;
  words: SavedWords;
  about: SavedAbout;
  cwd: string;
}

/** The saved row when this process last read or wrote it. */
interface Seen extends SavedAt {
  generation: number;
  /** How many messages it held. */
  messages: number;
  about: AboutColumns;
}

/** What SavedCopy needs of the saved row a conversation was read from. */
export type ReadRow = SavedAt & Pick<LoadedSession, 'view3d' | 'mockups'>;

const DELETED =
  'This conversation was deleted in another window, so what is said here is not saved. /clear starts a new one.';

const splitNotice = (title: string) =>
  `This conversation also went on in another window. Neither side is lost: this one is now saved as its own conversation, “${title}”.`;

const emptiedNotice = (title: string) =>
  `Every message of this conversation was deleted in another window. Those on screen here are saved again, as “${title}”.`;

/** How much of a long title is kept in front of COPY, inside the 120 characters a title has (sessionTitle). */
const COPIED_TITLE_CHARS = 100;
const COPY = ' (second copy)';

/**
 * Where a conversation is saved, and what of it is. The same conversation can be open in another process (a terminal,
 * a page, `quail -p`), each with its own copy in memory, so a save first checks that the row is still as this process
 * last saw it (saveConversation), and:
 *
 * - writes nothing when nothing changed here, so closing an old conversation leaves it, and its date, alone;
 * - never brings back a row that was deleted;
 * - never writes over words that came from elsewhere. The two are not joined up: either side may have cut or compacted
 *   the conversation, and a tool call must stay next to its result. The side that saves second goes on in a row of its
 *   own, a second copy, from then on, so both are whole and nothing splits twice;
 * - follows the row by its `uid` when /clear on a page moves it, and never writes to the conversation that gets its id.
 *
 * One per conversation, shared by every Session it passes through (/code, /chat), as its mockups are.
 */
export class SavedCopy {
  private seen?: Seen;
  /** The row was deleted elsewhere: nothing more is written until /clear starts another conversation. */
  private gone = false;
  private notice?: string;
  /** What the conversation holds since `holds`, for the next save to write. */
  private sent: Waited[] = [];
  /** Why the last save failed, until one succeeds. */
  private failure?: string;
  private failureTold = false;

  /** `row`: the id the conversation is saved under, or will be. */
  constructor(private row: string) {}

  /**
   * The id the conversation is saved under now: its Session's own, its second copy's, or where /clear on a page moved
   * it. None once its row is gone.
   */
  get id(): string | undefined {
    return typeof this.follow() === 'string' ? undefined : this.row;
  }

  /** Which conversation it is, wherever its row goes (SavedAt.uid); undefined while it is not saved. */
  get uid(): string | undefined {
    return this.seen?.uid;
  }

  /** How many messages the row held when this side last read or wrote it; 0 while nothing is saved. */
  get count(): number {
    return this.seen?.messages ?? 0;
  }

  /** Looks where the row is now, and how it stands. Undefined when nothing is saved yet, or it can't be read now. */
  private follow(): Standing | undefined {
    if (this.gone) return 'deleted';
    try {
      const at = this.seen && standing(this.seen);
      if (typeof at === 'object') this.row = at.id;
      return at;
    } catch {
      // The database is busy: where it was last seen is the best answer there is.
    }
  }

  /**
   * The conversation was read from `saved`, and `now` is how the Session has it, before anything is said. `before` is
   * how it had it until then, when it took the row in: what was changed here and not saved yet still is to be saved.
   */
  read(saved: ReadRow, now: Snapshot, before?: Snapshot): void {
    const about = aboutColumns(now.about);
    const unsaved = before && this.seen && changedColumns(this.seen.about, aboutColumns(before.about));
    // The scene's part is read back in the background, so the session has none yet: what is saved is what it will have.
    // Mockups it could not read ('') are still in the row, for the next save to clear.
    const read = { ...about, view3d: saved.view3d, mockups: about.mockups || saved.mockups };
    this.wrote(saved, now, unsaved ? without(read, unsaved) : read);
  }

  /**
   * A message that waited in a saved conversation is in this one now. The save that writes it also ends that it is
   * being sent (store.noteSending); until one succeeds, it would wait again were quail killed.
   */
  holds(message: Waited): void {
    this.sent.push(message);
  }

  /**
   * Saves `now` where it can. Returns the title the conversation has from here on when it went on as a second copy.
   * Never throws: persistence must not break a conversation, and takeNotice says what went wrong.
   */
  save(now: Snapshot): string | undefined {
    try {
      const title = this.write(now);
      this.failure = undefined;
      this.failureTold = false;
      return title;
    } catch (e) {
      this.failure = e instanceof Error ? e.message : String(e);
    }
  }

  private write(snapshot: Snapshot): string | undefined {
    if (this.gone) return this.endSent();
    const now = { ...snapshot, words: { ...snapshot.words, sent: this.sent } };
    const all = aboutColumns(now.about);
    const changed = this.seen ? changedColumns(this.seen.about, all) : all;
    if (this.seen && this.unsaid(now)) return this.writeAbout(this.seen, now, changed);
    // The model, the mode, what was read (the taint, the label, the note on money) and whose conversation it is go with
    // the new words; the rest stays unless it was changed here, so a name given elsewhere is not put back. So a
    // background conversation that the owner opens stays one, and is a chat of theirs from their first words in it.
    const { model, mode, egress, holds_money, label, purpose } = all;
    const about = { ...changed, model, mode, egress, holds_money, label, purpose };
    if (!this.seen) return this.start(this.row, now, about);
    const saved = saveConversation(this.seen, about, now.words);
    if (saved === 'changed') return this.split(this.seen, now, all);
    // The words cut elsewhere are still on screen here, and go on as the conversation they were. Its old id may be
    // another conversation's by now.
    if (saved === 'emptied') {
      this.notice = emptiedNotice(now.about.title ?? 'untitled');
      return this.start(randomUUID(), now, overlaid(this.seen.about, all));
    }
    if (saved !== 'deleted') return this.wrote(saved, now, about);
    this.gone = true;
    this.notice = DELETED;
    this.endSent();
  }

  /** The messages were sent, though no saved conversation holds them: no other window may send them again. */
  private endSent(): undefined {
    this.sent.forEach(endSending);
    this.sent = [];
  }

  private writeAbout(seen: Seen, now: Snapshot, changed: AboutColumns): undefined {
    if (Object.values(changed).every((v) => v === null)) return;
    saveAbout(seen, changed);
    this.wrote(seen, now, changed);
  }

  /** Saves the conversation in a row of its own. */
  private start(id: string, now: Snapshot, about: AboutColumns): undefined {
    const saved = saveNewConversation({ id, cwd: now.cwd }, about, now.words);
    this.seen = undefined;
    this.wrote(saved, now, about);
  }

  /** Goes on as a second copy of the conversation, which changed elsewhere since it was `seen`; returns its title. */
  private split(seen: Seen, now: Snapshot, all: AboutColumns): string {
    const title = `${firstCharacters(now.about.title ?? 'untitled', COPIED_TITLE_CHARS)}${COPY}`;
    const [first, copy] = [this.id, randomUUID()];
    if (first) shareCaptured(first, copy, seen.messages);
    this.start(copy, now, { ...overlaid(seen.about, all), title });
    this.notice = splitNotice(title);
    return title;
  }

  /**
   * Saves `now` as another conversation, in a row of its own, and returns that row (/fork). This one goes on as it
   * was. `egress` is the copy's taint, null for one that isn't known. Throws when the copy can't be saved.
   *
   * Memory capture has nothing to read in it but what is said there: the original reads what both have, or already
   * has. Its cursor may still be behind, as a turn is read a little after it ends, so the copy doesn't take that one
   * (shareCaptured), or both would read the last turns.
   */
  fork(now: Snapshot, egress: string | null): LoadedSession {
    // A part or mockups the session has yet to read back are in the row it was opened from.
    const about = overlaid(this.seen?.about, aboutColumns(now.about));
    const id = inTransaction(() => {
      const at = { id: randomUUID(), cwd: now.cwd };
      const columns = { ...about, title: now.about.title, egress, checkpoints: null };
      const saved = saveNewConversation(at, columns, now.words);
      setCapturedUpto(saved.id, now.words.messages.length);
      return saved.id;
    });
    const copy = loadSessionById(id);
    if (!copy) throw new Error('it was gone as soon as it was saved');
    return copy;
  }

  /** The row holds `now`, with `about` the columns written: a null one was left as it was. */
  private wrote({ id, uid, rev }: SavedAt, now: Snapshot, about: AboutColumns): undefined {
    const { generation, words } = now;
    this.row = id;
    this.sent = [];
    this.seen = { id, uid, rev, generation, messages: words.messages.length, about: overlaid(this.seen?.about, about) };
  }

  /** Gives the saved conversation a name now, whatever else happened to it. */
  rename(title: string): void {
    const { id } = this;
    if (this.seen && id && renameSession(id, title)) this.seen.about.title = title;
  }

  /**
   * Keeps what /web set with the saved conversation now: nothing may be said after it before the conversation is
   * closed. When the database refuses, the next save writes it, or says why it can't.
   */
  chooseWeb(choice: SavedAbout['grounding'] & string): void {
    try {
      const { id } = this;
      if (this.seen && id && keepWebChoice(id, choice)) this.seen.about.grounding = choice;
    } catch (e) {
      this.failure = e instanceof Error ? e.message : String(e);
    }
  }

  /** Nothing was said or cut here since the row was last read or written. */
  private unsaid(now: Snapshot): boolean {
    return this.seen?.generation === now.generation;
  }

  /**
   * The saved conversation when it went on elsewhere and this side has added nothing: what the Session should take in.
   * With `home`, a conversation that is saved elsewhere by now (a second copy, one that /clear in another window moved)
   * also gives way to the one saved there: for a page that opens it afresh by that id, where the other side would
   * otherwise stay out of sight for as long as this one is open.
   */
  newer(now: Snapshot, home?: string): LoadedSession | undefined {
    if (!this.seen || this.gone || !this.unsaid(now)) return;
    try {
      const saved = loadSessionById(this.goneOnAs(home) ?? '');
      return saved && { ...saved, ...this.paneNews(this.seen, now, saved) };
    } catch {
      // It can't be read now (its messages are damaged, the database is busy): the next save finds out what to do.
    }
  }

  /** The id of the conversation to take in, or undefined when the saved one is still as it was seen, or gone. */
  private goneOnAs(home?: string): string | undefined {
    const at = this.follow();
    if (at === undefined) return;
    const saved = typeof at === 'object';
    if (home !== undefined && !(saved && at.id === home)) return home;
    return saved && at.changed ? at.id : undefined;
  }

  /** The part and the mockups, which change without a turn, on the page: news when changed there and not here. */
  private paneNews(seen: Seen, now: Snapshot, saved: LoadedSession): Pick<LoadedSession, 'view3d' | 'mockups'> {
    const here = changedColumns(seen.about, aboutColumns(now.about));
    const news = (c: 'view3d' | 'mockups') => (here[c] === null && saved[c] !== seen.about[c] ? saved[c] : null);
    return { view3d: news('view3d'), mockups: news('mockups') };
  }

  /** Every message was cut here: the saved row goes too, and what is said next is saved as a new conversation. */
  remove(): void {
    if (this.seen) emptyConversation(this.seen);
    this.seen = undefined;
    this.gone = false;
  }

  /** Why the conversation is not saved as it is now, or undefined when it is. Asking tells nobody (takeNotice). */
  get unsaved(): string | undefined {
    return this.gone ? DELETED : this.failure;
  }

  /** What the owner should hear about the saves since the last time, once: a failure, a second copy, a deleted row. */
  takeNotice(): string | undefined {
    const { notice } = this;
    this.notice = undefined;
    if (notice || !this.failure || this.failureTold) return notice;
    this.failureTold = true;
    return `quail couldn't save this conversation (${this.failure}). Files it changed are on disk; it tries again after the next step.`;
  }
}

/** The columns that say something else than when they were last seen; null for the rest, which leaves them alone. */
function changedColumns(seen: AboutColumns, now: AboutColumns): AboutColumns {
  const changed = Object.entries(now).map(([k, v]) => [k, v === seen[k as keyof AboutColumns] ? null : v]);
  return Object.fromEntries(changed) as AboutColumns;
}

/** `about` with null for each column that has a value in `these`. */
function without(about: AboutColumns, these: AboutColumns): AboutColumns {
  const kept = Object.entries(about).map(([k, v]) => [k, these[k as keyof AboutColumns] === null ? v : null]);
  return Object.fromEntries(kept) as AboutColumns;
}

/** `now` over `seen`: a null column of `now` was left as it was seen. */
function overlaid(seen: AboutColumns | undefined, now: AboutColumns): AboutColumns {
  return seen ? { ...seen, ...Object.fromEntries(Object.entries(now).filter(([, v]) => v !== null)) } : now;
}
