import { describe, expect, it } from 'vitest';
import {
  actualSize,
  clampView,
  fitView,
  isFitted,
  MAX_SCALE,
  panBy,
  pinch,
  resizeView,
  toImage,
  toScreen,
  zoomAt,
  zoomLabel,
} from '../web/src/imageview';

const STAGE = { width: 1000, height: 600 };
const PHOTO = { width: 4000, height: 3000 };
const ICON = { width: 200, height: 100 };
const WHOLE = { x: 0, y: 0, ...PHOTO };

const close = (a: { x: number; y: number }, b: { x: number; y: number }) => {
  expect(a.x).toBeCloseTo(b.x, 6);
  expect(a.y).toBeCloseTo(b.y, 6);
};

describe('fitting an image to the window', () => {
  it('scales a large image down to fit whole, centred', () => {
    const view = fitView(PHOTO, STAGE);
    expect(view.scale).toBeCloseTo(0.2, 6);
    expect(view.x).toBeCloseTo(100, 6);
    expect(view.y).toBeCloseTo(0, 6);
    expect(isFitted(view, PHOTO, STAGE)).toBe(true);
  });

  it('shows a small image at its own size, centred, never blown up', () => {
    expect(fitView(ICON, STAGE)).toEqual({ scale: 1, x: 400, y: 250 });
  });

  it('has nothing to fit before the window is measured', () => {
    expect(fitView(PHOTO, { width: 0, height: 0 })).toEqual({ scale: 1, x: 0, y: 0 });
  });
});

describe('zooming', () => {
  it('keeps the point under the pointer where it is', () => {
    const view = fitView(PHOTO, STAGE);
    const at = { x: 700, y: 400 };
    const before = toImage(view, WHOLE, at);
    const zoomed = zoomAt(view, 3, at, PHOTO, STAGE);
    expect(zoomed.scale).toBeCloseTo(0.6, 6);
    close(toImage(zoomed, WHOLE, at), before);
  });

  it('stops at eight times the image, and does not zoom out past the fit', () => {
    const view = fitView(PHOTO, STAGE);
    expect(zoomAt(view, 1000, { x: 500, y: 300 }, PHOTO, STAGE).scale).toBe(MAX_SCALE);
    expect(zoomAt(view, 0.001, { x: 500, y: 300 }, PHOTO, STAGE)).toEqual(view);
    // A small image is already at its own size when fitted: it zooms in, and back out only to that.
    expect(zoomAt(fitView(ICON, STAGE), 0.5, { x: 500, y: 300 }, ICON, STAGE)).toEqual(fitView(ICON, STAGE));
  });

  it('switches to actual size about the middle of the window, and reports whether it is fitted', () => {
    const view = actualSize(fitView(PHOTO, STAGE), PHOTO, STAGE);
    expect(view.scale).toBe(1);
    close(toImage(view, WHOLE, { x: 500, y: 300 }), { x: 2000, y: 1500 });
    expect(isFitted(view, PHOTO, STAGE)).toBe(false);
  });

  it('names the zoom as a whole percentage', () => {
    expect(zoomLabel({ scale: 0.2, x: 0, y: 0 })).toBe('20%');
    expect(zoomLabel({ scale: 1, x: 0, y: 0 })).toBe('100%');
    expect(zoomLabel({ scale: 1.2549, x: 0, y: 0 })).toBe('125%');
  });
});

describe('panning', () => {
  it('moves a zoomed image, and stops when an edge of the image reaches the edge of the window', () => {
    const zoomed = actualSize(fitView(PHOTO, STAGE), PHOTO, STAGE);
    const moved = panBy(zoomed, -50, 30, PHOTO, STAGE);
    expect(moved.x).toBe(zoomed.x - 50);
    expect(moved.y).toBe(zoomed.y + 30);
    expect(panBy(zoomed, 99999, 99999, PHOTO, STAGE)).toMatchObject({ x: 0, y: 0 });
    expect(panBy(zoomed, -99999, -99999, PHOTO, STAGE)).toMatchObject({ x: 1000 - 4000, y: 600 - 3000 });
  });

  it('keeps an image that fits in a direction centred in it: there is nowhere to pan', () => {
    const view = fitView(PHOTO, STAGE);
    expect(panBy(view, 300, 300, PHOTO, STAGE)).toEqual(view);
    expect(clampView({ scale: 1, x: -40, y: 999 }, ICON, STAGE)).toEqual({ scale: 1, x: 400, y: 250 });
  });
});

describe('screen and image coordinates', () => {
  it('round-trip at any zoom and pan', () => {
    for (const view of [
      fitView(PHOTO, STAGE),
      { scale: 1, x: -1200, y: -700 },
      { scale: 3.5, x: -6000.25, y: -410.75 },
    ]) {
      for (const p of [
        { x: 0, y: 0 },
        { x: 333.3, y: 599 },
        { x: 1000, y: 12.5 },
      ]) {
        close(toScreen(view, WHOLE, toImage(view, WHOLE, p)), p);
      }
    }
  });

  it('put the top left of the fitted image at its screen corner', () => {
    const view = fitView(PHOTO, STAGE);
    close(toImage(view, WHOLE, { x: 100, y: 0 }), { x: 0, y: 0 });
    close(toImage(view, WHOLE, { x: 900, y: 600 }), { x: 4000, y: 3000 });
  });

  it('stay image coordinates after a crop: the visible corner is the crop corner, not zero', () => {
    const cropped = { x: 1000, y: 500, width: 2000, height: 1200 };
    const view = fitView(cropped, STAGE);
    expect(view.scale).toBeCloseTo(0.5, 6);
    close(toImage(view, cropped, { x: view.x, y: view.y }), { x: 1000, y: 500 });
    close(toScreen(view, cropped, { x: 3000, y: 1700 }), { x: view.x + 1000, y: view.y + 600 });
    for (const p of [
      { x: 12, y: 580 },
      { x: 640.5, y: 3 },
    ]) {
      close(toScreen(view, cropped, toImage(view, cropped, p)), p);
    }
  });
});

describe('pinching', () => {
  it('scales by how far the fingers spread, about the point between them', () => {
    const view = actualSize(fitView(PHOTO, STAGE), PHOTO, STAGE);
    const before: [{ x: number; y: number }, { x: number; y: number }] = [
      { x: 400, y: 300 },
      { x: 600, y: 300 },
    ];
    const after: [{ x: number; y: number }, { x: number; y: number }] = [
      { x: 300, y: 300 },
      { x: 700, y: 300 },
    ];
    const held = toImage(view, WHOLE, { x: 500, y: 300 });
    const pinched = pinch(view, before, after, PHOTO, STAGE);
    expect(pinched.scale).toBeCloseTo(2, 6);
    close(toImage(pinched, WHOLE, { x: 500, y: 300 }), held);
  });

  it('pans as both fingers move together', () => {
    const view = actualSize(fitView(PHOTO, STAGE), PHOTO, STAGE);
    const pinched = pinch(
      view,
      [
        { x: 400, y: 300 },
        { x: 600, y: 300 },
      ],
      [
        { x: 430, y: 280 },
        { x: 630, y: 280 },
      ],
      PHOTO,
      STAGE,
    );
    expect(pinched.scale).toBeCloseTo(1, 6);
    expect(pinched.x).toBeCloseTo(view.x + 30, 6);
    expect(pinched.y).toBeCloseTo(view.y - 20, 6);
  });
});

describe('a stage that changes size', () => {
  const content = { width: 4096, height: 3072 };
  const before = { width: 1168, height: 568 };
  // A note appearing under the image, or a phone's keyboard, takes height from the stage.
  const after = { width: 1168, height: 540 };

  it('keeps a fitted image fitted: whole, and inside the smaller stage', () => {
    const view = resizeView(fitView(content, before), content, before, after);
    expect(view).toEqual(fitView(content, after));
    expect(content.height * view.scale).toBeLessThanOrEqual(after.height);
  });

  it('leaves a zoomed image at its zoom, moved only as far as the new edges ask', () => {
    const zoomed = zoomAt(fitView(content, before), 4, { x: 584, y: 284 }, content, before);
    const view = resizeView(zoomed, content, before, after);
    expect(view.scale).toBe(zoomed.scale);
    expect(view).toEqual(clampView(zoomed, content, after));
  });
});
