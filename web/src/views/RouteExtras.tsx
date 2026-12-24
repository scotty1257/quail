import type { CSSProperties, ReactNode } from 'react';
import type { MapDisplay } from '../../../src/interaction/map';
import { NavArrowDown, TURN_ICONS } from '../icons';
import { climbView, PLOT, stepsView } from '../maproute';

/**
 * The climb of a bike or foot route: what it gains and loses, over a drawing of its elevation from start to end. The
 * drawing and the arrows are for the eye; a screen reader gets the same in a sentence. Nothing for a route without one.
 */
export function RouteClimb({ map, miles }: { map: MapDisplay; miles: boolean }): ReactNode {
  const view = climbView(map, miles);
  if (!view) return null;
  return (
    <div className="route-climb">
      <p className="route-climb-head">
        <strong>Elevation</strong>
        {view.climb && (
          <span aria-hidden="true">{`${view.least ? 'At least ' : ''}↑ ${view.climb}\u2002↓ ${view.descent}`}</span>
        )}
        <span className="sr-only">{view.words}</span>
      </p>
      <div className="route-climb-plot" aria-hidden="true">
        <span className="route-climb-scale">
          {view.high && (
            <span className="route-climb-high" style={{ '--route-high-at': `${view.highAt}%` } as CSSProperties}>
              {view.high}
            </span>
          )}
          <span className="route-climb-low">{view.low}</span>
        </span>
        <svg
          className="route-climb-drawing"
          aria-hidden="true"
          viewBox={`0 0 ${PLOT.width} ${PLOT.height}`}
          preserveAspectRatio="none"
        >
          <path className="route-climb-area" d={view.area} />
          <path className="route-climb-base" d={`M0 ${PLOT.height}H${PLOT.width}`} />
          <path className="route-climb-line" d={view.line} />
        </svg>
        <span className="route-climb-ends">
          <span>Start</span>
          <span>{view.length}</span>
        </span>
      </div>
    </div>
  );
}

/**
 * A route's steps, folded until they are asked for, each with an arrow for its turn. The words name the turn too, so
 * a screen reader skips the arrow. A list that stops before the route does says so at its end.
 */
export function RouteSteps({ map, miles }: { map: MapDisplay; miles: boolean }): ReactNode {
  const view = stepsView(map, miles);
  if (!view) return null;
  return (
    <details className="route-steps">
      <summary className="route-steps-toggle">
        <span className="route-steps-show">{`Show ${view.name}`}</span>
        <span className="route-steps-hide">Hide steps</span>
        <NavArrowDown className="route-steps-arrow" aria-hidden="true" />
      </summary>
      {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a list's role when its markers are styled away. */}
      <ol className="route-steps-list" role="list">
        {view.rows.map((row, i) => {
          const Turn = TURN_ICONS[row.turn];
          return (
            // By its place: a route's steps never move, and two can read the same.
            <li key={i} className="route-step">
              <Turn className="route-step-turn" aria-hidden="true" />
              <span>{row.text}</span>
              {row.distance && <span className="route-step-distance">{row.distance}</span>}
            </li>
          );
        })}
      </ol>
      {view.rest && <p className="route-steps-rest">{view.rest}</p>}
    </details>
  );
}
