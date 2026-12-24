/**
 * Turning a drawn picture into the answer to a viewer.snapshot.requested. Kept apart from the renderer so the size
 * rules can be tested without a GPU.
 */

/**
 * The longest PNG, as base64 characters, a snapshot answer carries. A frame is at most 1 MiB on both transports and an
 * oversized one is refused as invalid (the snapshot then waits out its timeout), so the pane checks first: 700 kB
 * leaves room for 400 visible pieces and the rest of the frame.
 */
export const MAX_PNG_BASE64 = 700_000;

/** The resolution a too-large picture is drawn again at, before it is stretched back to the snapshot's size. */
export const SMALLER_SCALE = 0.75;

/** The most visible pieces an answer may list (the engine refuses more). */
const MAX_VISIBLE = 400;

/** The most hidden flags an answer may list (the engine refuses more). */
const MAX_HIDDEN_FLAGS = 200;

/** The longest error an answer may carry. */
const MAX_ERROR = 300;

/** Why there is no picture, as the model reads it after "The 3D viewer couldn't take the snapshot: ". */
export const NO_WEBGL = 'the browser could not start WebGL (its hardware acceleration may be off)';
export const LOST_WEBGL = 'the browser has lost its 3D graphics for now';
export const NOT_DRAWN = 'the browser could not draw the picture';

/** What the renderer gives back for one capture: the PNG as base64, what it shows, and the flags it could not. */
export interface Capture {
  png: string;
  visible: { name: string; share: number }[];
  hiddenFlags: number[];
}

/** The answer the pane sends, as ViewerSource.answerSnapshot takes it. */
export interface SnapshotAnswer {
  snapshotId: string;
  png?: string;
  visible: { name: string; share: number }[];
  hiddenFlags: number[];
  error?: string;
}

/**
 * The answer for a snapshot: the capture at full resolution if its PNG fits, else once more at SMALLER_SCALE, else the
 * error 'too large'; NOT_DRAWN for a drawing that throws. An error takes no picture from another viewer: the engine
 * holds it until every page has answered (src/engine/viewerlink.ts).
 */
export function snapshotAnswer(snapshotId: string, capture: (scale: number) => Capture): SnapshotAnswer {
  try {
    for (const scale of [1, SMALLER_SCALE]) {
      const c = capture(scale);
      if (c.png.length <= MAX_PNG_BASE64)
        return {
          snapshotId,
          png: c.png,
          visible: c.visible.slice(0, MAX_VISIBLE),
          hiddenFlags: c.hiddenFlags.slice(0, MAX_HIDDEN_FLAGS),
        };
    }
    return snapshotError(snapshotId, 'too large');
  } catch {
    return snapshotError(snapshotId, NOT_DRAWN);
  }
}

/**
 * Whether the pane may answer a snapshot: the part on the GPU is the mesh the scene is drawn over (a scene for a new
 * file arrives before its mesh does, and the old part under it could be answered with piece names the new part also
 * has), and the WebGL context is live (a lost one reads back nothing but zeros).
 */
export function canDraw(s: { sceneMeshId?: string; partMeshId?: string; contextLost: boolean }): boolean {
  return !s.contextLost && s.sceneMeshId !== undefined && s.partMeshId === s.sceneMeshId;
}

/** The answer that says why there is no picture, cut to what the engine takes. */
export function snapshotError(snapshotId: string, error: string): SnapshotAnswer {
  return { snapshotId, visible: [], hiddenFlags: [], error: error.slice(0, MAX_ERROR) };
}

const PNG_DATA_URL = 'data:image/png;base64,';

/** The base64 of a canvas's PNG data URL; throws when the canvas gave something else (a browser out of memory). */
export function pngBase64(dataUrl: string): string {
  if (!dataUrl.startsWith(PNG_DATA_URL)) throw new Error('the browser did not make a PNG');
  return dataUrl.slice(PNG_DATA_URL.length);
}
