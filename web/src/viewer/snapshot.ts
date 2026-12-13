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

/** The longest error an answer may carry. */
const MAX_ERROR = 300;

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
 * error 'too large'. A drawing that throws is answered with its message: any answer settles the snapshot at once,
 * where silence would leave the model waiting for the timeout.
 */
export function snapshotAnswer(snapshotId: string, capture: (scale: number) => Capture): SnapshotAnswer {
  try {
    for (const scale of [1, SMALLER_SCALE]) {
      const c = capture(scale);
      if (c.png.length <= MAX_PNG_BASE64)
        return { snapshotId, png: c.png, visible: c.visible.slice(0, MAX_VISIBLE), hiddenFlags: c.hiddenFlags };
    }
    return failed(snapshotId, 'too large');
  } catch (e) {
    return failed(snapshotId, `The viewer could not draw the snapshot: ${(e as Error).message}`);
  }
}

function failed(snapshotId: string, error: string): SnapshotAnswer {
  return { snapshotId, visible: [], hiddenFlags: [], error: error.slice(0, MAX_ERROR) };
}

const PNG_DATA_URL = 'data:image/png;base64,';

/** The base64 of a canvas's PNG data URL; throws when the canvas gave something else (a browser out of memory). */
export function pngBase64(dataUrl: string): string {
  if (!dataUrl.startsWith(PNG_DATA_URL)) throw new Error('the browser did not make a PNG');
  return dataUrl.slice(PNG_DATA_URL.length);
}
