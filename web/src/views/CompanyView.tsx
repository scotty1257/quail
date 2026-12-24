import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CompanyDisplay } from '../../../src/interaction/finance';
import { yOn } from '../chart';
import { type BarFigure, companyCard, type PeriodBars, type PeriodView } from '../finance';
import { useWidth } from '../usewidth';
import { FinanceFigure, FinanceTabs, MoveText, type ReaderClock, useCardClock } from './FinanceParts';

/** A bar's outline: from the zero line at `zero` to `end`, above or below it, rounded at the end that is not on it. */
function barPath(x: number, width: number, zero: number, end: number): string {
  const r = Math.min(4, Math.abs(end - zero) / 2);
  const back = end > zero ? -r : r;
  return `M${x} ${zero}V${end + back}Q${x} ${end} ${x + r} ${end}H${x + width - r}Q${x + width} ${end} ${x + width} ${end + back}V${zero}Z`;
}

/** The space a figure over a bar needs, and what one lifted clear of the figure beside it needs more. */
const FIGURE_ROOM = 18;
const LIFT = 12;
/** About the width of a character of a figure, in the bars' 11px face. */
const FIGURE_CHAR_PX = 6.7;

/** The least height of a bar that is not nothing, so a small profit beside a large revenue still shows. */
const LEAST_BAR = 2;

/** Revenue and earnings side by side a period, on one scale. A loss hangs below the zero line, hatched. */
function PeriodChart({ bars, narrow }: { bars: readonly PeriodBars[]; narrow: boolean }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const hatch = useId();
  const values = bars.flatMap((b) => [b.revenue.value, b.earnings.value]);
  const scale = { lo: Math.min(0, ...values), hi: Math.max(0, ...values) };
  const height = narrow ? 180 : 190;
  // A loss's figure is under its bar, over the period's name.
  const top = FIGURE_ROOM + LIFT / 2;
  const h = height - top - (scale.lo < 0 ? 38 : 22);
  const y = (v: number) => top + yOn(scale, h)(v);
  const zero = y(0);
  const column = width / bars.length;
  const barWidth = Math.min(narrow ? 38 : 52, column / 2 - 4);

  const written = (figure: BarFigure) => (narrow ? figure.short : figure.text);
  /** Whether a period's two figures, at nearly one height, would run into each other: the first is then lifted. */
  const meet = ({ revenue, earnings }: PeriodBars) =>
    Math.abs(y(revenue.value) - y(earnings.value)) < LIFT &&
    ((written(revenue).length + written(earnings).length) / 2) * FIGURE_CHAR_PX > barWidth;

  const bar = (figure: BarFigure, x: number, kind: 'revenue' | 'earnings', lift = 0) => {
    const loss = figure.value < 0;
    const length = figure.value === 0 ? 0 : Math.max(LEAST_BAR, Math.abs(y(figure.value) - zero));
    const end = loss ? zero + length : zero - length;
    return (
      <>
        <path
          className="finance-bar"
          data-kind={kind}
          data-loss={loss}
          d={barPath(x, barWidth, zero, end)}
          fill={loss ? `url(#${hatch})` : undefined}
        />
        <text data-loss={loss} x={x + barWidth / 2} y={loss ? end + 13 : end - 5 - lift}>
          {written(figure)}
        </text>
      </>
    );
  };

  return (
    <div className="finance-bars" ref={box} aria-hidden="true">
      <svg height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <pattern id={hatch} width={5} height={5} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect className="finance-hatch-ground" width={5} height={5} />
          <path className="finance-hatch" d="M0 0V5" />
        </pattern>
        {bars.map((b, i) => {
          const centre = column * (i + 0.5);
          return (
            <g key={b.label}>
              {bar(b.revenue, centre - barWidth - 1, 'revenue', meet(b) ? LIFT : 0)}
              {bar(b.earnings, centre + 1, 'earnings')}
              <text className="finance-period" x={centre} y={height - 5}>
                {b.label}
              </text>
            </g>
          );
        })}
        <path className="finance-zero" d={`M0 ${zero}H${width}`} />
      </svg>
    </div>
  );
}

/** The bars' key, their currency and the switch between years and quarters. */
function Financials({
  shown,
  periods,
  reportsIn,
  narrow,
  onChoose,
}: {
  shown: PeriodView;
  periods: readonly PeriodView[];
  reportsIn: string;
  narrow: boolean;
  onChoose: (key: PeriodView['key']) => void;
}): ReactNode {
  return (
    <div className="finance-periods">
      <div className="finance-periods-head">
        <p className="finance-key">
          <span data-kind="revenue">Revenue</span>
          <span data-kind="earnings">Earnings</span>
          <span>{reportsIn}</span>
        </p>
        <FinanceTabs label="Period" tabs={periods} chosen={shown.key} onChoose={onChoose} />
      </div>
      <PeriodChart bars={shown.bars} narrow={narrow} />
    </div>
  );
}

/** What the company does, in two lines, with a button for the rest when there is more. */
function Description({ text }: { text: string }): ReactNode {
  const words = useRef<HTMLParagraphElement>(null);
  const width = useWidth(words);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(true);
  // Whether two lines hold it depends on the column, so it is measured again when that or the text changes. Opened,
  // there is nothing cut to measure.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the width and the text decide the answer without being read.
  useEffect(() => {
    const el = words.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [open, width, text]);
  return (
    <div className="finance-about">
      <p ref={words} className="finance-about-text" data-open={open ? '' : undefined}>
        {text}
      </p>
      {long && (
        <button type="button" className="finance-more-button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'less' : 'more'}
        </button>
      )}
    </div>
  );
}

/**
 * The card under a `company` call (docs/superpowers/specs/2026-12-23-finance-cards-design.md): what it is and does, its
 * figures, and its revenue and earnings by year or quarter. `now`, `locale` and `timeZone` are the reader's clock.
 */
export function CompanyView({ company, ...reader }: { company: CompanyDisplay } & ReaderClock): ReactNode {
  const clock = useCardClock(reader);
  const view = useMemo(() => companyCard(company, clock), [company, clock]);
  const [chosen, setChosen] = useState<PeriodView['key']>('years');
  const shown = view.periods.find((p) => p.key === chosen) ?? view.periods.at(0);
  return (
    <FinanceFigure summary={[view.summary, shown?.summary].filter(Boolean).join(' ')}>
      {(narrow) => (
        <>
          <div className="finance-company-head">
            <div className="finance-title finance-company-name">
              <h3 className="finance-heading">{view.name}</h3>
              <p className="finance-subtitle">{view.about}</p>
            </div>
            <div className="finance-company-price">
              <p>
                <b>{view.price}</b> {view.currency}
              </p>
              <p>
                <MoveText move={view.change} />
              </p>
            </div>
          </div>
          {view.description && <Description text={view.description} />}
          {view.facts.length > 0 && (
            <dl className="finance-facts">
              {view.facts.map((f) => (
                <div key={f.label} className="finance-fact">
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {shown && (
            <Financials
              shown={shown}
              periods={view.periods}
              reportsIn={view.reportsIn}
              narrow={narrow}
              onChoose={setChosen}
            />
          )}
          {(view.nextEarnings || view.website) && (
            <div className="finance-foot">
              {view.nextEarnings && (
                <span>
                  <small>Next earnings</small> {view.nextEarnings}
                </span>
              )}
              {view.website && (
                <a
                  className="page-link"
                  href={view.website.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  aria-label={`${view.website.host}, ${view.name}'s website`}
                >
                  {view.website.host}
                </a>
              )}
            </div>
          )}
          <p className="finance-age">{view.asOf}</p>
        </>
      )}
    </FinanceFigure>
  );
}
