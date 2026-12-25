import type { ViewerState } from '../../../src/engine/protocol/results';
import type { Camera } from '../../../src/model3d/camera';
import type { Clip, Scene } from '../../../src/model3d/scene';
import { decodePart, type WirePart } from '../../../src/model3d/wire';
import { type Connection, saysLost, untilAnswered } from '../connection';
import { PICTURE_WAIT_MS, sendPicture } from '../pictureanswer';
import { snapshotError } from './snapshot';

/**
 * The narrow interface the viewer pane depends on: the scene and the part in, the owner's actions and snapshot answers
 * out. The app gives it sessionViewerSource; the terminal's loopback viewer page (a later item) gives it its own.
 */
export interface ViewerSource {
  /** Calls `fn` with the current scene now (if known) and on every change; undefined scene: nothing to show. */
  onScene(fn: (scene: Scene | undefined, meshId: string | undefined) => void): () => void;
  /** The part for the current meshId: fetched once per meshId, then the same object. */
  fetchPart(): Promise<WirePart>;
  /** Calls `fn` once per snapshot request for this session. */
  onSnapshotRequest(fn: (snapshotId: string, numbers: Scene['numbers']) => void): () => void;
  answerSnapshot(a: {
    snapshotId: string;
    png?: string;
    visible: { name: string; share: number }[];
    hiddenFlags: number[];
    error?: string;
  }): void;
  /** Settles when the engine has answered, so the pane knows its echo has passed (see CameraSync). */
  sendCamera(c: Camera): Promise<void>;
  /** The owner's clip (null: off); settles when the engine has answered, like sendCamera. */
  sendClip(c: Clip | null): Promise<void>;
  sendSelection(names: string[]): void;
  /** Resolves with false when the engine never answered, so the words can be offered again. */
  sendFlag(f: { id?: number; target?: string; text?: string; remove?: boolean }): Promise<boolean>;
}

/** What sessionViewerSource needs of a Connection. */
export type ViewerConnection = Pick<Connection, 'request' | 'requestBinary' | 'onEvent'>;

/** What it needs of the page's Conversations: the scene the store holds per session, and word when it changes. */
export interface ViewerScenes {
  get(sessionId: string): { viewer?: ViewerState } | undefined;
  subscribe(fn: () => void): () => void;
}

/** Snapshot ids remembered per source, so a request seen twice is passed on once and answered once. */
const REMEMBERED_SNAPSHOTS = 64;

/**
 * The viewer source for one conversation of the app's connection. The scene comes from `conversations` (which also
 * takes it from the open and attach replies, since viewer.scene is never replayed); without it, from viewer.scene
 * events alone. Owner actions fail quietly: the engine refuses a bad one and the next scene shows what holds. A flag
 * the engine never answered is `lost` out loud, as the owner's words went with it; a camera, a clip or a selection
 * only leaves the view as it was.
 */
export function sessionViewerSource(
  connection: ViewerConnection,
  sessionId: string,
  conversations?: ViewerScenes,
  lost: (message: string) => void = () => {},
): ViewerSource & { close(): void } {
  let current: ViewerState | undefined = conversations?.get(sessionId)?.viewer;
  let part: { meshId: string; promise: Promise<WirePart> } | undefined;
  const sceneListeners = new Set<(scene: Scene | undefined, meshId: string | undefined) => void>();
  const snapshotListeners = new Set<(snapshotId: string, numbers: Scene['numbers']) => void>();
  const asked: string[] = [];
  const answered: string[] = [];

  const tell = (fn: (scene: Scene | undefined, meshId: string | undefined) => void) =>
    fn(current?.scene ?? undefined, current?.meshId ?? undefined);
  const changed = (next: ViewerState | undefined) => {
    if (next === current) return;
    current = next;
    for (const fn of sceneListeners) tell(fn);
  };

  const takeStored = () => {
    if (conversations) changed(conversations.get(sessionId)?.viewer);
  };
  const stopStore = conversations?.subscribe(takeStored);
  const stopEvents = connection.onEvent((frame) => {
    if (frame.sessionId !== sessionId) return;
    const c = frame.controller;
    if (c?.kind === 'viewer.scene' && !conversations) changed({ scene: c.scene, meshId: c.meshId });
    if (c?.kind !== 'viewer.snapshot.requested' || asked.includes(c.snapshotId)) return;
    asked.push(c.snapshotId);
    if (asked.length > REMEMBERED_SNAPSHOTS) asked.shift();
    // While it catches up after a reconnect the store holds a new scene but tells nobody: without this, the picture
    // would be of the part that was open before.
    takeStored();
    for (const fn of snapshotListeners) fn(c.snapshotId, c.numbers);
  });

  const fetchPart = (): Promise<WirePart> => {
    const meshId = current?.meshId;
    if (!meshId) return Promise.reject(new Error('No 3D part is open in this conversation.'));
    if (part?.meshId === meshId) return part.promise;
    // A read, so one the connection dropped is asked for again: the pane goes on loading instead of saying it failed.
    const promise = untilAnswered(() => connection.requestBinary('viewer.mesh', { sessionId })).then(({ bytes }) =>
      decodePart(new Uint8Array(bytes)),
    );
    part = { meshId, promise };
    // A failed fetch is not kept: the next call asks again.
    promise.catch(() => {
      if (part?.promise === promise) part = undefined;
    });
    return promise;
  };

  return {
    onScene: (fn) => {
      sceneListeners.add(fn);
      if (current) tell(fn);
      return () => sceneListeners.delete(fn);
    },
    fetchPart,
    onSnapshotRequest: (fn) => {
      snapshotListeners.add(fn);
      return () => snapshotListeners.delete(fn);
    },
    answerSnapshot: (a) => {
      if (answered.includes(a.snapshotId)) return;
      answered.push(a.snapshotId);
      if (answered.length > REMEMBERED_SNAPSHOTS) answered.shift();
      const answer = a.error
        ? { sessionId, snapshotId: a.snapshotId, visible: [], hiddenFlags: [], error: a.error }
        : { sessionId, snapshotId: a.snapshotId, png: a.png, visible: a.visible, hiddenFlags: a.hiddenFlags };
      sendPicture(() => connection.request('viewer.snapshot', answer));
    },
    sendCamera: (camera) =>
      connection.request('viewer.camera', { sessionId, camera: { ...camera, target: [...camera.target] } }).then(
        () => {},
        () => {},
      ),
    sendClip: (clip) =>
      connection.request('viewer.clip', { sessionId, clip: clip && { ...clip } }).then(
        () => {},
        () => {},
      ),
    sendSelection: (selection) => void connection.request('viewer.select', { sessionId, selection }).catch(() => {}),
    sendFlag: (f) => {
      let answered = true;
      const say = saysLost((message) => {
        answered = false;
        lost(message);
      });
      return connection
        .request('viewer.flag', { sessionId, ...f })
        .then(() => {}, say)
        .then(() => answered);
    },
    /** Stops listening to the connection and the store: the pane that used it has gone. */
    close: () => {
      stopStore?.();
      stopEvents();
      sceneListeners.clear();
      snapshotListeners.clear();
    },
  };
}

/**
 * A source that asks the pane again, once the part has arrived, for each snapshot it was asked for and has not
 * answered. The pane stays silent while there is nothing to draw yet (no pane, or the part still loading), but must not
 * leave the snapshot to its timeout: the model often asks in the same message that opened the part, and the terminal's
 * viewer page is told of a waiting one as it connects. A snapshot another viewer answered meanwhile is drawn here for
 * nothing: the engine calls the second answer stale.
 *
 * When the part can't be had (the engine refused it, or it can't be read), those snapshots are answered with why, and
 * so is each one after until a part is fetched again.
 */
export function heldSnapshots<S extends ViewerSource>(source: S): S {
  const waiting = new Map<string, { numbers: Scene['numbers']; at: number }>();
  const listeners = new Set<(snapshotId: string, numbers: Scene['numbers']) => void>();
  /** The part asked for last, and why it can't be had once that is known. */
  let latest: Promise<WirePart> | undefined;
  let refused: string | undefined;
  const answerSnapshot: ViewerSource['answerSnapshot'] = (a) => {
    waiting.delete(a.snapshotId);
    source.answerSnapshot(a);
  };
  const giveReason = () => {
    if (refused === undefined) return;
    for (const snapshotId of [...waiting.keys()]) answerSnapshot(snapshotError(snapshotId, refused));
  };
  source.onSnapshotRequest((snapshotId, numbers) => {
    waiting.set(snapshotId, { numbers, at: Date.now() });
    for (const fn of listeners) fn(snapshotId, numbers);
    giveReason();
  });
  const askAgain = () => {
    for (const [snapshotId, w] of waiting) {
      if (Date.now() - w.at > PICTURE_WAIT_MS) waiting.delete(snapshotId);
      else for (const fn of listeners) fn(snapshotId, w.numbers);
    }
  };
  return {
    ...source,
    onSnapshotRequest: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    answerSnapshot,
    fetchPart: () => {
      const part = source.fetchPart();
      latest = part;
      refused = undefined;
      // After the pane's own handler has put the part in place, which runs in the same turn as this one.
      part.then(
        () => setTimeout(askAgain, 0),
        (e: Error) => {
          // An older part's failure says nothing of the one now on its way.
          if (part !== latest) return;
          refused = `the part could not be loaded: ${e.message}`;
          giveReason();
        },
      );
      return part;
    },
  };
}
