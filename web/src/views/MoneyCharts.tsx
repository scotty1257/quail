import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { addMonths, daysIn } from '../../../src/money/dates';
import type { Portfolio } from '../../../src/money/types';
import { xOf, yOn } from '../chart';
import { WarningTriangle } from '../icons';
import {
  type Axis,
  axisOf,
  axisRoom,
  type BarRow,
  calendarCells,
  cashFlowBars,
  type DayValue,
  dayReadout,
  dayText,
  holdingShares,
  isKnown,
  lineRuns,
  meter,
  money,
  monthName,
  monthShort,
  monthTicks,
  monthTitle,
  movedMark,
  type NetWorthRange,
  percentText,
  placesByDay,
  type Shown,
  type StatId,
  smoothPath,
  sparkOf,
  statText,
  summaryOf,
  type tableOf,
  WIDGET_NAMES,
} from '../money';
import { type ChartInsets, LineChart, type Plot } from './LineChart';

/*
 * The Money page's charts: what each draws and what its readout says. The figures and shapes are worked out in
 * ../money.ts. Every chart is one stop for the keyboard, whose arrows move its readout, except the bars that open
 * something, which are buttons.
 */

/** The room around a chart with an axis on its left and names below. */
const axisInsets = (axis: Axis): ChartInsets => ({ top: 10, right: 8, bottom: 26, left: axisRoom(axis) });

/** The end of a line's dot, and the crosshair's. */
const DOT = 4.5;
const BAR_CORNER = 4;

/** An axis's rules and amounts, left of the plot. */
function AxisRules({ axis, plot }: { axis: Axis; plot: Plot }): ReactNode {
  const y = yOn(axis, plot.h);
  return axis.ticks.map(({ cents, label }) => (
    <g key={cents}>
      <line className="money-rule" x1={0} x2={plot.w} y1={y(cents)} y2={y(cents)} />
      <text x={-10} y={y(cents) + 4} textAnchor="end">
        {label}
      </text>
    </g>
  ));
}

/** Names under a plot at shares of its width. One at the very start is written from there, so it is not cut off. */
function NamesBelow({ names, plot }: { names: readonly { share: number; label: string }[]; plot: Plot }): ReactNode {
  const HALF_NAME = 14;
  return names.map(({ share, label }) => {
    const x = share * plot.w;
    const anchor = x < HALF_NAME ? 'start' : x > plot.w - HALF_NAME ? 'end' : 'middle';
    return (
      <text key={share} x={x} y={plot.h + 20} textAnchor={anchor}>
        {label}
      </text>
    );
  });
}

/** The crosshair at the point it is on, and a dot on each line there. */
function Crosshair({ x, dots, plot }: { x: number; dots: readonly DotAt[]; plot: Plot }): ReactNode {
  return (
    <>
      <path className="finance-crosshair" d={`M${x} 0V${plot.h}`} />
      {dots.map((dot) => (
        <circle key={dot.kind} className="money-dot" data-kind={dot.kind} cx={x} cy={dot.y} r={DOT} />
      ))}
    </>
  );
}

interface DotAt {
  kind: 'now' | 'before';
  y: number;
}

/** A smooth line over a fill that fades out towards the axis. */
function FadingLine({ points, plot }: { points: { x: number; y: number }[]; plot: Plot }): ReactNode {
  const fade = useId();
  const line = smoothPath(points);
  const [first, last] = [points[0], points[points.length - 1]];
  return (
    <>
      <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
        <stop className="money-fade-from" offset="0" />
        <stop className="money-fade-to" offset="1" />
      </linearGradient>
      {points.length > 1 && (
        <path d={`${line}L${last.x} ${plot.h}L${first.x} ${plot.h}Z`} fill={`url(#${fade})`} stroke="none" />
      )}
      <path className="money-line" d={line} />
    </>
  );
}

/** What the readout by a mark says: a title, then a line for each thing it has to say. */
function Readout({ title, lines }: { title: string; lines: readonly string[] }): ReactNode {
  return (
    <>
      <b className="money-tip-title">{title}</b>
      {lines.map((line) => (
        <span key={line} className="money-tip-line">
          {line}
        </span>
      ))}
    </>
  );
}

const spoken = (title: string, lines: readonly string[]) => `${title}: ${lines.join(', ')}`;

/**
 * A value by day, such as net worth, through `points`, one or more, thinned from `known`, which has every known day.
 */
export function NetWorthChart({
  label = 'Net worth over time',
  points,
  known,
  range,
  currency,
}: {
  label?: string;
  points: DayValue[];
  known: DayValue[];
  range: NetWorthRange;
  currency: string;
}): ReactNode {
  const axis = axisOf(
    points.map((p) => p.cents),
    currency,
  );
  const places = placesByDay(points.map((p) => p.on));
  const placeOf = new Map(points.map((p, i) => [p.on, places[i]]));
  const runs = lineRuns(points, known, range);
  const line = (i: number): [string, string[]] => [dayText(points[i].on), [money(points[i].cents, currency)]];
  return (
    <LineChart
      label={label}
      count={points.length}
      height={260}
      insets={axisInsets(axis)}
      places={places}
      tipBeside
      said={(i) => spoken(...line(i))}
      tip={(i) => <Readout title={line(i)[0]} lines={line(i)[1]} />}
    >
      {(plot) => {
        const y = yOn(axis, plot.h);
        const at = (p: DayValue) => ({ x: (placeOf.get(p.on) ?? 0) * plot.w, y: y(p.cents) });
        const last = at(points[points.length - 1]);
        const names = points.length > 1 ? monthTicks(points[0].on, points[points.length - 1].on, plot.w / 56) : [];
        return (
          <>
            <AxisRules axis={axis} plot={plot} />
            <NamesBelow names={names} plot={plot} />
            {runs.map((run) => (
              <FadingLine key={run[0].on} points={run.map(at)} plot={plot} />
            ))}
            <circle className="money-dot" data-kind="now" cx={last.x} cy={last.y} r={DOT} />
            {plot.at !== null && (
              <Crosshair
                x={places[plot.at] * plot.w}
                dots={[{ kind: 'now', y: y(points[plot.at].cents) }]}
                plot={plot}
              />
            )}
          </>
        );
      }}
    </LineChart>
  );
}

/** The whole months of a tile, small and without an axis. Nothing with fewer than two to join. */
export function Spark({ id, o }: { id: StatId; o: Shown }): ReactNode {
  const months = sparkOf(id, o);
  const values = months.flatMap((m) => (m.value === undefined ? [] : [m.value]));
  if (values.length < 2) return null;
  const [lo, hi] = [Math.min(...values), Math.max(...values)];
  const y = (h: number) => (lo === hi ? () => h / 2 : yOn({ lo, hi }, h));
  const line = (i: number): [string, string[]] => [
    monthTitle(months[i].month),
    [statText(id, months[i].value, o.currency)],
  ];
  /** The stretches of months that have a value: one without income has no rate. */
  const runs: number[][] = [];
  months.forEach((m, i) => {
    if (m.value === undefined) return;
    if (i === 0 || months[i - 1].value === undefined) runs.push([]);
    runs.at(-1)?.push(i);
  });
  return (
    <LineChart
      label={`${WIDGET_NAMES[id]} by month`}
      count={months.length}
      height={44}
      insets={{ top: 6, right: 6, bottom: 6, left: 6 }}
      said={(i) => spoken(...line(i))}
      tip={(i) => <Readout title={line(i)[0]} lines={line(i)[1]} />}
      tipBeside
    >
      {({ w, h, at }) => {
        const point = (i: number) => ({ x: xOf(i, w, months.length), y: y(h)(months[i].value ?? lo) });
        const picked = at !== null && months[at].value !== undefined ? point(at) : undefined;
        return (
          <>
            {runs.map((run) => (
              <path key={run[0]} className="money-spark" d={smoothPath(run.map(point))} />
            ))}
            {picked && <circle className="money-dot" data-kind="now" cx={picked.x} cy={picked.y} r={3.5} />}
          </>
        );
      }}
    </LineChart>
  );
}

/** A bar with its far end rounded: `up` from the zero line, or down from it. */
function barPath({ x, y, w, h }: { x: number; y: number; w: number; h: number }, isUp: boolean): string {
  const r = Math.min(BAR_CORNER, h, w / 2);
  if (isUp) return `M${x} ${y + h}V${y + r}q0 ${-r} ${r} ${-r}H${x + w - r}q${r} 0 ${r} ${r}V${y + h}Z`;
  return `M${x} ${y}V${y + h - r}q0 ${r} ${r} ${r}H${x + w - r}q${r} 0 ${r} ${-r}V${y}Z`;
}

/** Twelve months of money in, above one zero line, and out, below it. */
export function CashFlowChart({ o }: { o: Shown }): ReactNode {
  const { months, currency } = o;
  const values = months.flatMap((m) => [Math.max(0, m.in), Math.min(0, -m.out)]);
  const axis = axisOf(values, currency, { fromZero: true, unsigned: true, lines: 4 });
  const places = months.map((_, i) => (i + 0.5) / months.length);
  const line = (i: number): [string, string[]] => {
    const m = months[i];
    if (!isKnown(o, m.month)) return [monthTitle(m.month), ['Not known']];
    const [ins, outs, left] = [m.in, m.out, m.in - m.out].map((cents) => money(cents, currency));
    return [monthTitle(m.month), [`In ${ins}`, `Out ${outs}`, `Left over ${left}`]];
  };
  return (
    <LineChart
      label="Money in and out by month"
      count={months.length}
      height={220}
      insets={axisInsets(axis)}
      places={places}
      tipBeside
      said={(i) => spoken(...line(i))}
      tip={(i) => <Readout title={line(i)[0]} lines={line(i)[1]} />}
    >
      {(plot) => {
        const { ins, outs, zero } = cashFlowBars(months, plot.w, plot.h, axis);
        const column = plot.w / months.length;
        // A phone's columns have room for a letter.
        const isTight = column < 30;
        const names = months.map((m, i) => ({
          share: places[i],
          label: isTight ? monthShort(m.month).slice(0, 1) : monthShort(m.month),
        }));
        return (
          <>
            {plot.at !== null && (
              <rect className="money-column" x={column * plot.at} y={0} width={column} height={plot.h} />
            )}
            <AxisRules axis={axis} plot={plot} />
            {months.map((m, i) => (
              <g key={m.month}>
                {ins[i].h > 0 && <path className="money-bar" data-series="in" d={barPath(ins[i], true)} />}
                {outs[i].h > 0 && <path className="money-bar" data-series="out" d={barPath(outs[i], false)} />}
              </g>
            ))}
            <path className="finance-zero" d={`M0 ${zero}H${plot.w}`} />
            {names.map((name, i) => (
              <text key={months[i].month} x={name.share * plot.w} y={plot.h + 20} textAnchor="middle">
                {name.label}
              </text>
            ))}
          </>
        );
      }}
    </LineChart>
  );
}

/** The month's running total over the one before it, day by day. The month before is left out when it is not known. */
export function PaceChart({ o }: { o: Shown }): ReactNode {
  const { now, before } = o.pace;
  const previous = addMonths(o.month, -1);
  const count = Math.max(daysIn(o.month), before.length);
  const axis = axisOf([...now, ...before], o.currency, { fromZero: true });
  const line = (i: number): [string, string[]] => [
    `Day ${i + 1}`,
    [
      `${monthName(o.month)} ${i < now.length ? money(now[i], o.currency) : i < daysIn(o.month) ? 'not yet' : 'has no such day'}`,
      ...(i < before.length ? [`${monthName(previous)} ${money(before[i], o.currency)}`] : []),
    ],
  ];
  return (
    <LineChart
      label="Running total of spending"
      count={count}
      height={220}
      insets={axisInsets(axis)}
      tipBeside
      said={(i) => spoken(...line(i))}
      tip={(i) => <Readout title={line(i)[0]} lines={line(i)[1]} />}
    >
      {(plot) => {
        const y = yOn(axis, plot.h);
        const points = (values: number[]) => values.map((cents, i) => ({ x: xOf(i, plot.w, count), y: y(cents) }));
        const [current, earlier] = [points(now), points(before)];
        const last = current.at(-1);
        const names = [1, 10, 20, 30]
          .filter((day) => day <= count)
          .map((day) => ({ share: (day - 1) / (count - 1), label: String(day) }));
        const dots: DotAt[] =
          plot.at === null
            ? []
            : [
                ...(earlier[plot.at] ? [{ kind: 'before' as const, y: earlier[plot.at].y }] : []),
                ...(current[plot.at] ? [{ kind: 'now' as const, y: current[plot.at].y }] : []),
              ];
        return (
          <>
            <AxisRules axis={axis} plot={plot} />
            <NamesBelow names={names} plot={plot} />
            {earlier.length > 0 && <path className="money-line" data-kind="before" d={smoothPath(earlier)} />}
            {current.length > 0 && <FadingLine points={current} plot={plot} />}
            {last && <circle className="money-dot" data-kind="now" cx={last.x} cy={last.y} r={DOT} />}
            {plot.at !== null && <Crosshair x={xOf(plot.at, plot.w, count)} dots={dots} plot={plot} />}
          </>
        );
      }}
    </LineChart>
  );
}

/** What two series' colours mean, in the order they are drawn. */
export function Legend({ items }: { items: readonly { series: string; label: string }[] }): ReactNode {
  return (
    <p className="money-legend">
      {items.map(({ series, label }) => (
        <span key={series} className="money-legend-item" data-series={series}>
          {label}
        </span>
      ))}
    </p>
  );
}

// ── charts made of boxes ────────────────────────────────────────────────────

const TIP_GAP = 6;

/** Stands the readout over the mark it is about, inside the chart's width. Its size is known only once it is drawn. */
function useTipOverMark(box: RefObject<HTMLElement | null>, tip: RefObject<HTMLElement | null>, at: number | null) {
  useLayoutEffect(() => {
    const [frame, words] = [box.current, tip.current];
    const mark = at === null ? null : frame?.querySelector(`[data-mark="${at}"]`);
    if (!frame || !words || !mark) return;
    const [around, over] = [frame.getBoundingClientRect(), mark.getBoundingClientRect()];
    const centre = over.left - around.left + over.width / 2 - words.offsetWidth / 2;
    words.style.left = `${Math.max(0, Math.min(around.width - words.offsetWidth, centre))}px`;
    words.style.top = `${over.top - around.top - words.offsetHeight - TIP_GAP}px`;
  });
}

/** The mark under the pointer, by its data-mark. */
function markUnder(e: PointerEvent): number | null {
  const mark = (e.target as Element).closest('[data-mark]');
  return mark ? Number(mark.getAttribute('data-mark')) : null;
}

/** What one mark's readout says. */
type MarkWords = (i: number) => [title: string, lines: string[]];

/**
 * A chart of boxes: `children` draws `count` marks, each with its data-mark, `perRow` to a row. To the keyboard and a
 * screen reader it is a slider over them, as a line chart is (LineChart).
 */
function Marks({
  label,
  count,
  perRow,
  words,
  className,
  start = 0,
  children,
}: {
  label: string;
  count: number;
  perRow?: number;
  words: MarkWords;
  className: string;
  /** The mark the readout starts at when the keyboard comes to the chart. */
  start?: number;
  children: (at: number | null) => ReactNode;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const at = picked === null || picked >= count ? null : picked;
  const read = at ?? start;
  useTipOverMark(box, tip, at);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const isPutAway = e.key === 'Escape' && at !== null;
    const to = movedMark(e.key, read, count, perRow);
    if (!isPutAway && to === undefined) return;
    e.preventDefault();
    setPicked(to ?? null);
  };
  return (
    <div
      ref={box}
      className="money-marks"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={read}
      aria-valuetext={spoken(...words(read))}
      // With the readout out, Escape is the chart's, as on a line chart.
      data-keeps-escape={at === null ? undefined : ''}
      onPointerDown={(e) => setPicked(markUnder(e))}
      onPointerMove={(e) => setPicked(markUnder(e))}
      onPointerLeave={() => setPicked(null)}
      onFocus={(e) => {
        if (e.currentTarget.matches(':focus-visible')) setPicked(read);
      }}
      onBlur={() => setPicked(null)}
      onKeyDown={onKeyDown}
    >
      <div className={className} aria-hidden="true">
        {children(at)}
      </div>
      {at !== null && (
        <div ref={tip} className="finance-tip" aria-hidden="true">
          <Readout title={words(at)[0]} lines={words(at)[1]} />
        </div>
      )}
    </div>
  );
}

/** One row's name, bar and amount. A bar from the middle goes left for less and right for more. */
function RowCells({ row, isAround }: { row: BarRow; isAround: boolean }): ReactNode {
  const width = `${Math.abs(row.size) * 100}%`;
  return (
    <>
      <span className="money-bar-name">{row.name}</span>
      {isAround ? (
        <span className="money-bar-around">
          <span className="money-bar-half" data-side="less">
            {row.size < 0 && <span className="money-bar-fill" data-series="less" style={{ width }} />}
          </span>
          <span className="money-bar-half" data-side="more">
            {row.size > 0 && <span className="money-bar-fill" data-series="more" style={{ width }} />}
          </span>
        </span>
      ) : (
        <span className="money-bar-track">
          <span className="money-bar-fill" style={{ width }} />
        </span>
      )}
      <span className="money-bar-amount">{row.amount}</span>
    </>
  );
}

/** Ranked bars with a readout. */
export function RankedBars({ label, rows }: { label: string; rows: readonly BarRow[] }): ReactNode {
  return (
    <Marks label={label} count={rows.length} words={(i) => [rows[i].name, rows[i].about]} className="money-bars">
      {(at) =>
        rows.map((row, i) => (
          <div key={row.key} className="money-bar-row" data-mark={i} data-picked={i === at ? '' : undefined}>
            <RowCells row={row} isAround={false} />
          </div>
        ))
      }
    </Marks>
  );
}

/** Bars that each open the transactions behind them: buttons, whose names say what their readouts do. */
export function BarButtons({
  label,
  rows,
  isAround = false,
  onOpen,
}: {
  label: string;
  rows: readonly BarRow[];
  isAround?: boolean;
  onOpen: (key: string) => void;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const shown = at !== null && rows[at] ? at : null;
  useTipOverMark(box, tip, shown);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings a form's frame and legend to a chart's bars.
    <div
      ref={box}
      className="money-marks"
      role="group"
      aria-label={label}
      onPointerLeave={() => setAt(null)}
      onPointerMove={(e) => setAt(markUnder(e))}
    >
      <div className="money-bars" data-around={isAround ? '' : undefined}>
        {rows.map((row, i) => (
          <button
            type="button"
            key={row.key}
            className="money-bar-row money-bar-button"
            data-mark={i}
            aria-label={`${row.name}, ${row.about.join(', ')}. Show its transactions`}
            onFocus={(e) => {
              if (e.currentTarget.matches(':focus-visible')) setAt(i);
            }}
            onBlur={() => setAt(null)}
            onClick={() => onOpen(row.key)}
          >
            <RowCells row={row} isAround={isAround} />
          </button>
        ))}
      </div>
      {shown !== null && (
        <div ref={tip} className="finance-tip" aria-hidden="true">
          <Readout title={rows[shown].name} lines={rows[shown].about} />
        </div>
      )}
    </div>
  );
}

/**
 * Each budget as a bar that fills up. Over its limit it is in the error colour, with a sign and the amount in words.
 */
export function Meters({ o }: { o: Shown }): ReactNode {
  const { budgets, currency } = o;
  const meters = budgets.map((b) => ({ ...b, ...meter(b.spent, b.limit, currency) }));
  const words: MarkWords = (i) => {
    const { category, spent, limit, words: rest } = meters[i];
    return [category, [`${money(spent, currency)} of ${money(limit, currency)}`, rest]];
  };
  return (
    <Marks label="Spent of each budget" count={meters.length} words={words} className="money-meters">
      {() =>
        meters.map(({ category, share, over, near, words: rest }, i) => {
          const state = over ? 'over' : near ? 'near' : undefined;
          return (
            <div key={category} className="money-meter" data-mark={i} data-state={state}>
              <span>{category}</span>
              <span className="money-meter-rest">
                {state && <WarningTriangle />}
                {rest}
              </span>
              <span className="money-meter-track">
                <span className="money-meter-fill" style={{ width: `${share * 100}%` }} />
              </span>
            </div>
          );
        })
      }
    </Marks>
  );
}

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const STEPS = [0, 1, 2, 3, 4, 5] as const;

/** The month as a calendar: the more was spent on a day, the deeper its blue. Days to come are outlined. */
export function HeatMap({ o }: { o: Shown }): ReactNode {
  const cells = calendarCells(o.days, o.month);
  const words: MarkWords = (i) => {
    const [title, line] = dayReadout(cells[i].on, o.days[i]?.cents, o.currency);
    return [title, [line]];
  };
  return (
    <>
      <Marks
        label="Spending on each day"
        count={cells.length}
        perRow={7}
        words={words}
        className="money-calendar"
        start={Math.max(0, o.days.length - 1)}
      >
        {(at) => (
          <>
            {WEEKDAYS.map((day) => (
              <span key={day} className="money-weekday">
                {day}
              </span>
            ))}
            {cells.map((cell, i) => (
              <span
                key={cell.on}
                className="money-day"
                data-mark={i}
                data-step={i < o.days.length ? cell.step : 'ahead'}
                data-picked={i === at ? '' : undefined}
                // Under the row of weekday names.
                style={{ gridRow: cell.row + 1, gridColumn: cell.column }}
              >
                {i + 1}
              </span>
            ))}
          </>
        )}
      </Marks>
      <p className="money-scale" aria-hidden="true">
        Less
        {STEPS.map((step) => (
          <span key={step} className="money-scale-step" data-step={step} />
        ))}
        More
      </p>
    </>
  );
}

/** What each holding is of the whole, as one bar in parts, and the parts' names and shares under it. */
export function HoldingsBar({ investments, currency }: { investments: Portfolio; currency: string }): ReactNode {
  const shares = holdingShares(investments);
  if (shares.length === 0) return null;
  return (
    <>
      <Marks
        label="What each holding is of the whole"
        count={shares.length}
        words={(i) => [
          shares[i].name,
          [money(shares[i].cents, currency), `${percentText(shares[i].share)} of the whole`],
        ]}
        className="money-segments"
      >
        {() =>
          shares.map((part, i) => (
            <span
              key={part.key}
              className="money-segment"
              data-mark={i}
              data-colour={i + 1}
              style={{ flexGrow: part.share }}
            />
          ))
        }
      </Marks>
      <ul className="money-shares">
        {shares.map((part, i) => (
          <li key={part.key} className="money-share-row" data-colour={i + 1}>
            <span className="money-share-name">{part.name}</span>
            <span className="money-share">{percentText(part.share)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** A chart in a sentence, for a screen reader, before the chart itself. */
export function Summary({ id, o }: { id: Parameters<typeof summaryOf>[0]; o: Shown }): ReactNode {
  const text = summaryOf(id, o);
  return text ? <p className="sr-only">{text}</p> : null;
}

/** A chart's figures in rows, which scroll in their own box when there are many. */
export function FigureTable({ name, head, rows }: { name: string } & ReturnType<typeof tableOf>): ReactNode {
  return (
    <div className="money-table-box">
      <table className="money-table">
        <caption className="sr-only">{name}</caption>
        <thead>
          <tr>
            {head.map((word) => (
              <th key={word} scope="col">
                {word}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, column) =>
                column === 0 ? (
                  <th key={head[column]} scope="row">
                    {cell}
                  </th>
                ) : (
                  <td key={head[column]}>{cell}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
