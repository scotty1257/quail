import { type Checkpoint, Checkpoints, type Restored, type RestoreRules, type Untouched } from '../git/checkpoints';
import type { Conflict } from '../git/fileside';
import { loadCheckpoints } from '../store/db';
import {
  keepForUndo,
  renameConversation,
  type UndoConflict,
  type UndoResult,
  undoLast,
  undoOverwrite,
} from '../tools/edit';
import type { Risk } from '../tools/registry';

/** A tool call as file history sees it. */
export interface FileCall {
  name: string;
  risk: Risk;
  /** The file one of quail's file tools is about to write, absolute. Unset for every other call. */
  path?: string;
  /** Measure it whatever its risk (ToolTraits.measured 'always': a subagent's run, a tool quail can't see into). */
  always?: boolean;
  /** Don't measure it whatever its risk (ToolTraits.measured 'never': a question that costs money, ask_expert). */
  never?: boolean;
}

/** What starting a turn did: whether a checkpoint was taken, and what the owner should hear about checkpoints. */
export interface TurnStart {
  checkpoint: boolean;
  notice?: string;
}

/** Closes a bracket that `begin` opened. */
export type EndCall = () => Promise<void>;

/**
 * A conversation's file history: the checkpoint taken at the start of each turn, what each tool call changed, and the
 * stack /undo reverts. One per conversation, held by its Session beside the Conversation and handed over with it on a
 * mode switch. It lives beside the Conversation rather than in it because the two outlive each other differently:
 * /clear starts a new Conversation and the history starts over with it, but the history's own state (the shadow
 * repository, what the last turn left on disk) is the project's and carries on, and a subagent has a conversation of
 * its own but writes into its parent's file history.
 *
 * Positions are the Conversation's `position()` numbers, so a checkpoint names the same turn across compaction.
 *
 * Two adapters: a project's own history (openFileHistory), and a subagent's, which forwards every tool call into its
 * parent's (forwardFileHistory).
 */
export interface FileHistory {
  /** The conversation /undo reverts edits of: the edit tools record under this id (ToolContext.conversation). */
  readonly conversation: string;
  /** Whether checkpoints are being taken: off in chat mode, with `checkpoints = false`, and for a subagent. */
  readonly checkpointing: boolean;
  /** Why this folder gets no checkpoints, for the owner (see Checkpoints.offReason). */
  readonly offReason?: string;
  /** The checkpoints as saved with the conversation; undefined when none are taken. */
  readonly saved?: Checkpoint[];
  /**
   * The position the newest checkpoint saved with a resumed conversation recorded, for Conversation.load to tell an
   * old save's positions from good ones (#211).
   */
  readonly newestSaved?: number;
  /**
   * Whether deleting these paths could be undone, for the shell's approval check. Undefined when nothing could bring a
   * deleted file back, and then `rm -rf` always asks.
   */
  readonly deleteRecoverable?: (paths: string[]) => boolean;

  /**
   * Take the checkpoint at the start of a turn, at the conversation's `position`. `shown` is what the transcript shows
   * for its message, a command as it was typed: /rewind lists the turn by it.
   */
  startTurn(shown: string, position: number): Promise<TurnStart>;
  /**
   * However the turn ended: note what its tool calls changed as quail's, so a later /rewind or /retry can tell it
   * from changes made outside quail. Runs in the background; every later step waits for it.
   */
  endTurn(): Promise<void>;
  /**
   * Open the bracket around a tool call; call what it returns once the call, its checks and its hooks are done. What
   * changed on disk in between is quail's; anything else changed during the turn is someone else's (#105).
   */
  begin(call: FileCall): Promise<EndCall>;

  /** Every checkpoint, oldest first, once a resumed conversation has read them back. */
  checkpoints(): Promise<readonly Checkpoint[]>;
  /** The checkpoint taken before the turn that starts at conversation position `position`, if one was. */
  checkpointBefore(position: number): Promise<Checkpoint | undefined>;
  /** The conversation was cut to end at position `end`: checkpoints past it now point at the cut. */
  cut(end: number): void;
  /** What rewinding to `cp` would change, and which of those paths changed outside quail (see Checkpoints). */
  planRestore(cp: Checkpoint): Promise<{ changed: string[]; conflicts: string[]; untouched: Untouched }>;
  /** Each path as it is now and as the rewind would make it, for the owner to look at. */
  conflicts(cp: Checkpoint, paths: string[]): Promise<Conflict[]>;
  /** Put the files back as they were at `cp`; see RestoreRules for what is kept and when it refuses. */
  restore(cp: Checkpoint, rules?: RestoreRules): Promise<Restored>;
  /** Call after /export wrote the file at `path`: a restore leaves it alone while it is as written (see Checkpoints). */
  noteExport(path: string): void;
  /** Whether quail's own tool calls changed any file since `cp`; what changed outside quail does not count. */
  changedByQuail(cp: Checkpoint): Promise<boolean>;
  /** The patch from `cp` to the files as they are now (/diff). */
  diffSince(cp: Checkpoint): Promise<string>;

  /**
   * Revert the last file change of this conversation (its subagents' included), as /undo does. When that comes back
   * with a conflict, the owner is asked, and the question stays open until one of the next three settles it: another
   * `undo` meanwhile reverts nothing and names the file in `asking`, or it would go on to the change before it (#492).
   */
  undo(): Promise<UndoResult | { asking: string } | undefined>;
  /** Undo over the later edits `undo` found, once the owner chose to overwrite them. */
  undoOverwrite(conflict: UndoConflict): Promise<UndoResult>;
  /** The owner chose to leave the file as it is: the next `undo` goes on to the change before it. */
  leaveUndo(conflict: UndoConflict): void;
  /**
   * Leave the file and let the next `undo` find the change again: the owner gave no answer, or one too late to act on.
   * Does nothing once the question is settled.
   */
  keepForUndo(conflict: UndoConflict): void;
  /**
   * /clear started a new conversation: the checkpoint list starts empty (#215), and /undo starts over under `key`,
   * the session's id, which names the new conversation's edits (ToolContext.conversation). `archiveAs` is given when
   * the session kept its id (a client has the conversation open by it): the cleared conversation's /undo stack moves
   * to that id, which now names it, so a conversation reopened from the id finds its own edits and no others.
   */
  newConversation(key: string, archiveAs?: string): void;
  /**
   * Another window went on with this conversation (Session.catchUp): take over the checkpoints saved with the row
   * `id`, as a resume does. Returns the position the newest of them recorded (see newestSaved).
   */
  adopt(id: string): number | undefined;
}

/**
 * Tool calls that can change files: the bracket measures what they changed. A write or exec call, and one whose tool
 * says to measure it always (a subagent's run, an MCP tool), but none whose tool says it never writes.
 */
export const changesFiles = (call: Pick<FileCall, 'risk' | 'always' | 'never'>) =>
  !call.never && (call.risk === 'write' || call.risk === 'exec' || !!call.always);

/** The checkpoint's label: the first line's worth of what the owner typed. */
const labelOf = (shown: string) => shown.replace(/\s+/g, ' ').slice(0, 120);

/** The checkpoint taken last, by its time; on a tie the later one in the list. Undefined for none. */
function newest(list: Checkpoint[]): Checkpoint | undefined {
  return list.reduce<Checkpoint | undefined>((best, cp) => (!best || cp.time >= best.time ? cp : best), undefined);
}

/**
 * The file history of a project's own conversation. With `checkpoints` it takes them in `cwd`'s shadow repository
 * (src/git/checkpoints.ts), and a `resume`d conversation reads back the ones saved with it (#42); without, it still keeps
 * /undo.
 */
export function openFileHistory(o: {
  cwd: string;
  conversation: string;
  checkpoints?: boolean;
  resume?: boolean;
}): FileHistory {
  const cps = o.checkpoints ? new Checkpoints(o.cwd) : undefined;
  const saved = cps && o.resume ? loadCheckpoints(o.conversation) : [];
  if (cps && o.resume) void cps.resume(saved);
  return new ProjectHistory(o.conversation, cps, newest(saved)?.messageCount);
}

/**
 * A subagent's file history: it takes no checkpoints, and each of its tool calls is bracketed in `parent`'s history
 * exactly as the parent's own are, so the parent's /rewind and /undo cover what it changed. Those brackets sit inside
 * the parent's bracket around the task call, which is safe: each one folds what it measured into the turn's record
 * before the next opens, so a file the owner saves between two of the subagent's calls is still seen as theirs.
 */
export function forwardFileHistory(parent: FileHistory): FileHistory {
  return new ForwardedHistory(parent);
}

class ProjectHistory implements FileHistory {
  /** The conflict the owner is being asked about (FileHistory.undo). */
  private asked?: UndoConflict;
  /** The undo under way: the next waits for it, since it may end in a question. */
  private undoing: Promise<unknown> = Promise.resolve();

  constructor(
    public conversation: string,
    private cps: Checkpoints | undefined,
    readonly newestSaved: number | undefined,
  ) {}

  get checkpointing() {
    return !!this.cps;
  }

  get offReason() {
    return this.cps?.offReason;
  }

  get saved() {
    return this.cps?.saved;
  }

  get deleteRecoverable() {
    const cps = this.cps;
    return cps ? (paths: string[]) => cps.canRestore(paths) : undefined;
  }

  async startTurn(shown: string, position: number): Promise<TurnStart> {
    if (!this.cps) return { checkpoint: false };
    const checkpoint = !!(await this.cps.snapshot(labelOf(shown), position));
    return { checkpoint, notice: this.cps.takeWarning() };
  }

  async endTurn() {
    await this.cps?.settle();
  }

  async begin(call: FileCall): Promise<EndCall> {
    const cps = this.cps;
    const { path } = call;
    if (!cps) return async () => {};
    // A file the project ignores is in no snapshot; one quail's file tools write joins them, so /rewind covers it (#49).
    // Either way the file about to be replaced is noted, so that no rewind deletes it (#222).
    if (path) await cps.adoptIgnored(path);
    const measured = changesFiles(call);
    const mark = measured ? await cps.beginTool() : undefined;
    return async () => {
      // Also after an interrupt: what the call changed so far is still quail's.
      if (path) await cps.noteWritten(path);
      if (measured) await cps.endTool(mark);
    };
  }

  async checkpoints(): Promise<readonly Checkpoint[]> {
    if (!this.cps) return [];
    await this.cps.idle();
    return this.cps.list;
  }

  async checkpointBefore(position: number) {
    return (await this.checkpoints()).findLast((c) => c.messageCount === position);
  }

  cut(end: number) {
    // Checkpoints of dropped turns are kept, so /rewind can still put their files back, but they now point at the
    // cut: left pointing past it, a later /rewind would truncate a regrown conversation in the middle of a turn.
    for (const cp of this.saved ?? []) cp.messageCount = Math.min(cp.messageCount, end);
  }

  planRestore(cp: Checkpoint) {
    return this.need().planRestore(cp);
  }

  conflicts(cp: Checkpoint, paths: string[]) {
    return this.need().conflicts(cp, paths);
  }

  restore(cp: Checkpoint, rules?: RestoreRules) {
    return this.need().restore(cp, rules);
  }

  noteExport(path: string) {
    this.cps?.noteExport(path);
  }

  async changedByQuail(cp: Checkpoint) {
    const { changed, conflicts } = await this.need().planRestore(cp);
    const outside = new Set(conflicts);
    return changed.some((line) => !outside.has(line.split('\t').at(-1) ?? ''));
  }

  diffSince(cp: Checkpoint) {
    return this.need().diffSince(cp);
  }

  undo() {
    return this.inTurn(async () => {
      if (this.asked) return { asking: this.asked.path };
      const { conversation } = this;
      const r = await undoLast(conversation);
      // A /clear while the file was read: the question is the conversation's it set aside, not this one's.
      if (r && !r.ok && this.conversation === conversation) this.asked = r.conflict;
      return this.undone(r);
    });
  }

  undoOverwrite(conflict: UndoConflict) {
    return this.inTurn(async () => {
      this.answered(conflict);
      return this.undone(await undoOverwrite(conflict));
    });
  }

  leaveUndo(conflict: UndoConflict) {
    this.answered(conflict);
  }

  keepForUndo(conflict: UndoConflict) {
    if (this.answered(conflict)) keepForUndo(conflict);
  }

  /** Closes the question about `conflict`; false when it was no longer open, so there is nothing left to keep. */
  private answered(conflict: UndoConflict): boolean {
    if (this.asked !== conflict) return false;
    this.asked = undefined;
    return true;
  }

  /** Runs one undo after the other. */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const done = this.undoing.then(run);
    this.undoing = done.catch(() => {});
    return done;
  }

  /**
   * After a revert: that one file changed on quail's say-so, so a later /rewind needn't ask about it. Only its path is
   * settled, so edits made elsewhere since the turn still get asked about.
   */
  private async undone<R extends UndoResult | undefined>(r: R): Promise<R> {
    if (r?.ok) await this.cps?.settlePath(r.path);
    return r;
  }

  newConversation(key: string, archiveAs?: string) {
    // A question still open belongs to the conversation set aside, which asks again when it is opened.
    if (this.asked) this.keepForUndo(this.asked);
    if (archiveAs) renameConversation(this.conversation, archiveAs);
    this.conversation = key;
    this.cps?.startConversation();
  }

  adopt(id: string) {
    if (!this.cps) return undefined;
    let saved: Checkpoint[];
    try {
      saved = loadCheckpoints(id);
    } catch {
      return undefined; // the database is busy: this runs as a turn starts, which must go on; the ones here stay
    }
    // Emptied first: a cut made there may have left none, and one still being read back is no longer wanted.
    this.cps.startConversation();
    void this.cps.resume(saved);
    return newest(saved)?.messageCount;
  }

  /** The checkpoints a restore works on; a checkpoint to restore to came from them, so they are there. */
  private need(): Checkpoints {
    if (!this.cps) throw new Error('checkpoints are off');
    return this.cps;
  }
}

class ForwardedHistory implements FileHistory {
  readonly checkpointing = false;
  readonly offReason = undefined;
  readonly saved = undefined;
  readonly newestSaved = undefined;
  /** Nothing of the subagent's own can bring a deleted file back, so its `rm -rf` always asks. */
  readonly deleteRecoverable = undefined;

  constructor(private parent: FileHistory) {}

  /** The parent's, so the parent's /undo reverts what the subagent wrote. */
  get conversation() {
    return this.parent.conversation;
  }

  async startTurn(): Promise<TurnStart> {
    return { checkpoint: false };
  }

  async endTurn() {}

  begin(call: FileCall): Promise<EndCall> {
    return this.parent.begin(call);
  }

  async checkpoints() {
    return [];
  }

  async checkpointBefore() {
    return undefined;
  }

  cut() {}

  planRestore(): never {
    throw new Error("a subagent's files are rewound with its parent's");
  }

  conflicts(): never {
    return this.planRestore();
  }

  restore(): never {
    return this.planRestore();
  }

  noteExport(path: string) {
    this.parent.noteExport(path);
  }

  changedByQuail(): never {
    return this.planRestore();
  }

  diffSince(): never {
    return this.planRestore();
  }

  async undo() {
    return undefined;
  }

  undoOverwrite(): never {
    return this.planRestore();
  }

  leaveUndo(): never {
    return this.planRestore();
  }

  keepForUndo(): never {
    return this.planRestore();
  }

  newConversation() {}

  /** Never asked: a subagent's conversation is not saved. */
  adopt() {
    return undefined;
  }
}
