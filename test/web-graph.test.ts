import { describe, expect, it } from 'vitest';
import { type Curve, compileFormula, GRAPH_MAX_X, GRAPH_MAX_Y, isSpan, type Span } from '../src/interaction/graphmath';
import {
  curveDrawings,
  GRAPH_MOVES,
  type GraphView,
  graphAxes,
  graphHeight,
  graphStep,
  readingAt,
  readingBeside,
  valueText,
  viewWords,
  xAt,
  yOn,
} from '../web/src/graph';
import type { Size } from '../web/src/map';
import { type Gestures, type Input, PAN_STEP, START } from '../web/src/mapgesture';

const SIZE = { width: 640, height: 320 };
const VIEW: GraphView = { x: [-5, 5], y: [-2, 2] };
const at = (text: string) => compileFormula(text).at;
const curvePath = (curve: Curve, view: GraphView, size: Size) => curveDrawings([curve], view, size)[0].line;
const close = (got: Span, want: Span) => got.forEach((v, i) => void expect(v).toBeCloseTo(want[i], 9));
/** Every number in a path. */
const numbers = (d: string) => (d.match(/-?[\d.]+(?:e[+-]?\d+)?|NaN|Infinity/g) ?? []).map(Number);

/** Runs inputs as the card does: each with the view as drawn after the one before. */
function drive(inputs: Input[], from: GraphView = VIEW) {
  let state: Gestures<GraphView> = START;
  const handled = inputs.map((input) => {
    const out = graphStep(state, input, { view: state.moved ?? from, size: SIZE });
    state = out.state;
    return out.handled;
  });
  return { state, handled, view: state.moved ?? from };
}

describe('moving a graph', () => {
  it('follows a drag, so what was under the pointer stays there', () => {
    const { view } = drive([
      { kind: 'down', pointer: 1, touch: false, button: 0, x: 100, y: 100 },
      { kind: 'move', pointer: 1, x: 164, y: 180, buttons: 1 },
    ]);
    close(view.x, [-6, 4]);
    close(view.y, [-1, 3]);
  });

  it('leaves a plain wheel and one finger to the page, and zooms about the pointer with Ctrl or ⌘', () => {
    const wheel = (zoomKey: boolean): Input => ({ kind: 'wheel', zoomKey, deltaY: -50, at: { x: 480, y: 80 } });
    expect(drive([wheel(false)])).toMatchObject({ handled: [false], view: VIEW });
    expect(drive([{ kind: 'down', pointer: 1, touch: true, button: 0, x: 1, y: 1 }]).state.drag).toBeUndefined();
    const { handled, view } = drive([wheel(true)]);
    expect(handled).toEqual([true]);
    expect(xAt(480, view, SIZE)).toBeCloseTo(2.5, 9);
    expect(yOn(view, SIZE)(1)).toBeCloseTo(80, 6);
    expect(view.x[1] - view.x[0]).toBeCloseTo(10 / Math.SQRT2, 9);
  });

  it('follows two fingers: apart zooms in and together they move it', () => {
    const fingers = (x: number, distance: number) => ({ centre: { x, y: 160 }, distance });
    const { view } = drive([
      { kind: 'fingers', pinch: fingers(320, 100) },
      { kind: 'fingers-move', pinch: fingers(384, 200) },
    ]);
    close(view.x, [-3, 2]);
    close(view.y, [-1, 1]);
  });

  it('moves and zooms by the keys, and 0 takes it back', () => {
    const key = (k: string): Input => ({ kind: 'key', key: k, modified: false });
    close(drive([key('ArrowRight')]).view.x, [-5 + (PAN_STEP * 10) / 640, 5 + (PAN_STEP * 10) / 640]);
    close(drive([key('ArrowUp')]).view.y, [-2 + (PAN_STEP * 4) / 320, 2 + (PAN_STEP * 4) / 320]);
    close(drive([key('+')]).view.x, [-2.5, 2.5]);
    close(drive([key('-')]).view.y, [-4, 4]);
    expect(drive([key('+'), key('ArrowLeft'), key('0')]).state.moved).toBeUndefined();
  });

  it('stops at the last view that can be drawn, however far it is zoomed or dragged', () => {
    for (const from of [
      VIEW,
      { x: [999_990, 1e6], y: [3, 3.5] } as GraphView,
      { x: [1, 1.1], y: [0, 1e99] } as GraphView,
    ])
      for (const levels of [1, -1]) {
        let view = from;
        let steps = 0;
        for (let next = GRAPH_MOVES.press(view, levels, SIZE); next; next = GRAPH_MOVES.press(view, levels, SIZE)) {
          view = next;
          expect(isSpan(view.x, GRAPH_MAX_X) && isSpan(view.y, GRAPH_MAX_Y)).toBe(true);
          if (++steps > 1000) throw new Error('it never stops');
        }
        const far = drive([{ kind: 'zoom', levels }], view);
        expect(far).toMatchObject({ handled: [true], view });
        expect(far.state.moved).toBeUndefined();
      }
    const drag = (x: number): Input => ({ kind: 'move', pointer: 1, x, y: 0, buttons: 1 });
    const edge: GraphView = { x: [999_980, 999_990], y: [0, 1] };
    const { view } = drive(
      [{ kind: 'down', pointer: 1, touch: false, button: 0, x: 0, y: 0 }, drag(-320), drag(-9000)],
      edge,
    );
    close(view.x, [999_985, 999_995]);
  });
});

describe('zooming out near the furthest x', () => {
  it.each<[Span]>([[[0, GRAPH_MAX_X]], [[GRAPH_MAX_X - 1000, GRAPH_MAX_X]], [[-600_000, 600_000]]])(
    'moves or trims the view from %j, and stops when all of it is shown',
    (x) => {
      let view: GraphView = { x, y: [-2, 2] };
      for (let presses = 0; presses < 40; presses++) {
        const wider = GRAPH_MOVES.press(view, -1, SIZE);
        if (!wider) break;
        expect(isSpan(wider.x, GRAPH_MAX_X)).toBe(true);
        expect(wider.x[1] - wider.x[0]).toBeGreaterThan(view.x[1] - view.x[0]);
        view = wider;
      }
      expect(view.x).toEqual([-GRAPH_MAX_X, GRAPH_MAX_X]);
      expect(GRAPH_MOVES.press(view, -1, SIZE)).toBeUndefined();
      expect(GRAPH_MOVES.press(view, 1, SIZE)).toBeDefined();
    },
  );
});

describe('a curve on the page', () => {
  it('goes through its points and covers the width', () => {
    const d = curvePath(at('x/5*2'), VIEW, SIZE);
    expect(d).toMatch(/^M0 320L/);
    expect(d).toMatch(/L640 0$/);
    expect(d.match(/M/g)).toHaveLength(1);
  });

  it('is parted at a pole and never leaves the drawing by more than its own width', () => {
    for (const formula of ['1/x', 'tan(x)', '1/x^2', 'exp(x^2)', 'x^99']) {
      const d = curvePath(at(formula), VIEW, SIZE);
      const ys = numbers(d).filter((_, i) => i % 2);
      expect(Math.min(...ys), formula).toBeGreaterThanOrEqual(-4);
      expect(Math.max(...ys), formula).toBeLessThanOrEqual(324);
    }
    expect(curvePath(at('1/x'), VIEW, SIZE).match(/M/g)).toHaveLength(2);
  });

  it('keeps a steep line’s slope where it is cut off', () => {
    const xs = numbers(curvePath(at('1000x'), VIEW, SIZE)).filter((_, i) => i % 2 === 0);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(1);
  });

  it('is nothing where the curve is out of sight or has no value', () => {
    expect(curvePath(at('x+100'), VIEW, SIZE)).toBe('');
    expect(curvePath(at('sqrt(-1-x^2)'), VIEW, SIZE)).toBe('');
  });

  it('is finite and bounded at every zoom', () => {
    for (const formula of ['tan(x)', '1/x', 'x^2/4', 'sin(1/x)', 'floor(x)', 'exp(exp(x))'])
      for (const levels of [1, -1]) {
        let view: GraphView | undefined = VIEW;
        const curve = at(formula);
        for (let i = 0; view && i < 400; i++) {
          if (i % 7 === 0 || !GRAPH_MOVES.press(view, levels, SIZE)) {
            const d = curvePath(curve, view, SIZE);
            expect(numbers(d).every(Number.isFinite), `${formula} ${view.x}`).toBe(true);
            expect(d.length).toBeLessThan(100_000);
          }
          view = GRAPH_MOVES.press(view, levels, SIZE);
        }
      }
  });

  it('draws a value that stands alone as a dot, in view only', () => {
    const [{ line, dots }] = curveDrawings([at('x!')], { x: [-1, 4], y: [-1, 7] }, SIZE);
    expect(line).toBe('');
    expect(dots).toBe('M128 240h0M256 240h0M384 200h0M512 40h0');
    expect(curveDrawings([at('x!')], VIEW, SIZE)[0].dots.match(/M/g)).toHaveLength(3);
    expect(curveDrawings([at('1/x')], VIEW, SIZE)[0].dots).toBe('');
  });

  it('works out four curves that break everywhere in no more points than a page can take in a redraw', () => {
    let asked = 0;
    const curves = [1000, 1001, 1002, 1003].map((n) => {
      const curve = at(`tan(${n}x)`);
      return (x: number) => {
        asked += 1;
        return curve(x);
      };
    });
    curveDrawings(curves, { x: [-1e6, 1e6], y: [-2, 2] }, { width: 1200, height: 360 });
    expect(asked).toBeLessThan(150_000);
  });
});

describe('the axes of a graph', () => {
  const texts = (view: GraphView, size = SIZE) => graphAxes(view, size).labels.map((label) => label.text);

  it('stand where x and y are 0, with a line for each number and one 0 between them', () => {
    const { zero, grid, labels } = graphAxes(VIEW, SIZE);
    expect(zero).toEqual({ x: 320, y: 160 });
    expect(grid.x).toContain(320);
    expect(labels.filter((label) => label.text === '0')).toHaveLength(1);
    expect(texts(VIEW)).toEqual(expect.arrayContaining(['-4', '2', '-1', '1']));
  });

  it('keep their numbers at the edge when 0 is out of sight', () => {
    const { zero, labels } = graphAxes({ x: [10, 20], y: [100, 200] }, SIZE);
    expect(zero).toEqual({ x: undefined, y: undefined });
    const across = labels.filter((label) => label.anchor === 'middle');
    expect(across.length).toBeGreaterThan(3);
    for (const label of across) expect(label.y).toBeGreaterThan(300);
    for (const label of labels.filter((l) => l.anchor !== 'middle')) expect(label.x).toBeLessThan(10);
  });

  it('are never struck through by their own line, wherever it stands', () => {
    for (let top = 0; top <= 4; top += 0.01) {
      const { zero, labels } = graphAxes({ x: [-5, 5], y: [top - 4, top] }, SIZE);
      for (const { text, y } of labels.filter((label) => label.axis === 'x'))
        if (zero.y !== undefined)
          expect(zero.y <= y - 9 || zero.y >= y + 2, `${text} at ${y}, 0 at ${zero.y}`).toBe(true);
    }
  });

  it('stand under the line of a curve that only rises from 0, as x^2 is fitted, clear of the curve', () => {
    const { labels } = graphAxes({ x: [-5, 5], y: [-1.25, 26.25] }, { width: 640, height: 333 });
    const axisY = (26.25 / 27.5) * 333;
    for (const { y } of labels.filter((label) => label.axis === 'x')) expect(y).toBeGreaterThan(axisY);
  });

  it('have numbers that all differ, stay on the drawing and never touch, at any zoom and width', () => {
    const starts: GraphView[] = [VIEW, { x: [3, 4], y: [-7, 90] }, { x: [123_456, 123_457], y: [1e9, 1e9 + 50] }];
    for (const width of [300, 640, 1100])
      for (const from of starts)
        for (const levels of [1, -1]) {
          const size = { width, height: graphHeight(width) };
          let view: GraphView | undefined = from;
          for (let i = 0; view && i < 400; i++) {
            const { labels, grid } = graphAxes(view, size);
            const across = labels.filter((l) => l.axis === 'x').map((l) => l.text);
            const down = labels.filter((l) => l.axis === 'y').map((l) => l.text);
            for (const row of [across, down]) expect(new Set(row).size, row.join()).toBe(row.length);
            expect(across.length + down.length).toBeGreaterThan(0);
            expect(grid.x.length + grid.y.length).toBeLessThan(60);
            for (const a of labels) {
              expect(a.left).toBeGreaterThanOrEqual(0);
              expect(a.left + a.width).toBeLessThanOrEqual(width);
              for (const b of labels)
                if (a !== b && Math.abs(a.y - b.y) < 12)
                  expect(a.left + a.width <= b.left || b.left + b.width <= a.left, `${a.text} ${b.text}`).toBe(true);
            }
            view = GRAPH_MOVES.press(view, levels, size);
          }
        }
  });

  it('are as tall as the card is wide, within reason', () => {
    expect([300, 640, 2000].map(graphHeight)).toEqual([220, 333, 360]);
  });
});

describe('reading a graph', () => {
  it('takes a round x under the pointer, as fine as a pixel', () => {
    expect(readingAt(320, VIEW, SIZE)).toBe(0);
    expect(readingAt(421, VIEW, SIZE)).toBe(1.58);
    expect(readingAt(9999, VIEW, SIZE)).toBe(5);
    expect(readingAt(-5, { x: [1, 1 + 2e-9], y: [0, 1] }, SIZE)).toBe(1);
  });

  it('goes by round steps with the keys, from the middle, and no further than the edges', () => {
    expect(readingBeside(undefined, 1, VIEW, SIZE)).toBe(0);
    expect(readingBeside(0, 1, VIEW, SIZE)).toBe(0.1);
    expect(readingBeside(0.2, 1, VIEW, SIZE)).toBe(0.3);
    expect(readingBeside(1.58, -1, VIEW, SIZE)).toBe(1.5);
    expect(readingBeside(5, 1, VIEW, SIZE)).toBe(5);
    expect(readingBeside(-5, -1, VIEW, SIZE)).toBe(-5);
  });

  it('reads a round x at the very edges of a view that was moved', () => {
    const size = { width: 720, height: 360 };
    const moved: GraphView = { x: [-8.222222222222221, 11.777777777777779], y: [-2, 2] };
    expect(readingAt(0, moved, size)).toBe(-8.22);
    expect(readingAt(720, moved, size)).toBe(11.77);
    let x: number | undefined;
    for (let i = 0; i < 300; i++) x = readingBeside(x, -1, moved, size);
    expect(x).toBe(-8.2);
  });

  it('writes a value short, and says where there is none', () => {
    const y: Span = [-2, 2];
    expect(valueText(1 / 3, y)).toBe('0.333333');
    expect(valueText(2, y)).toBe('2');
    expect(valueText(1.2e-16, y)).toBe('0');
    expect(valueText(123456789, y)).toBe('1.23457e8');
    expect(valueText(0.00001234, [0, 0.0001])).toBe('1.234e-5');
    expect(valueText(1000.00012, [1000, 1000.001])).toBe('1000.00012');
    expect(valueText(Number.NaN, y)).toBe('no value');
  });

  it('says what is in view', () => {
    expect(viewWords(VIEW)).toBe('x from -5 to 5, y from -2 to 2');
    expect(viewWords({ x: [-1 / 3, 10 / 3], y: [0, 2e6] })).toBe('x from -0.3333 to 3.3333, y from 0 to 2000000');
  });
});
