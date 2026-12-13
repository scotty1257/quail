import { describe, expect, it } from 'vitest';
import type { MapDisplay } from '../src/interaction/map';
import { fittedView, type Size, toScreen, type View } from '../web/src/map';
import { canReset, claim, DRAG_SLOP, type Gestures, type Input, PAN_STEP, START, step } from '../web/src/mapgesture';

const SIZE: Size = { width: 640, height: 360 };
const CAFES: MapDisplay = {
  kind: 'map',
  points: [
    { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee' },
    { lat: 45.5194, lon: -122.6815, label: 'Case Study Coffee' },
  ],
};
const PORTLAND = { lat: 45.5202, lon: -122.6742 };

/** Runs inputs through `step` as MapView does: each with the view as drawn after the one before. */
function drive(inputs: Input[], size: Size = SIZE, from: Gestures = START) {
  let state = from;
  const outcomes = inputs.map((input) => {
    const out = step(state, input, { view: state.moved ?? fittedView(CAFES, size), size });
    state = out.state;
    return out;
  });
  return { state, outcomes, view: state.moved ?? fittedView(CAFES, size) };
}

const down = (x: number, y: number): Input => ({ kind: 'down', pointer: 1, touch: false, button: 0, x, y });
const move = (x: number, y: number, buttons = 1): Input => ({ kind: 'move', pointer: 1, x, y, buttons });

describe('dragging the map', () => {
  it('waits for the pointer to pass the slop, then follows it', () => {
    const fitted = fittedView(CAFES, SIZE);
    const stumptown = toScreen(CAFES.points[0], fitted, SIZE);
    const small = drive([down(100, 100), move(100 + DRAG_SLOP - 1, 100)]);
    expect(small.state.moved).toBeUndefined();
    expect(small.state.drag?.moving).toBe(false);
    const { state, outcomes, view } = drive([down(100, 100), move(110, 100), move(140, 75)]);
    expect(state.drag?.moving).toBe(true);
    expect(outcomes[2].handled).toBe(true);
    const after = toScreen(CAFES.points[0], view, SIZE);
    expect(after.x).toBeCloseTo(stumptown.x + 40, 4);
    expect(after.y).toBeCloseTo(stumptown.y - 25, 4);
  });

  it('ends a drag whose button came up where the drawing could not hear it, so it never sticks to the pointer', () => {
    const { state } = drive([down(100, 100), move(140, 100), move(200, 140, 0)]);
    expect(state.drag).toBeUndefined();
    const before = state.moved;
    // Moving on with no button held moves nothing.
    const after = drive([move(260, 200, 0)], SIZE, state).state;
    expect(after.moved).toEqual(before);
  });

  it('picks nothing with the click a drag ends in, and the next click picks again', () => {
    const dragged = drive([down(100, 100), move(140, 100), { kind: 'up' }, { kind: 'click', marker: 'p0' }]);
    expect(dragged.state.pinned).toBeUndefined();
    expect(dragged.state.dragged).toBe(false);
    const next = drive([down(5, 5), { kind: 'up' }, { kind: 'click', marker: 'p0' }], SIZE, dragged.state);
    expect(next.state.pinned).toBe('p0');
  });

  it('leaves touch and other buttons to the page', () => {
    const touch = drive([{ kind: 'down', pointer: 2, touch: true, button: 0, x: 1, y: 1 }]);
    expect(touch.state.drag).toBeUndefined();
    const right = drive([{ kind: 'down', pointer: 1, touch: false, button: 2, x: 1, y: 1 }]);
    expect(right.state.drag).toBeUndefined();
    // A move from another pointer is not this drag's.
    const other = drive([down(100, 100), { kind: 'move', pointer: 9, x: 200, y: 200, buttons: 1 }]);
    expect(other.state.moved).toBeUndefined();
  });
});

describe('picking a marker', () => {
  it('pins a marker on a click and unpins it on the next, and a click on the ground pins nothing', () => {
    const once = drive([{ kind: 'click', marker: 'p1' }]);
    expect(once.state.pinned).toBe('p1');
    expect(once.outcomes[0].handled).toBe(true);
    expect(drive([{ kind: 'click', marker: 'p1' }], SIZE, once.state).state.pinned).toBeUndefined();
    expect(drive([{ kind: 'click', marker: 'p0' }], SIZE, once.state).state.pinned).toBe('p0');
    expect(drive([{ kind: 'click' }], SIZE, once.state).state.pinned).toBe('p1');
  });
});

describe('two fingers', () => {
  it('spread to zoom in about the point between them, and leave the page alone once lifted', () => {
    const from = { centre: { x: 320, y: 180 }, distance: 80 };
    const fitted = fittedView(CAFES, SIZE);
    const { state, outcomes, view } = drive([
      { kind: 'fingers', pinch: from },
      { kind: 'fingers-move', pinch: { ...from, distance: 160 } },
      { kind: 'fingers-up' },
    ]);
    expect(outcomes[0].handled).toBe(true);
    expect(outcomes[1].handled).toBe(true);
    expect(view.zoom).toBeCloseTo(fitted.zoom + 1, 9);
    expect(state.pinch).toBeUndefined();
    expect(drive([{ kind: 'fingers-move', pinch: from }], SIZE, state).outcomes[0].handled).toBe(false);
  });

  it('let one finger scroll the page', () => {
    const one = drive([{ kind: 'fingers' }, { kind: 'fingers-move' }]);
    expect(one.outcomes.map((o) => o.handled)).toEqual([false, false]);
    expect(one.state.moved).toBeUndefined();
  });
});

describe('claiming a native event for the map', () => {
  /** A stand-in for a touch or wheel event: whether the browser will still let it be cancelled, and whether it was. */
  const event = (cancelable: boolean) => {
    const e = { cancelable, prevented: 0, preventDefault: () => e.prevented++ };
    return e;
  };

  it('cancels an event the map handled, so the page does not also scroll or zoom', () => {
    const pinch = drive([{ kind: 'fingers', pinch: { centre: { x: 320, y: 180 }, distance: 80 } }]).outcomes[0];
    const e = event(true);
    claim(e, pinch);
    expect(e.prevented).toBe(1);
  });

  it('leaves alone an event the browser has already begun to scroll with, and one the map did not handle', () => {
    const pinch = drive([{ kind: 'fingers', pinch: { centre: { x: 320, y: 180 }, distance: 80 } }]).outcomes[0];
    // A touchmove the browser is already scrolling with cannot be cancelled; asking only puts a warning in the console.
    const scrolling = event(false);
    claim(scrolling, pinch);
    expect(scrolling.prevented).toBe(0);
    const oneFinger = drive([{ kind: 'fingers' }]).outcomes[0];
    const e = event(true);
    claim(e, oneFinger);
    expect(e.prevented).toBe(0);
  });
});

describe('the wheel', () => {
  it('scrolls the page when no key is held: the map neither zooms nor claims it', () => {
    const { state, outcomes } = drive([{ kind: 'wheel', zoomKey: false, deltaY: -120, at: { x: 10, y: 10 } }]);
    expect(outcomes[0].handled).toBe(false);
    expect(state).toBe(START);
  });

  it('zooms about the pointer with Ctrl or ⌘ held, at most half a level a notch', () => {
    const fitted = fittedView(CAFES, SIZE);
    const { view, outcomes } = drive([{ kind: 'wheel', zoomKey: true, deltaY: -500, at: { x: 320, y: 180 } }]);
    expect(outcomes[0].handled).toBe(true);
    expect(view.zoom).toBeCloseTo(fitted.zoom + 0.5, 9);
  });
});

describe('the keys', () => {
  it('pan the map a step with each arrow', () => {
    const fitted = fittedView(CAFES, SIZE);
    const at = (view: View) => toScreen(PORTLAND, view, SIZE);
    const start = at(fitted);
    const cases: [string, number, number][] = [
      ['ArrowLeft', PAN_STEP, 0],
      ['ArrowRight', -PAN_STEP, 0],
      ['ArrowUp', 0, PAN_STEP],
      ['ArrowDown', 0, -PAN_STEP],
    ];
    for (const [key, dx, dy] of cases) {
      const { view, outcomes } = drive([{ kind: 'key', key, modified: false }]);
      expect(outcomes[0].handled, key).toBe(true);
      expect(at(view).x - start.x, key).toBeCloseTo(dx, 4);
      expect(at(view).y - start.y, key).toBeCloseTo(dy, 4);
    }
  });

  it('zoom with plus and minus, reset with 0, and hand the keyboard back with Escape', () => {
    const fitted = fittedView(CAFES, SIZE);
    const zoomedIn = drive([{ kind: 'key', key: '+', modified: false }]);
    expect(zoomedIn.view.zoom).toBe(Math.round(fitted.zoom + 1));
    expect(drive([{ kind: 'key', key: '-', modified: false }]).view.zoom).toBe(Math.round(fitted.zoom - 1));
    expect(drive([{ kind: 'key', key: '0', modified: false }], SIZE, zoomedIn.state).state.moved).toBeUndefined();
    const leave = drive([{ kind: 'key', key: 'Escape', modified: false }]);
    expect(leave.outcomes[0]).toMatchObject({ handled: true, blur: true });
    expect(leave.state).toBe(START);
  });

  it('leave a key with a modifier, and any other key, to the browser', () => {
    for (const input of [
      { kind: 'key', key: '+', modified: true },
      { kind: 'key', key: 'ArrowLeft', modified: true },
      { kind: 'key', key: 'Tab', modified: false },
      { kind: 'key', key: 'a', modified: false },
    ] as Input[]) {
      const { outcomes, state } = drive([input]);
      expect(outcomes[0].handled).toBe(false);
      expect(state).toBe(START);
    }
  });
});

describe('the fitted view and Reset', () => {
  it('refits to a new size until the owner moves the map, and then keeps their view', () => {
    const phone = { width: 358, height: 224 };
    expect(drive([], phone).view).toEqual(fittedView(CAFES, phone));
    expect(drive([], SIZE).view).toEqual(fittedView(CAFES, SIZE));
    expect(fittedView(CAFES, phone)).not.toEqual(fittedView(CAFES, SIZE));
    const moved = drive([{ kind: 'key', key: 'ArrowLeft', modified: false }]);
    expect(drive([], phone, moved.state).view).toEqual(moved.view);
  });

  it('offers Reset only once the map has moved, and Reset goes back to fitting it', () => {
    expect(canReset(START)).toBe(false);
    expect(canReset(drive([{ kind: 'click', marker: 'p0' }]).state)).toBe(false);
    const zoomed = drive([{ kind: 'zoom', levels: 1 }]);
    expect(canReset(zoomed.state)).toBe(true);
    const reset = drive([{ kind: 'reset' }], SIZE, zoomed.state);
    expect(canReset(reset.state)).toBe(false);
    expect(reset.view).toEqual(fittedView(CAFES, SIZE));
  });
});
