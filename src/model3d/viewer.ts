import type { FilePlace } from '../util/plainfile';
import { type Mesh, ModelError } from './mesh';
import { buildPart, type Part } from './part';
import { newScene, reconcile, type Scene, sceneSchema, select } from './scene';

/** What a viewer sends back for a snapshot: the picture, the pieces it shows and how much of it each covers. */
export interface SnapshotAnswer {
  /** Base64 PNG, SNAPSHOT size. */
  png: string;
  /** Largest share first; share is 0–1 of the picture. */
  visible: { name: string; share: number }[];
  /** Flags whose piece is hidden (behind the part or clipped away), drawn dimmed. */
  hiddenFlags: number[];
}

/** The way to a viewer that draws the scene. Set by a host that has clients (Task 4); absent means no viewer. */
export interface ViewerLink {
  sceneChanged(scene: Scene | undefined, part: Part | undefined): void;
  /** Rejects with a ModelError (no viewer answered, the picture was too big…) whose message the model reads. */
  snapshot(numbers: Scene['numbers'], signal: AbortSignal): Promise<SnapshotAnswer>;
}

/**
 * Reads a part file for the viewer: the mesh as the file has it, the file's size and modified time (the fingerprint a
 * resumed session compares), and where the file that was read really is, if that is known. Injected, because reading files needs Node and this module is also
 * loaded by the browser client.
 */
export type ReadPartFile = (
  path: string,
  signal?: AbortSignal,
) => Promise<{ mesh: Mesh; size: number; mtimeMs: number; place?: FilePlace }>;

/** The last part of a path, for messages. */
const fileName = (path: string) => path.split('/').pop() || path;

/**
 * One conversation's part and scene, and the link to whoever draws them. Created once per conversation and handed to
 * every Session that conversation passes through (/code and /chat build a new Session), so the open part survives a
 * mode switch; never kept in a tool's closure.
 */
export class Viewer3d {
  link?: ViewerLink;
  private current?: { part: Part; scene: Scene; place?: FilePlace };
  private ownerPicked?: string[];
  private notices: string[] = [];
  private restoring: Promise<string[]> = Promise.resolve([]);
  /** Counts successful opens and restores started, so a restore that finishes after a newer one doesn't win. */
  private generation = 0;
  /** The file a restore in progress is reading: known at once, before the read finishes (see `path`). */
  private pending?: string;
  /** A restore reported the saved scene gone (unreadable, or its file missing): the next save clears it. */
  private dropped = false;
  /** The file of a saved scene whose restore failed; see lastPath. */
  private droppedPath?: string;

  constructor(private readonly read: ReadPartFile) {}

  get part(): Part | undefined {
    return this.current?.part;
  }

  get scene(): Scene | undefined {
    return this.current?.scene;
  }

  /**
   * Where the open part's file was when the part was read from it, for judging whether pictures of it may leave the
   * Mac: `path` can lead to another file by now. Undefined with no part, and when quail couldn't tell.
   */
  get place(): FilePlace | undefined {
    return this.current?.place;
  }

  /**
   * The file the viewer has open, or is opening again from a saved scene. Known as soon as a saved scene is given,
   * so permission rules and the egress guard can judge a call on it before the read has finished.
   */
  get path(): string | undefined {
    return this.current?.scene.file.path ?? this.pending;
  }

  /**
   * The file a saved scene named when reopening it failed (no part is open then, so `path` is undefined). Only for
   * judging rules on what that restore says about the file: `path`, ruleTarget and the egress guard don't use it.
   * Cleared by the next open or restore.
   */
  get lastPath(): string | undefined {
    return this.droppedPath;
  }

  /**
   * What a session should save: the scene; null once a restore dropped the saved one (so its notice is given once);
   * undefined when there is nothing to change (no part was ever open, or a restore is still running).
   */
  get saved(): Scene | null | undefined {
    return this.current?.scene ?? (this.dropped ? null : undefined);
  }

  /**
   * Reads an absolute path, numbers its pieces and starts a fresh scene. A ModelError says what was wrong, and then
   * whatever was open, or being opened again, stays as it was: only a successful open replaces it.
   */
  async open(path: string, signal?: AbortSignal): Promise<Part> {
    const { mesh, size, mtimeMs, place } = await this.read(path, signal);
    const part = buildPart(mesh);
    this.generation++;
    this.pending = undefined;
    this.dropped = false;
    this.droppedPath = undefined;
    this.set({ part, scene: newScene({ path, size, mtimeMs, openedAt: Date.now() }, part), place });
    this.ownerPicked = undefined;
    return part;
  }

  /**
   * Opens a saved scene's file again and puts the scene back: re-read, because the mesh is never saved. Returns
   * notices in words, also kept for the next turn (takeNotices): the file is gone or unreadable (no part then), or
   * it changed (the view kept; flags, colours and selection on pieces it no longer has dropped).
   */
  restore(saved: Scene, signal?: AbortSignal): Promise<string[]> {
    const generation = ++this.generation;
    this.pending = saved.file.path;
    this.droppedPath = undefined;
    this.restoring = this.reopen(saved, generation, signal).then((notices) => {
      if (generation !== this.generation) return []; // another part is open or being opened, or forget() came
      this.pending = undefined;
      this.notices.push(...notices);
      return notices;
    });
    return this.restoring;
  }

  /**
   * Restores a scene as the session database saved it (JSON text). A saved scene is checked against sceneSchema
   * first and never trusted: one that doesn't parse or doesn't match is dropped, with a notice saying so.
   */
  restoreSaved(json: string, signal?: AbortSignal): Promise<string[]> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      parsed = undefined;
    }
    const checked = sceneSchema.safeParse(parsed);
    if (checked.success) return this.restore(checked.data, signal);
    const notices = [
      "The saved 3D view for this conversation couldn't be read, so it was dropped. Open the part again with /view3d <path>.",
    ];
    this.notices.push(...notices);
    this.dropped = true;
    this.restoring = Promise.resolve(notices);
    return this.restoring;
  }

  private async reopen(saved: Scene, generation: number, signal?: AbortSignal): Promise<string[]> {
    const name = fileName(saved.file.path);
    let read: Awaited<ReturnType<ReadPartFile>>;
    let part: Part;
    try {
      read = await this.read(saved.file.path, signal);
      part = buildPart(read.mesh);
    } catch (e) {
      // Never a rejection: restore runs unawaited when a session is built, and its failure is a notice, not a crash.
      if (generation === this.generation) {
        this.dropped = true;
        this.droppedPath = saved.file.path;
        this.set(undefined);
      }
      // Not the raw error: a file system error's message can carry the whole path, and this notice reaches the model.
      const why = e instanceof ModelError ? e.message : `quail couldn't read ${name}.`;
      return [`The 3D part this conversation had open couldn't be opened again. ${why}`];
    }
    if (generation !== this.generation) return [];
    const changed = read.size !== saved.file.size || read.mtimeMs !== saved.file.mtimeMs;
    const { scene, dropped } = reconcile({ ...saved, file: { ...saved.file, ...sizeAndTime(read) } }, part);
    this.set({ part, scene, place: read.place });
    if (!changed && dropped.length === 0) return [];
    const what = changed
      ? `${name} changed since this conversation last had it open. The view is kept`
      : 'The view is kept';
    return [`${what}${dropped.length ? `; dropped ${dropped.join(', ')}, on pieces it no longer has` : ''}.`];
  }

  /** Closes the part, with its flags and all that was still to be told of it, as if none had ever been open. */
  forget(): void {
    this.generation++; // one that is still being opened again doesn't come back
    this.pending = undefined;
    this.dropped = false;
    this.droppedPath = undefined;
    this.ownerPicked = undefined;
    this.notices = [];
    if (this.current) this.set(undefined);
  }

  /** Resolves once a restore in progress has finished, to that restore's notices (none when there was none). */
  settled(): Promise<string[]> {
    return this.restoring;
  }

  /** Notices not yet shown (from a restore), once. */
  takeNotices(): string[] {
    const out = this.notices;
    this.notices = [];
    return out;
  }

  /** Sets the scene (the part stays) and tells the link. Ignored with no part open: a scene needs its part. */
  update(next: Scene): void {
    if (!this.current) return;
    this.set({ ...this.current, scene: next });
  }

  /** The owner's selection since the last call, once (for <context>). */
  takeOwnerSelection(): string[] | undefined {
    const picked = this.ownerPicked;
    this.ownerPicked = undefined;
    return picked;
  }

  /** The owner selected these pieces in a viewer: the scene's selection becomes them, and the next turn is told. */
  ownerSelected(names: string[]): void {
    if (!this.current) return;
    this.update(select(this.current.scene, names));
    this.ownerPicked = [...this.current.scene.selection];
  }

  private set(next: Viewer3d['current']): void {
    this.current = next;
    this.link?.sceneChanged(next?.scene, next?.part);
  }
}

const sizeAndTime = (r: { size: number; mtimeMs: number }) => ({ size: r.size, mtimeMs: r.mtimeMs });
