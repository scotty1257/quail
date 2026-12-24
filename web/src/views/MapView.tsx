import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';

import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { type MapDisplay, mapsTarget, shortLabel } from '../../../src/interaction/map';
import { showToReader } from '../follow';
import { Minus, Plus, Restart } from '../icons';
import {
  cachedMeasure,
  EDGE,
  estimateWidth,
  fanOut,
  fittedView,
  furniture,
  graticule,
  type LatLon,
  labelAnchor,
  labelPlate,
  labelsBesideLit,
  layoutLabels,
  legendRows,
  MAX_ZOOM,
  type Mark,
  type Measure,
  MIN_ZOOM,
  mapTitle,
  type Pinch,
  type Pixel,
  routePath,
  SCALE_ROOM,
  type Size,
  scaleBar,
  tenth,
  tilesFor,
  toScreen,
  usesMiles,
} from '../map';
import { canReset, claim, type Gestures, type Input, type Outcome, START, step } from '../mapgesture';
import { PlaceFacts } from './PlaceFacts';
import { RouteClimb, RouteSteps } from './RouteExtras';

/** The credit OpenStreetMap's tile policy requires wherever its tiles are shown. */
export const OSM_CREDIT = '© OpenStreetMap contributors';
/** Where the credit leads: the licence and how to credit the data. */
export const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright';
/** The one line shown when a tile did not load (offline, or the engine could not reach the tile server). */
export const STREET_MAP_FAILED = 'The street map could not load, so the places are shown on a grid.';
/** What the drawing's keys do, read to a screen reader as its description. */
export const MAP_KEYS = 'Arrow keys move the map, plus and minus zoom, 0 resets it, and Escape leaves it.';
/**
 * The legend rows shown before "Show all". A legend one row longer is shown whole: hiding a single row behind a button
 * helps no one.
 */
export const LEGEND_FIRST = 6;
const LEGEND_WHOLE = LEGEND_FIRST + 1;

/** The drawing's size before the page has measured it, and in a test that renders it once. */
const DEFAULT_SIZE: Size = { width: 640, height: 360 };
const MARKER_RADIUS = 12;
const ORIGIN_RADIUS = 7;

/** Where the street map is: no tile drawn yet, one drawn, or one failed (which stays said). */
type StreetMap = 'waiting' | 'loaded' | 'failed';

const browserLocale = () => (typeof navigator === 'undefined' ? 'en' : navigator.language);

/**
 * A part of the drawing that is only drawing: the grid, the route's line, the markers, the names beside them. A
 * screen reader skips it, since the legend under the map says the same in words.
 */
function Decoration({
  className,
  transform,
  children,
}: {
  className: string;
  transform?: string;
  children?: ReactNode;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/noAriaHiddenOnFocusable: an SVG group takes no focus, and nothing inside one of these does.
    <g className={className} aria-hidden="true" transform={transform}>
      {children}
    </g>
  );
}

/**
 * The map's state and the one way to change it: `send` hands an input to the pure `step` (web/src/mapgesture.ts) with
 * the view as it is drawn now. The native listeners are attached once, so the newest state, view and size are kept in
 * a ref they read, and updated at once so a burst of pointer moves in one frame each start from the last.
 */
function useGestures(map: MapDisplay, size: Size, picked: string | undefined) {
  const [state, setState] = useState<Gestures>({ ...START, pinned: picked });
  const fitted = useMemo(() => fittedView(map, size), [map, size]);
  // `send` alone changes the state and writes it here first, so this is never behind the render's own.
  const latest = useRef({ state, fitted, size });
  latest.current = { ...latest.current, fitted, size };
  const send = (input: Input): Outcome => {
    const now = latest.current;
    const out = step(now.state, input, { view: now.state.moved ?? now.fitted, size: now.size });
    if (out.state !== now.state) {
      latest.current = { ...now, state: out.state };
      setState(out.state);
    }
    return out;
  };
  return { state, view: state.moved ?? fitted, send };
}

/** Ctrl or ⌘ with the wheel, and two fingers, must stop the page zooming, which React's passive listeners cannot. */
function useNativeGestures(drawing: RefObject<SVGSVGElement | null>, send: (input: Input) => Outcome) {
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const svg = drawing.current;
    if (!svg) return;
    const onDrawing = (clientX: number, clientY: number): Pixel => {
      const box = svg.getBoundingClientRect();
      return { x: clientX - box.left, y: clientY - box.top };
    };
    const fingers = (touches: TouchList): Pinch | undefined => {
      if (touches.length !== 2) return undefined;
      const a = onDrawing(touches[0].clientX, touches[0].clientY);
      const b = onDrawing(touches[1].clientX, touches[1].clientY);
      return { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) };
    };
    const onWheel = (event: WheelEvent) =>
      claim(
        event,
        sendRef.current({
          kind: 'wheel',
          zoomKey: event.ctrlKey || event.metaKey,
          deltaY: event.deltaY,
          at: onDrawing(event.clientX, event.clientY),
        }),
      );
    const onTouchStart = (event: TouchEvent) =>
      claim(event, sendRef.current({ kind: 'fingers', pinch: fingers(event.touches) }));
    const onTouchMove = (event: TouchEvent) =>
      claim(event, sendRef.current({ kind: 'fingers-move', pinch: fingers(event.touches) }));
    const onTouchEnd = () => sendRef.current({ kind: 'fingers-up' });
    svg.addEventListener('wheel', onWheel, { passive: false });
    svg.addEventListener('touchstart', onTouchStart, { passive: false });
    svg.addEventListener('touchmove', onTouchMove, { passive: false });
    svg.addEventListener('touchend', onTouchEnd);
    svg.addEventListener('touchcancel', onTouchEnd);
    return () => {
      svg.removeEventListener('wheel', onWheel);
      svg.removeEventListener('touchstart', onTouchStart);
      svg.removeEventListener('touchmove', onTouchMove);
      svg.removeEventListener('touchend', onTouchEnd);
      svg.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [drawing]);
}

/** The drawing's size, followed as the frame resizes; until then the size a test or the first render gave. */
function useFrameSize(frame: RefObject<HTMLDivElement | null>, first: Size): Size {
  const [size, setSize] = useState<Size>(first);
  useLayoutEffect(() => {
    const box = frame.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const next = { width: Math.round(entry.contentRect.width), height: Math.round(entry.contentRect.height) };
      if (next.width < 1 || next.height < 1) return;
      setSize((was) => (was.width === next.width && was.height === next.height ? was : next));
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [frame]);
  return size;
}

/**
 * How wide the labels' text is drawn: a canvas measures each name in the labels' own font, read from an empty label
 * (`probe`) once the page has styled it, and again when the web fonts have loaded. Until then, and in a test, the
 * estimate stands in.
 */
function useMeasure(probe: RefObject<SVGTextElement | null>): Measure {
  const [font, setFont] = useState<string>();
  useLayoutEffect(() => {
    const read = () => {
      const text = probe.current;
      if (!text || typeof getComputedStyle !== 'function') return;
      const style = getComputedStyle(text);
      setFont(`${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`);
    };
    read();
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) {
        setFont(undefined);
        read();
      }
    });
    return () => {
      live = false;
    };
  }, [probe]);
  return useMemo(() => {
    if (!font || typeof document === 'undefined') return estimateWidth;
    const context = document.createElement('canvas').getContext('2d') ?? undefined;
    if (context) context.font = font;
    return cachedMeasure(context);
  }, [font]);
}

/** Which marker or legend row a DOM event came from, by the legend key the marker carries. */
const markerOf = (event: { target: EventTarget }) =>
  (event.target as Element).closest?.('[data-key]')?.getAttribute('data-key') ?? undefined;

/**
 * The places or route of a tool result, drawn as a map: numbered markers, the line of a route, a street map, a scale
 * bar and a north mark on a quiet ground, and under it a legend that lists every place with its distance and what a
 * search knows about it (PlaceFacts), and opens each in Apple Maps. A route's climb stands under the drawing and its
 * steps under the legend (RouteExtras).
 *
 * The street map is OpenStreetMap's tiles, asked of the engine at /tiles/ (src/web/tiles.ts fetches and keeps them),
 * so the page talks to no other site and its Content-Security-Policy stays `img-src 'self'`. Until a tile draws, and
 * where none can, a faint grid stands in for it; when a tile fails, one line under the map says so. The layers are
 * ground, tiles, grid, route, markers, labels, furniture.
 *
 * The drawing pans by dragging and the arrow keys, and zooms with its buttons, the plus and minus keys, the wheel with
 * Ctrl or ⌘ held (a plain wheel scrolls the page, as it should over anything in a transcript) and two fingers (one
 * finger scrolls the page). Escape hands the keyboard back. Nothing animates, so there is nothing for reduced motion
 * to turn off. The drawing is one tab stop; the markers are not, since the legend's links name and open the same
 * places, and focusing one lights its marker. Clicking a marker scrolls its row into view.
 *
 * `locale` picks miles or kilometres and `size` the drawing's first size; both are the browser's own when left out
 * (the tests pass them).
 */
export function MapView({
  map,
  locale,
  size: firstSize,
  picked,
  open: firstOpen = false,
  tilesFailed = false,
  now,
}: {
  map: MapDisplay;
  locale?: string;
  size?: Size;
  /** The place that starts out picked, by its legend key; a click sets it from then on (the tests pass one). */
  picked?: string;
  /** Whether a long legend starts out whole (the tests pass it). */
  open?: boolean;
  /** Whether the street map starts out failed, as a tile's error event would make it (the tests pass it). */
  tilesFailed?: boolean;
  /** The time that picks today's opening hours (the tests pass one). */
  now?: Date;
}): ReactNode {
  const frame = useRef<HTMLDivElement>(null);
  const drawing = useRef<SVGSVGElement>(null);
  const probe = useRef<SVGTextElement>(null);
  const legendList = useRef<HTMLUListElement>(null);
  const size = useFrameSize(frame, firstSize ?? DEFAULT_SIZE);
  const { state, view, send } = useGestures(map, size, picked);
  useNativeGestures(drawing, send);
  const measure = useMeasure(probe);
  /** The place pointed at or focused: its marker and its legend row are lit together, as the pinned one's are. */
  const [pointed, setPointed] = useState<string>();
  /** Where the mouse was when a pin's click scrolled the page to its row. */
  const clickedAt = useRef<Pixel>(undefined);
  const [open, setOpen] = useState(firstOpen);
  const [street, setStreet] = useState<StreetMap>(tilesFailed ? 'failed' : 'waiting');
  const keysId = useId();
  const legendId = useId();

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) =>
    send({
      kind: 'down',
      pointer: event.pointerId,
      touch: event.pointerType === 'touch',
      button: event.button,
      x: event.clientX,
      y: event.clientY,
    });
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const was = state.drag?.moving;
    const out = send({
      kind: 'move',
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      buttons: event.buttons,
    });
    if (!was && out.state.drag?.moving) event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerUp = () => send({ kind: 'up' });
  const onClick = (event: MouseEvent<SVGSVGElement>) => {
    const { pinned } = send({ kind: 'click', marker: markerOf(event) }).state;
    if (!pinned || pinned === state.pinned) return;
    // The row may be in the fold, so the list is opened first and the row found once it is drawn.
    if (!rows.some((row) => row.key === pinned)) flushSync(() => setOpen(true));
    const shown = legendList.current?.querySelector(`[data-row="${pinned}"]`);
    if (!shown) return;
    clickedAt.current = { x: event.clientX, y: event.clientY };
    setPointed(undefined);
    showToReader(shown);
  };
  /**
   * Whether the page moved under a mouse that has stayed where it clicked a pin: that is not pointing at anything. A
   * click's place is whole pixels and a pointer's is not, so within a pixel is the same place.
   */
  const still = (event: PointerEvent) => {
    const at = clickedAt.current;
    return at !== undefined && Math.abs(event.clientX - at.x) <= 1 && Math.abs(event.clientY - at.y) <= 1;
  };
  const onPointerOver = (event: PointerEvent<SVGSVGElement>) => {
    if (still(event)) return;
    const key = markerOf(event);
    if (key !== pointed) setPointed(key);
  };
  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    const out = send({ kind: 'key', key: event.key, modified: event.ctrlKey || event.metaKey || event.altKey });
    if (!out.handled) return;
    event.preventDefault();
    if (out.blur) event.currentTarget.blur();
  };

  const miles = usesMiles(locale ?? browserLocale());
  const legend = legendRows(map, miles);
  // Places at one spot are set round it, so each number shows; the origin, drawn first, stays on its spot.
  const offsets = fanOut([...(map.origin ? [map.origin] : []), ...map.points]);
  const nudge = offsets.slice(map.origin ? 1 : 0);
  const at = (place: LatLon, by = { x: 0, y: 0 }) => {
    const screen = toScreen(place, view, size);
    return { x: screen.x + by.x, y: screen.y + by.y };
  };
  const markers = map.points.map((point, i) => ({ key: `p${i}`, number: i + 1, point, ...at(point, nudge[i]) }));
  const origin = map.origin
    ? { ...at(map.origin), text: map.origin.you ? 'You' : shortLabel(map.origin.label) }
    : undefined;
  // The numbered places are named first, so the origin's name gives way to theirs.
  const marks: Mark[] = [
    ...markers.map((m) => ({ x: m.x, y: m.y, r: MARKER_RADIUS, text: shortLabel(m.point.label) })),
    ...(origin ? [{ x: origin.x, y: origin.y, r: ORIGIN_RADIUS, text: origin.text }] : []),
  ];
  const taken = furniture(size);
  const labels = layoutLabels(marks, size, { measure, taken });
  const lit = pointed ?? state.pinned;
  const litIndex = markers.findIndex((m) => m.key === lit);
  // The lit marker's name is always written, over its neighbours' if it must be: it is the one being asked about.
  const litLabel =
    litIndex < 0 ? undefined : (labels[litIndex] ?? layoutLabels([marks[litIndex]], size, { measure, taken })[0]);
  const beside = labelsBesideLit(labels, litIndex, litLabel);
  const grid = graticule(view, size);
  const tiles = tilesFor(view, size);
  // One failed tile is enough to say so; a tile that loads after it does not take the line back.
  const tileLoaded = () => setStreet((was) => (was === 'waiting' ? 'loaded' : was));
  const tileFailed = () => setStreet('failed');
  const bar = scaleBar(view, SCALE_ROOM, miles);
  const target = mapsTarget(map);
  const whole = open || legend.rows.length <= LEGEND_WHOLE;
  const rows = whole ? legend.rows : legend.rows.slice(0, LEGEND_FIRST);
  const point = (key: string | undefined) => () => setPointed(key);

  return (
    <figure className="map" aria-label={mapTitle(map)}>
      <div className="map-frame" ref={frame}>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset cannot hold a drawing; keys move the group. */}
        <svg
          className="map-view"
          role="group"
          aria-label="Map drawing"
          aria-describedby={keysId}
          ref={drawing}
          viewBox={`0 0 ${size.width} ${size.height}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the drawing takes focus so the arrow keys can move it.
          tabIndex={0}
          // Escape here hands the keyboard back; a waiting approval leaves it alone (web/src/approval.ts).
          data-keeps-escape=""
          data-dragging={state.drag?.moving ? '' : undefined}
          data-street-map={street === 'waiting' ? undefined : street}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerOver={onPointerOver}
          onPointerLeave={point(undefined)}
          onClick={onClick}
        >
          <rect className="map-ground" width={size.width} height={size.height} />
          <Decoration className="map-tiles">
            {tiles.map((tile) => (
              <image
                key={tile.key}
                className="map-tile"
                href={tile.href}
                x={tile.left}
                y={tile.top}
                width={tile.width}
                height={tile.height}
                preserveAspectRatio="none"
                onLoad={tileLoaded}
                onError={tileFailed}
              />
            ))}
          </Decoration>
          <Decoration className="map-grid">
            {grid.meridians.map((line) => (
              <line
                key={`m${line.index}`}
                className="map-grid-line"
                x1={tenth(line.at)}
                y1={0}
                x2={tenth(line.at)}
                y2={size.height}
              />
            ))}
            {grid.parallels.map((line) => (
              <line
                key={`p${line.index}`}
                className="map-grid-line"
                x1={0}
                y1={tenth(line.at)}
                x2={size.width}
                y2={tenth(line.at)}
              />
            ))}
          </Decoration>
          <Decoration className="map-route-layer">
            {map.route && (
              <>
                <path className="map-route-casing" d={routePath(map.route, view, size)} />
                <path className="map-route" d={routePath(map.route, view, size)} />
              </>
            )}
          </Decoration>
          <Decoration className="map-markers">
            {origin && (
              <g className="map-origin" transform={`translate(${tenth(origin.x)} ${tenth(origin.y)})`}>
                <circle className="map-origin-halo" r={ORIGIN_RADIUS * 2} />
                <circle className="map-origin-disc" r={ORIGIN_RADIUS} />
              </g>
            )}
            {markers.map((m) => (
              <g
                key={m.key}
                className="map-marker"
                data-key={m.key}
                data-active={lit === m.key ? '' : undefined}
                transform={`translate(${tenth(m.x)} ${tenth(m.y)})`}
              >
                <circle className="map-marker-ring" r={MARKER_RADIUS + 3} />
                <circle className="map-marker-disc" r={MARKER_RADIUS} />
                <text className="map-marker-number" textAnchor="middle" dy="0.35em">
                  {m.number}
                </text>
              </g>
            ))}
          </Decoration>
          <Decoration className="map-labels">
            <text className="map-label" ref={probe} />
            {beside.map((label, i) =>
              label ? (
                <text
                  key={markers[i]?.key ?? 'origin'}
                  className="map-label"
                  x={tenth(labelAnchor(label))}
                  y={tenth(label.y + label.height - 3.5)}
                  textAnchor={label.anchor}
                >
                  {label.text}
                </text>
              ) : null,
            )}
            {litIndex >= 0 && (
              <g
                className="map-marker-lit"
                transform={`translate(${tenth(markers[litIndex].x)} ${tenth(markers[litIndex].y)})`}
              >
                <circle className="map-marker-disc" r={MARKER_RADIUS} />
                <text className="map-marker-number" textAnchor="middle" dy="0.35em">
                  {markers[litIndex].number}
                </text>
              </g>
            )}
            {litLabel && (
              <>
                <rect className="map-label-back" {...labelPlate(litLabel)} rx={3} />
                <text
                  className="map-label"
                  x={tenth(labelAnchor(litLabel))}
                  y={tenth(litLabel.y + litLabel.height - 3.5)}
                  textAnchor={litLabel.anchor}
                >
                  {litLabel.text}
                </text>
              </>
            )}
          </Decoration>
          <Decoration className="map-furniture">
            <path
              className="map-scale-bar"
              d={`M${EDGE},${size.height - EDGE - 5} V${size.height - EDGE} H${tenth(EDGE + bar.px)} V${size.height - EDGE - 5}`}
            />
            <text className="map-scale-label" x={EDGE} y={size.height - EDGE - 9}>
              {bar.label}
            </text>
            <g transform={`translate(${size.width - EDGE - 8} ${size.height - EDGE})`}>
              <path className="map-north-arrow" d="M0,-16 L5,0 L0,-4 L-5,0 Z" />
              <text className="map-north-label" textAnchor="middle" y={-20}>
                N
              </text>
            </g>
          </Decoration>
        </svg>
        <span id={keysId} hidden>
          {MAP_KEYS}
        </span>
        <div className="map-controls">
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom in"
            tooltip="Zoom in"
            isDisabled={view.zoom >= MAX_ZOOM}
            icon={<Icon icon={Plus} />}
            onClick={() => send({ kind: 'zoom', levels: 1 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom out"
            tooltip="Zoom out"
            isDisabled={view.zoom <= MIN_ZOOM}
            icon={<Icon icon={Minus} />}
            onClick={() => send({ kind: 'zoom', levels: -1 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Reset view"
            tooltip="Reset view"
            isDisabled={!canReset(state)}
            icon={<Icon icon={Restart} />}
            onClick={() => send({ kind: 'reset' })}
          />
        </div>
      </div>
      <RouteClimb map={map} miles={miles} />
      {legend.trip && <p className="map-caption">{legend.trip}</p>}
      {legend.from && <p className="map-caption">Distances are straight lines from {legend.from}.</p>}
      <ul className="map-legend" id={legendId} ref={legendList}>
        {rows.map((row) => {
          const numbered = row.key !== 'origin';
          return (
            <li
              key={row.key}
              className="map-legend-row"
              data-active={lit === row.key ? '' : undefined}
              data-row={row.key}
              onPointerEnter={(event) => !still(event) && setPointed(row.key)}
              onPointerLeave={point(undefined)}
              onFocus={point(row.key)}
              onBlur={point(undefined)}
            >
              <span
                className="map-legend-mark"
                data-origin={numbered ? undefined : ''}
                aria-hidden={numbered ? undefined : true}
              >
                {numbered ? row.mark : ''}
              </span>
              <a
                className="page-link"
                href={row.href}
                target="_blank"
                rel="noreferrer noopener"
                aria-label={`Open ${row.name} in Maps`}
              >
                {row.name}
              </a>
              {row.detail && <span className="map-legend-detail">{row.detail}</span>}
              {row.details && (
                <PlaceFacts
                  name={row.name}
                  details={row.details}
                  hours={{ now: now ?? new Date(), today: map.origin?.you === true, locale: locale ?? browserLocale() }}
                />
              )}
            </li>
          );
        })}
      </ul>
      {legend.rows.length > LEGEND_WHOLE && (
        <div className="map-more">
          <Button
            size="sm"
            variant="ghost"
            label={open ? 'Show fewer places' : `Show all ${map.points.length} places`}
            aria-expanded={open}
            aria-controls={legendId}
            onClick={() => setOpen((was) => !was)}
          />
        </div>
      )}
      <RouteSteps map={map} miles={miles} />
      <p className="map-foot">
        {map.route && (
          <a className="page-link" href={target.url} target="_blank" rel="noreferrer noopener">
            {`Open ${target.name} in Maps`}
          </a>
        )}
        <a className="page-link" href={OSM_COPYRIGHT} target="_blank" rel="noreferrer noopener">
          {OSM_CREDIT}
        </a>
        {street === 'failed' && <span className="map-note">{STREET_MAP_FAILED}</span>}
      </p>
    </figure>
  );
}
