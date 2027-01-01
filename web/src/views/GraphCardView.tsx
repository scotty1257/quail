import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import {
  Fragment,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { GraphCard } from '../../../src/interaction/card';
import { compileFormula, type Formula } from '../../../src/interaction/graphmath';
import { graphSentences } from '../../../src/interaction/graphwords';
import { LINE_DASHES } from '../chart';
import {
  type AxisLabel,
  curveDrawings,
  GRAPH_MOVES,
  type GraphAxes,
  type GraphView,
  graphAxes,
  graphHeight,
  graphStep,
  readingAt,
  readingBeside,
  valueText,
  viewWords,
  xOn,
  yOn,
} from '../graph';
import { Minus, Plus, Restart } from '../icons';
import { type Size, tenth } from '../map';
import { canReset, type Input } from '../mapgesture';
import { dragHandlers, useGestures, useNativeGestures } from '../usegestures';
import { useWidth } from '../usewidth';
import { Expression } from './CalcCardView';
import { CardFrame, type CardSlot, LIST_ROLE } from './CardFrame';
import { useTipPlace } from './LineChart';
import { Decoration } from './MapView';

/** What the drawing's keys do, read to a screen reader as its description. */
const GRAPH_KEYS =
  'Arrow keys move the graph, plus and minus zoom, and 0 resets it. Shift with the left or right arrow reads the ' +
  'values at an x. Escape puts the values away, then leaves the graph.';

/** A curve's line: its colour and its dashes both say which it is, here, in the legend and beside its value. */
function CurveLine({ curve, d }: { curve: number; d: string }): ReactNode {
  return <path className="card-graph-curve" data-curve={curve} d={d} strokeDasharray={LINE_DASHES[curve]} />;
}

function Swatch({ curve }: { curve: number }): ReactNode {
  return (
    <svg className="card-graph-swatch" viewBox="0 0 28 12" aria-hidden="true">
      <CurveLine curve={curve} d="M1 6H27" />
    </svg>
  );
}

/** The formulas, typeset, each beside its line. */
function Legend({ formulas }: { formulas: Formula[] }): ReactNode {
  return (
    <ul className="card-graph-key" role={LIST_ROLE}>
      {formulas.map((formula, i) => (
        <li key={i} className="card-graph-formula">
          <Swatch curve={i} />
          <Expression tex={formula.tex} />
        </li>
      ))}
    </ul>
  );
}

/** The grid, and the two axes while they are in view. */
function Grid({ axes: { grid, zero }, size }: { axes: GraphAxes; size: Size }): ReactNode {
  const down = (x: number) => <path key={`x${x}`} d={`M${tenth(x)} 0V${size.height}`} />;
  const across = (y: number) => <path key={`y${y}`} d={`M0 ${tenth(y)}H${size.width}`} />;
  return (
    <>
      <g className="card-graph-grid">
        {grid.x.map(down)}
        {grid.y.map(across)}
      </g>
      <g className="card-graph-axes">
        {zero.x !== undefined && down(zero.x)}
        {zero.y !== undefined && across(zero.y)}
      </g>
    </>
  );
}

/** The axes' numbers, or the halos that keep them clear of the grid. */
function Numbers({ labels, className }: { labels: AxisLabel[]; className: string }): ReactNode {
  return labels.map(({ axis, text, x, y, anchor }) => (
    <text key={axis + text} className={className} x={tenth(x)} y={tenth(y)} textAnchor={anchor}>
      {text}
    </text>
  ));
}

/** The line at the x being read, `x` from the left, with a dot on each curve that is in view there. */
function Crosshair({ x, values, view, size }: { x: number; values: number[]; view: GraphView; size: Size }): ReactNode {
  const top = yOn(view, size);
  return (
    <>
      <path className="card-graph-crosshair" d={`M${x} 0V${size.height}`} />
      {values.map(
        (value, i) =>
          value >= view.y[0] &&
          value <= view.y[1] && (
            <circle key={i} className="card-graph-dot" data-curve={i} cx={x} cy={tenth(top(value))} r={4.5} />
          ),
      )}
    </>
  );
}

/** What the last key or button did, for a screen reader: moved the view, or read values. A pointer says nothing. */
type Said = 'view' | 'values' | undefined;

/**
 * The curves on a grid, which pans and zooms as a map does (mapgesture.ts): a drag, the arrow keys, two fingers, the
 * wheel with Ctrl or ⌘ held, and its buttons and keys. A plain wheel and one finger up or down scroll the page. The
 * pointer, one finger sideways, or Shift with an arrow key read each curve's value at an x. Every view is worked out
 * from the formulas again, so there is no end of data to run off.
 */
function Graph({ card, formulas }: { card: GraphCard; formulas: Formula[] }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const drawing = useRef<SVGSVGElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const keysId = useId();
  const width = useWidth(box);
  const size = useMemo(() => ({ width, height: graphHeight(width) }), [width]);
  const { state, view, send } = useGestures(graphStep, card, size);
  useNativeGestures(drawing, send);
  const [picked, setPicked] = useState<number>();
  const [said, setSaid] = useState<Said>();

  const curves = useMemo(
    () =>
      curveDrawings(
        formulas.map(({ at }) => at),
        view,
        size,
      ),
    [formulas, view, size],
  );
  const axes = useMemo(() => graphAxes(view, size), [view, size]);
  // A drag or a pinch moves the curves under the pointer, and what it is at then is not what anyone asks.
  const isMoving = state.drag?.moving || state.pinch !== undefined;
  const isInView = picked !== undefined && picked >= view.x[0] && picked <= view.x[1];
  const reading = isInView && !isMoving ? picked : undefined;
  const crosshair = reading === undefined ? null : tenth(xOn(view, size)(reading));
  const values = reading === undefined ? [] : formulas.map(({ at }) => at(reading));
  useTipPlace(tip, crosshair, width, true);

  const move = (input: Input) => {
    setSaid('view');
    send(input);
  };
  const read = (event: PointerEvent<SVGSVGElement>) => {
    setSaid(undefined);
    setPicked(readingAt(event.clientX - event.currentTarget.getBoundingClientRect().left, view, size));
  };
  const putAway = () => setPicked(undefined);
  const drag = dragHandlers(state, send);

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    const modified = event.ctrlKey || event.metaKey || event.altKey;
    const way = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : undefined;
    if (event.shiftKey && !modified && way) {
      event.preventDefault();
      setSaid('values');
      setPicked(readingBeside(reading, way, view, size));
      return;
    }
    if (event.key === 'Escape' && reading !== undefined) {
      event.preventDefault();
      setSaid(undefined);
      putAway();
      return;
    }
    const out = send({ kind: 'key', key: event.key, modified });
    if (!out.handled) return;
    event.preventDefault();
    setSaid(out.blur ? undefined : 'view');
    if (out.blur) event.currentTarget.blur();
  };

  const spoken = () => {
    if (said === 'view') return viewWords(view);
    if (said !== 'values' || reading === undefined) return '';
    return `x = ${reading}: ${formulas.map(({ text }, i) => `${text} is ${valueText(values[i], view.y)}`).join(', ')}`;
  };

  return (
    <div>
      <div className="card-graph-head">
        <Legend formulas={formulas} />
        <div className="card-graph-tools">
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom in"
            tooltip="Zoom in"
            isDisabled={!GRAPH_MOVES.press(view, 1, size)}
            icon={<Icon icon={Plus} />}
            onClick={() => move({ kind: 'zoom', levels: 1 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom out"
            tooltip="Zoom out"
            isDisabled={!GRAPH_MOVES.press(view, -1, size)}
            icon={<Icon icon={Minus} />}
            onClick={() => move({ kind: 'zoom', levels: -1 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Reset view"
            tooltip="Reset view"
            isDisabled={!canReset(state)}
            icon={<Icon icon={Restart} />}
            onClick={() => move({ kind: 'reset' })}
          />
        </div>
      </div>
      <div className="card-graph-box" ref={box}>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset cannot hold a drawing; keys move the group. */}
        <svg
          className="card-graph-view"
          role="group"
          aria-label="Graph drawing"
          aria-describedby={keysId}
          ref={drawing}
          height={size.height}
          viewBox={`0 0 ${size.width} ${size.height}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the drawing takes focus so the arrow keys can move it.
          tabIndex={0}
          // Escape here puts the values away or hands the keyboard back; it does not stop the turn (escape.ts).
          data-keeps-escape=""
          data-dragging={state.drag?.moving ? '' : undefined}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => {
            drag.onPointerDown(event);
            read(event);
          }}
          onPointerMove={(event) => {
            if (drag.onPointerMove(event).state.drag?.moving || state.pinch) putAway();
            else read(event);
          }}
          onPointerUp={drag.onPointerUp}
          onPointerCancel={() => {
            // The page took the finger to scroll with, so it was not asking for values.
            drag.onPointerCancel();
            putAway();
          }}
          // A finger leaves as it lifts, and only then can the values under it be read.
          onPointerLeave={(event) => event.pointerType !== 'touch' && putAway()}
          onBlur={putAway}
        >
          <Decoration>
            <Grid axes={axes} size={size} />
            {/* Over a curve a halo would look like a gap in it, and a gap is where a curve has no value. */}
            <Numbers labels={axes.labels} className="card-graph-halo" />
            {curves.map(({ line, dots }, i) => (
              <Fragment key={i}>
                <CurveLine curve={i} d={line} />
                {dots && <path className="card-graph-points" data-curve={i} d={dots} />}
              </Fragment>
            ))}
            <Numbers labels={axes.labels} className="card-graph-number" />
            {crosshair !== null && <Crosshair x={crosshair} values={values} view={view} size={size} />}
          </Decoration>
        </svg>
        {reading !== undefined && (
          <div ref={tip} className="finance-tip card-graph-tip" aria-hidden="true">
            <b className="card-graph-at">x = {reading}</b>
            {formulas.map(({ text }, i) => (
              <span key={i} className="card-graph-value">
                <Swatch curve={i} />
                <span className="card-graph-name">{text}</span>
                <b className="card-graph-figure">{valueText(values[i], view.y)}</b>
              </span>
            ))}
          </div>
        )}
      </div>
      <span id={keysId} hidden>
        {GRAPH_KEYS}
      </span>
      <p className="sr-only" role="status">
        {spoken()}
      </p>
    </div>
  );
}

/** Formulas in x drawn on shared axes, under a legend; to a screen reader, sentences on what each curve does. */
export function GraphCardView({ card, slot }: { card: GraphCard; slot: CardSlot }): ReactNode {
  const formulas = useMemo(() => card.formulas.map(compileFormula), [card]);
  const sentences = useMemo(() => graphSentences(formulas, card.x, card.y), [formulas, card]);
  return (
    <CardFrame name={`Graph of ${formulas.map((formula) => formula.text).join('; ')}`} slot={slot}>
      <p className="sr-only">{sentences.join(' ')}</p>
      <Graph card={card} formulas={formulas} />
    </CardFrame>
  );
}
