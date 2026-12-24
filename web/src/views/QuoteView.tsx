import { type ReactNode, useId, useMemo, useRef, useState } from 'react';
import type { FinanceRange, QuoteDisplay } from '../../../src/interaction/finance';
import {
  axisIndexes,
  type CompareCardView,
  type CompareChart,
  type CompareRow,
  compareCard,
  labelSpot,
  linePath,
  MOVE_GLYPH,
  type Move,
  type PriceChart,
  percentLabel,
  quoteCard,
  readAt,
  scaleTicks,
  spreadLabels,
  startRange,
  xOf,
  type YearRange,
  yOn,
} from '../finance';
import { useWidth } from '../usewidth';
import type { CardClock } from '../weather';
import { DateAxis, LineChart, type Plot } from './LineChart';

/** The card's width under which it stacks as on a phone. */
const NARROW_PX = 520;

/** What every finance view is given beside its result: the reader's clock, which a test passes. */
export type ReaderClock = Partial<CardClock>;

/** The reader's clock for a card, read once when it is drawn: it only decides whether to say how old the prices are. */
export function useCardClock({ now, locale, timeZone }: ReaderClock): CardClock {
  const [mounted] = useState(Date.now);
  const at = now ?? mounted;
  return useMemo(() => ({ now: at, locale, timeZone }), [at, locale, timeZone]);
}

/** The frame every finance card shares: what a screen reader hears of its drawing, and the card, told when narrow. */
export function FinanceFigure({
  summary,
  children,
}: {
  summary: string;
  children: (narrow: boolean) => ReactNode;
}): ReactNode {
  const figure = useRef<HTMLElement>(null);
  const narrow = useWidth(figure) < NARROW_PX;
  return (
    <figure className="finance" ref={figure} data-narrow={narrow ? '' : undefined}>
      <figcaption className="sr-only">{summary}</figcaption>
      <div className="finance-card">{children(narrow)}</div>
    </figure>
  );
}

/** A move in price: its arrow and size in its colour, then what it is measured over. */
export function MoveText({ move }: { move: Move }): ReactNode {
  return (
    <>
      <b className="finance-move" data-tone={move.tone}>{`${MOVE_GLYPH[move.tone]}${move.text}`}</b> {move.when}
    </>
  );
}

/** A row of buttons that choose one thing to show: a range, or years and quarters. */
export function FinanceTabs<T extends string>({
  label,
  tabs,
  chosen,
  onChoose,
}: {
  label: string;
  tabs: readonly { key: T; label: string; said?: string }[];
  chosen: T | undefined;
  onChoose: (key: T) => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings a form's frame and legend to three buttons in a row.
    <div className="finance-tabs" role="group" aria-label={label}>
      {tabs.map((tab) => (
        <button
          type="button"
          key={tab.key}
          className="finance-tab-button"
          aria-pressed={tab.key === chosen}
          aria-label={tab.said}
          onClick={() => onChoose(tab.key)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/** Text widths are not known before drawing: a digit in the chart's 11px face, rounded up. */
const CHAR_PX = 6.7;
/** Within this of the baseline's own price, a price on the scale is left out rather than printed over it. */
const SCALE_CLEAR = 13;

/** The price line, shaded above and below its baseline, with a price scale at its right. */
function PriceLine({ chart, name, currency, narrow }: PriceLineProps): ReactNode {
  const id = useId();
  const scale = useMemo(() => {
    const [low, high] = [Math.min(...chart.values, chart.base), Math.max(...chart.values, chart.base)];
    const pad = (high - low) * 0.06 || Math.abs(high) * 0.01 || 1;
    return { lo: low - pad, hi: high + pad };
  }, [chart]);
  const ticks = scaleTicks(scale.lo, scale.hi, narrow ? 3 : 4);
  // A narrow scale is read against the price itself, so it has the price's digits.
  const digits = scale.hi - scale.lo < 3 && scale.hi < 1000 ? Math.max(ticks.digits, chart.decimals) : ticks.digits;
  const tickText = ticks.values.map((v) => v.toLocaleString('en-US', { minimumFractionDigits: digits }));
  const longest = Math.max(chart.basePrice.length, ...tickText.map((text) => text.length));
  const insets = { top: 34, right: Math.ceil(longest * CHAR_PX) + 14, bottom: 22, left: narrow ? 12 : 16 };
  const count = chart.values.length;

  const draw = (plot: Plot) => {
    const { w, h, at } = plot;
    const y = yOn(scale, h);
    const baseY = y(chart.base);
    const line = linePath(chart.values, w, h, scale);
    const area = `${line}L${w} ${baseY}L0 ${baseY}Z`;
    const points = chart.values.map((v, i) => ({ x: xOf(i, w, count), y: y(v) }));
    const spot = labelSpot(points, baseY, chart.baseLabel.length * 6, w - 4);
    const end = points[count - 1];
    return (
      <>
        <clipPath id={`${id}-above`}>
          <rect x={0} y={-insets.top} width={w} height={baseY + insets.top} />
        </clipPath>
        <clipPath id={`${id}-below`}>
          <rect x={0} y={baseY} width={w} height={h + insets.bottom - baseY} />
        </clipPath>
        {ticks.values.map((v, i) => (
          <g key={v}>
            <path className="finance-rule" d={`M0 ${y(v)}H${w}`} />
            {Math.abs(y(v) - baseY) > SCALE_CLEAR && (
              <text x={w + 8} y={y(v) + 4}>
                {tickText[i]}
              </text>
            )}
          </g>
        ))}
        <path className="finance-above" d={area} clipPath={`url(#${id}-above)`} />
        <path className="finance-below" d={area} clipPath={`url(#${id}-below)`} />
        <path className="finance-base" d={`M0 ${baseY}H${w}`} strokeDasharray={chart.dashed ? '4 4' : undefined} />
        <text className="finance-base-price" x={w + 8} y={baseY + 4}>
          {chart.basePrice}
        </text>
        <text className="finance-halo" x={spot.x} y={spot.y}>
          {chart.baseLabel}
        </text>
        <path className="finance-line" d={line} />
        <circle className="finance-point" cx={end.x} cy={end.y} r={4} />
        <DateAxis indexes={axisIndexes(chart.axis, narrow ? 4 : 6)} words={chart.axis} plot={plot} y={h + 16} />
        {at !== null && (
          <>
            <path className="finance-crosshair" d={`M${points[at].x} -6V${h}`} />
            <circle className="finance-point" cx={points[at].x} cy={points[at].y} r={5} />
          </>
        )}
      </>
    );
  };

  return (
    <LineChart
      label={`${name} price chart`}
      count={count}
      height={narrow ? 190 : 262}
      insets={insets}
      said={(i) => `${chart.whens[i]}, ${chart.prices[i]} ${currency}`}
      tip={(i) => (
        <>
          <span>{chart.whens[i]}</span> <b>{chart.prices[i]}</b>
        </>
      )}
    >
      {draw}
    </LineChart>
  );
}

interface PriceLineProps {
  chart: PriceChart;
  name: string;
  currency: string;
  narrow: boolean;
}

/** The 52-week range as a rail with a dot for the price now. */
function YearRail({ year }: { year: YearRange }): ReactNode {
  return (
    <div className="finance-year">
      <dt>52 weeks</dt>
      <dd>
        <span className="finance-rail" aria-hidden="true">
          <span className="finance-now-dot" style={{ left: `${year.at}%` }} />
        </span>
        <span className="finance-ends">
          <span>{year.low}</span>
          <span className="sr-only"> to </span>
          <span>{year.high}</span>
        </span>
      </dd>
    </div>
  );
}

/** One symbol: its price and facts at the left, its chart at the right, stacked on a phone. */
function OneQuote({ quote, clock }: { quote: QuoteDisplay; clock: CardClock }): ReactNode {
  const [range, setRange] = useState<FinanceRange | undefined>(() => startRange(quote));
  const view = useMemo(() => quoteCard(quote, clock, range), [quote, clock, range]);
  const { chart } = view;
  return (
    <FinanceFigure summary={view.summary}>
      {(narrow) => (
        <>
          <div className="finance-head">
            <p className="finance-id">
              <b>{view.name}</b>
              {[view.symbol, view.exchange, view.state].map((part) => part && <span key={part}>{part}</span>)}
            </p>
            {view.tabs.length > 0 && (
              <FinanceTabs
                label="Range"
                tabs={view.tabs.map((t) => ({ key: t.range, label: t.label, said: t.said }))}
                chosen={range}
                onChoose={setRange}
              />
            )}
          </div>
          <div className="finance-ledger" data-bare={chart ? undefined : ''}>
            <div className="finance-now">
              <p className="finance-price">
                {view.price} <small>{view.currency}</small>
              </p>
              <p className="finance-change">{view.change ? <MoveText move={view.change} /> : view.noChange}</p>
            </div>
            {chart && (
              <div className="finance-plot">
                <PriceLine chart={chart} name={view.name} currency={view.currency} narrow={narrow} />
              </div>
            )}
            <div className="finance-side">
              {!chart && <p className="finance-none">No price history to chart.</p>}
              <dl>
                {view.day && (
                  <div>
                    <dt>Day</dt>
                    <dd>{view.day}</dd>
                  </div>
                )}
                {view.volume && (
                  <div>
                    <dt>Volume</dt>
                    <dd>{view.volume}</dd>
                  </div>
                )}
                {view.year && <YearRail year={view.year} />}
              </dl>
              <CardAge asOf={view.asOf} age={view.age} />
            </div>
          </div>
        </>
      )}
    </FinanceFigure>
  );
}

/** The card's last line: the market's time, and on a second one when the prices were fetched once they are old. */
function CardAge({ asOf, age }: { asOf: string; age?: string }): ReactNode {
  return (
    <p className="finance-age">
      {asOf}
      {age && <span className="finance-age-prices">{age}</span>}
    </p>
  );
}

/** How each compared line is dashed, by its look: solid, dashed, dotted, and dash and dot. Its colour is in app.css. */
const DASHES = ['none', '7 4', '2 3', '9 3 2 3'];

/** The mark at a line's end, by its look: a circle, a square, a triangle or a diamond. */
function Mark({ look, x, y }: { look: number; x: number; y: number }): ReactNode {
  const shapes = [
    <circle key="circle" r={4.5} />,
    <rect key="square" x={-4} y={-4} width={8} height={8} />,
    <path key="triangle" d="M0 -5.5L5.5 4H-5.5Z" />,
    <path key="diamond" d="M0 -6L5.5 0L0 6L-5.5 0Z" />,
  ];
  return (
    <g className="finance-mark" data-look={look} transform={`translate(${x} ${y})`}>
      {shapes[look]}
    </g>
  );
}

/** The space from one end label to the next, so two lines that finish together stay readable. */
const END_GAP = 15;

/** Each symbol's percent change over the range, on one scale. */
function CompareLines({ chart, title, narrow }: { chart: CompareChart; title: string; narrow: boolean }): ReactNode {
  const { lines, whens, axis } = chart;
  const count = whens.length;
  const scale = useMemo(() => {
    const all = lines.flatMap((l) => l.values.filter((v) => v !== null));
    const [low, high] = [Math.min(0, ...all), Math.max(0, ...all)];
    const pad = (high - low) * 0.04 || 1;
    return { lo: low - pad, hi: high + pad };
  }, [lines]);
  const ticks = scaleTicks(scale.lo, scale.hi, 4);
  const tickText = ticks.values.map((v) => percentLabel(v, ticks.digits));
  const longest = Math.max(...lines.map((l) => l.symbol.length));
  const insets = {
    top: 14,
    right: Math.max(narrow ? 58 : 68, Math.ceil(longest * 8) + 18),
    bottom: 22,
    left: Math.max(narrow ? 54 : 60, Math.ceil(Math.max(...tickText.map((t) => t.length)) * CHAR_PX) + 14),
  };
  /** The symbols with a price by `i`, highest first. */
  const readingsAt = (i: number) =>
    lines
      .flatMap(({ symbol, look, values }) => {
        const value = readAt(values, i);
        return value === undefined ? [] : [{ symbol, look, value }];
      })
      .sort((a, b) => b.value - a.value);

  const draw = (plot: Plot) => {
    const { w, h, at } = plot;
    const y = yOn(scale, h);
    const ends = lines
      .map(({ symbol, look, values }) => {
        const last = values.findLastIndex((v) => v !== null);
        return { symbol, look, x: xOf(last, w, count), y: y(values[last] ?? 0) };
      })
      .sort((a, b) => a.y - b.y);
    const labelYs = spreadLabels(
      ends.map((e) => e.y),
      h,
      END_GAP,
    );
    return (
      <>
        {ticks.values.map((v, i) => (
          <g key={v}>
            <path className={v === 0 ? 'finance-zero' : 'finance-rule'} d={`M0 ${y(v)}H${w}`} />
            <text x={-8} y={y(v) + 4} textAnchor="end">
              {tickText[i]}
            </text>
          </g>
        ))}
        <DateAxis indexes={axisIndexes(axis, narrow ? 3 : 6)} words={axis} plot={plot} y={h + 16} />
        {lines.map((l) => (
          <path
            key={l.look}
            className="finance-compare-line"
            data-look={l.look}
            d={linePath(l.values, w, h, scale)}
            strokeDasharray={DASHES[l.look]}
          />
        ))}
        {ends.map((e, i) => (
          <g key={e.look}>
            <Mark look={e.look} x={e.x} y={e.y} />
            <text className="finance-end" x={e.x + 11} y={labelYs[i] + 4}>
              {e.symbol}
            </text>
          </g>
        ))}
        {at !== null && (
          <>
            <path className="finance-crosshair" d={`M${xOf(at, w, count)} 0V${h}`} />
            {readingsAt(at).map((r) => (
              <Mark key={r.look} look={r.look} x={xOf(at, w, count)} y={y(r.value)} />
            ))}
          </>
        )}
      </>
    );
  };

  return (
    <LineChart
      label={`Percent change chart: ${title}`}
      count={count}
      height={narrow ? 210 : 250}
      insets={insets}
      said={(i) =>
        `${whens[i]}: ${readingsAt(i)
          .map((r) => `${r.symbol} ${percentLabel(r.value)}`)
          .join(', ')}`
      }
      tipBeside
      tip={(i) => (
        <>
          <span>{whens[i]}</span>
          {readingsAt(i).map((r) => (
            <div key={r.look} className="finance-tip-row">
              <svg viewBox="-7 -7 14 14" aria-hidden="true">
                <Mark look={r.look} x={0} y={0} />
              </svg>
              <span>{r.symbol}</span>
              <b>{percentLabel(r.value)}</b>
            </div>
          ))}
        </>
      )}
    >
      {draw}
    </LineChart>
  );
}

/** A symbol's row under the chart: its line's look, its price and its change. */
function LegendRow({ row, look }: { row: CompareRow; look: number }): ReactNode {
  return (
    <li className="finance-legend-row">
      {row.charted ? (
        <svg className="finance-swatch" viewBox="0 0 36 12" aria-hidden="true">
          <path className="finance-compare-line" data-look={look} d="M0 6H27" strokeDasharray={DASHES[look]} />
          <Mark look={look} x={30} y={6} />
        </svg>
      ) : (
        <span className="finance-uncharted">no chart</span>
      )}
      <b>{row.symbol}</b>
      <span className="finance-legend-name">{row.name}</span>
      <span className="finance-figure">
        {row.price} <small>{row.currency}</small>
      </span>
      {row.change ? (
        <b className="finance-move finance-figure" data-tone={row.change.tone}>
          {`${MOVE_GLYPH[row.change.tone]}${row.change.text}`}
        </b>
      ) : (
        <span />
      )}
    </li>
  );
}

/** Two to four symbols: a line each on one percent scale, then a row each. It has only the range asked for, so no tabs. */
function ComparedQuotes({ view }: { view: CompareCardView }): ReactNode {
  return (
    <FinanceFigure summary={view.summary}>
      {(narrow) => (
        <>
          <div className="finance-title">
            <h3 className="finance-heading">{view.title}</h3>
            <p className="finance-subtitle">{view.subtitle}</p>
          </div>
          {view.chart && (
            <div className="finance-compare-chart">
              <CompareLines chart={view.chart} title={view.title} narrow={narrow} />
            </div>
          )}
          <ul className="finance-legend" data-bare={view.chart ? undefined : ''}>
            {view.rows.map((row, i) => (
              <LegendRow key={`${i}-${row.symbol}`} row={row} look={i} />
            ))}
          </ul>
          <CardAge asOf={view.asOf} age={view.age} />
        </>
      )}
    </FinanceFigure>
  );
}

/**
 * The card under a `quote` call (docs/superpowers/specs/2026-12-23-finance-cards-design.md): one symbol's price and
 * chart, or two to four symbols compared. `now`, `locale` and `timeZone` are the reader's clock; a test passes them.
 */
export function QuoteView({ quote, ...reader }: { quote: QuoteDisplay } & ReaderClock): ReactNode {
  const clock = useCardClock(reader);
  if (quote.quotes.length === 1) return <OneQuote quote={quote} clock={clock} />;
  return <ComparedQuotes view={compareCard(quote, clock)} />;
}
