import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { type MapDisplay, mapsTarget, shortLabel } from '../../../src/interaction/map';
import {
  extent,
  fitView,
  graticule,
  type LatLon,
  labelAnchor,
  labelPlate,
  layoutLabels,
  legendRows,
  MAX_ZOOM,
  type Mark,
  MIN_ZOOM,
  mapTitle,
  type Pinch,
  type Pixel,
  panBy,
  pinchView,
  routePath,
  type Size,
  scaleBar,
  tenth,
  toScreen,
  usesMiles,
  type View,
  zoomAbout,
} from '../map';

/** The one line that says why the drawing has no streets under it. */
export const TILES_OFF = 'Map tiles are off, so this shows positions only.';

/** The drawing's size before the page has measured it, and in a test that renders it once. */
const DEFAULT_SIZE: Size = { width: 640, height: 360 };
const MARKER_RADIUS = 12;
const ORIGIN_RADIUS = 7;
/** How far one press of an arrow key moves the drawing, in pixels. */
const PAN_STEP = 64;
/** A drag starts after the pointer has moved this far, so a click on a marker is still a click. */
const DRAG_SLOP = 4;
/** The longest the scale bar is drawn. */
const SCALE_ROOM = 96;
/** The edge the scale bar and the north mark keep from. */
const EDGE = 12;
/** The room a grid label takes from its line ("122.685°W" in the smallest text), and what the zoom buttons take. */
const GRID_LABEL_ROOM = 60;
const CONTROLS_ROOM = 104;

/** The room kept clear round what is fitted: a marker and the start of its name, less on a narrow drawing. */
const paddingFor = (size: Size) => Math.round(Math.min(56, size.width * 0.12));

const browserLocale = () => (typeof navigator === 'undefined' ? 'en' : navigator.language);

/**
 * A part of the drawing that is only drawing: the grid, the route's line, the names beside the markers. A screen
 * reader skips it, since the legend under the map says the same in words.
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
 * The places or route of a tool result, drawn as a map: numbered markers, the line of a route, a grid with a scale
 * bar and a north mark, and under it a legend that lists every place with its distance and opens each in Apple Maps.
 *
 * Map tiles are off. Where they come from is the owner's decision (asking a tile server for the tiles round a place
 * tells it where you are looking), so this draws positions on a grid and fetches nothing: no image, no request. The
 * layers are ground, grid, an empty tile layer, route, markers, labels; tiles will go in that empty layer, over the
 * grid and under the route, with the rest unchanged.
 *
 * The drawing pans by dragging and by the arrow keys, and zooms with its buttons, the plus and minus keys, the wheel
 * with Ctrl or ⌘ held (a plain wheel scrolls the page, as it should over anything in a transcript) and two fingers
 * (one finger scrolls the page). Nothing animates, so there is nothing for reduced motion to turn off.
 *
 * For a screen reader the legend carries everything: the drawing's ground, grid, route and names are hidden from it,
 * and only the markers are exposed, as buttons named by their number and place. `locale` picks miles or kilometres
 * and `size` the drawing's first size; both are the browser's own when left out (the tests pass them).
 */
export function MapView({
  map,
  locale,
  size: firstSize,
  picked,
}: {
  map: MapDisplay;
  locale?: string;
  size?: Size;
  /** The place that starts out picked, by its legend key; a click sets it from then on (the tests pass one). */
  picked?: string;
}): ReactNode {
  const frame = useRef<HTMLDivElement>(null);
  const drawing = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<Size>(firstSize ?? DEFAULT_SIZE);
  /** The view the owner moved to; undefined while the map is as it was fitted, so a resize refits it. */
  const [moved, setMoved] = useState<View>();
  const [dragging, setDragging] = useState(false);
  /** The place pointed at or focused, and the one a click pinned: its marker and its legend row are lit together. */
  const [pointed, setPointed] = useState<string>();
  const [pinned, setPinned] = useState(picked);

  const view = moved ?? fitView(extent(map), size, paddingFor(size));
  // The listeners below are attached once; they read the newest view and size from here.
  const latest = useRef({ view, size });
  latest.current = { view, size };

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
  }, []);

  // The wheel and two fingers must be able to stop the page zooming, which React's own (passive) listeners cannot.
  useEffect(() => {
    const svg = drawing.current;
    if (!svg) return;
    const onDrawing = (clientX: number, clientY: number): Pixel => {
      const box = svg.getBoundingClientRect();
      return { x: clientX - box.left, y: clientY - box.top };
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const { view: now, size: room } = latest.current;
      const step = Math.max(-0.5, Math.min(0.5, -event.deltaY * 0.01));
      setMoved(zoomAbout(now, now.zoom + step, onDrawing(event.clientX, event.clientY), room));
    };
    let pinch: { from: Pinch; view: View } | undefined;
    const fingers = (touches: TouchList): Pinch => {
      const a = onDrawing(touches[0].clientX, touches[0].clientY);
      const b = onDrawing(touches[1].clientX, touches[1].clientY);
      return { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) };
    };
    const onTouchStart = (event: TouchEvent) => {
      pinch = event.touches.length === 2 ? { from: fingers(event.touches), view: latest.current.view } : undefined;
      if (pinch) event.preventDefault();
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      setMoved(pinchView(pinch.view, pinch.from, fingers(event.touches), latest.current.size));
    };
    const onTouchEnd = () => {
      pinch = undefined;
    };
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
  }, []);

  /** A mouse or pen drag. Touch is left alone here: one finger scrolls the page, two are handled above. */
  const drag = useRef<{ pointer: number; x: number; y: number; view: View; moved: boolean }>(undefined);
  /** A drag just ended on this element, so the click that follows it is not a click on a marker. */
  const dragged = useRef(false);
  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.pointerType === 'touch' || event.button !== 0) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, view, moved: false };
    dragged.current = false;
  };
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const held = drag.current;
    if (!held || held.pointer !== event.pointerId) return;
    const [dx, dy] = [event.clientX - held.x, event.clientY - held.y];
    if (!held.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    if (!held.moved) {
      held.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    setMoved(panBy(held.view, dx, dy));
  };
  const onPointerEnd = () => {
    dragged.current = drag.current?.moved ?? false;
    drag.current = undefined;
    setDragging(false);
  };

  const centre: Pixel = { x: size.width / 2, y: size.height / 2 };
  const zoomBy = (levels: number) => setMoved(zoomAbout(view, Math.round(view.zoom + levels), centre, size));
  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    // With a modifier the key is the browser's (⌘+ zooms the page), not the map's.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const pans: Record<string, [number, number]> = {
      ArrowLeft: [PAN_STEP, 0],
      ArrowRight: [-PAN_STEP, 0],
      ArrowUp: [0, PAN_STEP],
      ArrowDown: [0, -PAN_STEP],
    };
    const pan = pans[event.key];
    if (pan) setMoved(panBy(view, pan[0], pan[1]));
    else if (event.key === '+' || event.key === '=') zoomBy(1);
    else if (event.key === '-' || event.key === '_') zoomBy(-1);
    else if (event.key === '0') setMoved(undefined);
    else return;
    event.preventDefault();
  };

  const miles = usesMiles(locale ?? browserLocale());
  const legend = legendRows(map, miles);
  const at = (place: LatLon) => toScreen(place, view, size);
  const markers = map.points.map((point, i) => ({ key: `p${i}`, number: i + 1, point, ...at(point) }));
  const origin = map.origin
    ? { ...at(map.origin), text: map.origin.you ? 'You' : shortLabel(map.origin.label) }
    : undefined;
  // The numbered places are named first, so the origin's name gives way to theirs.
  const marks: Mark[] = [
    ...markers.map((m) => ({ x: m.x, y: m.y, r: MARKER_RADIUS, text: shortLabel(m.point.label) })),
    ...(origin ? [{ x: origin.x, y: origin.y, r: ORIGIN_RADIUS, text: origin.text }] : []),
  ];
  const labels = layoutLabels(marks, size);
  const lit = pointed ?? pinned;
  const litIndex = markers.findIndex((m) => m.key === lit);
  // The lit marker's name is always written, over its neighbours' if it must be: it is the one being asked about.
  const litLabel = litIndex < 0 ? undefined : (labels[litIndex] ?? layoutLabels([marks[litIndex]], size)[0]);
  // The lit name's plate is drawn from the estimate first and then hugs the text as the browser measured it.
  const litName = litLabel?.text;
  const litText = useRef<SVGTextElement>(null);
  const [measured, setMeasured] = useState<{ text: string; width: number }>();
  useLayoutEffect(() => {
    const text = litText.current;
    if (litName === undefined || !text || typeof text.getComputedTextLength !== 'function') return;
    const width = text.getComputedTextLength();
    if (width > 0)
      setMeasured((was) => (was?.text === litName && was.width === width ? was : { text: litName, width }));
  }, [litName]);
  const plate = measured && measured.text === litName ? measured.width : undefined;
  const grid = graticule(view, size);
  const bar = scaleBar(view, SCALE_ROOM, miles);
  const target = mapsTarget(map);
  const title = mapTitle(map);
  const rowName = (key: string) => legend.rows.find((row) => row.key === key)?.name ?? '';
  const point = (key: string | undefined) => () => setPointed(key);

  return (
    <figure className="map" aria-label={title}>
      <div className="map-frame" ref={frame}>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset cannot hold a drawing; the group names what the markers belong to. */}
        <svg
          className="map-view"
          role="group"
          aria-label="Map drawing. Arrow keys move it, plus and minus zoom, 0 resets."
          ref={drawing}
          viewBox={`0 0 ${size.width} ${size.height}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the drawing takes focus so the arrow keys can move it.
          tabIndex={0}
          data-dragging={dragging ? '' : undefined}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          <rect className="map-ground" width={size.width} height={size.height} />
          <Decoration className="map-grid">
            {grid.meridians.map((line) => (
              <line
                key={`m${line.label}`}
                className="map-grid-line"
                x1={tenth(line.x)}
                y1={0}
                x2={tenth(line.x)}
                y2={size.height}
              />
            ))}
            {grid.parallels.map((line) => (
              <line
                key={`p${line.label}`}
                className="map-grid-line"
                x1={0}
                y1={tenth(line.y)}
                x2={size.width}
                y2={tenth(line.y)}
              />
            ))}
            {/* The labels keep clear of the zoom buttons (top right) and the scale bar (bottom left). */}
            {grid.meridians
              .filter((line) => line.x > 4 && line.x + GRID_LABEL_ROOM <= size.width - CONTROLS_ROOM)
              .map((line) => (
                <text key={`m${line.label}`} className="map-grid-label" x={tenth(line.x + 4)} y={12}>
                  {line.label}
                </text>
              ))}
            {grid.parallels
              .filter((line) => line.y > 28 && line.y < size.height - 40)
              .map((line) => (
                <text key={`p${line.label}`} className="map-grid-label" x={4} y={tenth(line.y - 4)}>
                  {line.label}
                </text>
              ))}
          </Decoration>
          {/* Tiles go here when the owner has chosen where they come from (tilesIn has their places). Empty now. */}
          <Decoration className="map-tiles" />
          <Decoration className="map-route-layer">
            {map.route && (
              <>
                <path className="map-route-casing" d={routePath(map.route, view, size)} />
                <path className="map-route" d={routePath(map.route, view, size)} />
              </>
            )}
          </Decoration>
          <g className="map-markers">
            {origin && (
              <Decoration className="map-origin" transform={`translate(${tenth(origin.x)} ${tenth(origin.y)})`}>
                <circle className="map-origin-halo" r={ORIGIN_RADIUS * 2} />
                <circle className="map-origin-disc" r={ORIGIN_RADIUS} />
              </Decoration>
            )}
            {markers.map((m) => (
              // biome-ignore lint/a11y/useSemanticElements: SVG has no button element; the role, the keys and the focus make it one.
              <g
                key={m.key}
                className="map-marker"
                role="button"
                tabIndex={0}
                aria-label={`${m.number}: ${rowName(m.key)}`}
                aria-pressed={pinned === m.key}
                data-active={lit === m.key ? '' : undefined}
                transform={`translate(${tenth(m.x)} ${tenth(m.y)})`}
                onClick={() => {
                  if (!dragged.current) setPinned((was) => (was === m.key ? undefined : m.key));
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  setPinned((was) => (was === m.key ? undefined : m.key));
                }}
                onFocus={point(m.key)}
                onBlur={point(undefined)}
                onPointerEnter={point(m.key)}
                onPointerLeave={point(undefined)}
              >
                <circle className="map-marker-ring" r={MARKER_RADIUS + 3} />
                <circle className="map-marker-disc" r={MARKER_RADIUS} />
                <text className="map-marker-number" textAnchor="middle" dy="0.35em">
                  {m.number}
                </text>
              </g>
            ))}
          </g>
          <Decoration className="map-labels">
            {labels.map((label, i) =>
              label && i !== litIndex ? (
                <text
                  key={i}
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
              <Decoration
                className="map-marker-lit"
                transform={`translate(${tenth(markers[litIndex].x)} ${tenth(markers[litIndex].y)})`}
              >
                <circle className="map-marker-disc" r={MARKER_RADIUS} />
                <text className="map-marker-number" textAnchor="middle" dy="0.35em">
                  {markers[litIndex].number}
                </text>
              </Decoration>
            )}
            {litLabel && (
              <>
                <rect className="map-label-back" {...labelPlate(litLabel, plate)} rx={3} />
                <text
                  className="map-label"
                  ref={litText}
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
        <div className="map-controls">
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom in"
            tooltip="Zoom in"
            isDisabled={view.zoom >= MAX_ZOOM}
            icon={<Icon icon={Plus} />}
            onClick={() => zoomBy(1)}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Zoom out"
            tooltip="Zoom out"
            isDisabled={view.zoom <= MIN_ZOOM}
            icon={<Icon icon={Minus} />}
            onClick={() => zoomBy(-1)}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Reset view"
            tooltip="Reset view"
            isDisabled={moved === undefined}
            icon={<Icon icon={RotateCcw} />}
            onClick={() => setMoved(undefined)}
          />
        </div>
      </div>
      {legend.from && <p className="map-caption">Distances are straight lines from {legend.from}.</p>}
      <ul className="map-legend">
        {legend.rows.map((row) => {
          const numbered = row.key !== 'origin';
          return (
            <li
              key={row.key}
              className="map-legend-row"
              data-active={lit === row.key ? '' : undefined}
              onPointerEnter={point(row.key)}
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
                aria-label={`Open ${numbered ? row.name : shortLabel(map.origin?.label ?? '') || 'this place'} in Maps`}
              >
                {row.name}
              </a>
              {row.detail && <span className="map-legend-detail">{row.detail}</span>}
            </li>
          );
        })}
      </ul>
      <p className="map-foot">
        <a
          className="page-link"
          href={target.url}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={`Open ${target.name} in Maps`}
        >
          Open in Maps
        </a>
        <span className="map-note">{TILES_OFF}</span>
      </p>
    </figure>
  );
}
