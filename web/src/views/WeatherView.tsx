import { type CSSProperties, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { WEATHER_ICON_DARK, WEATHER_ICON_LIGHT, weatherIcon } from '../../../src/art/weather';
import type { WeatherDisplay, WeatherKind } from '../../../src/interaction/weather';
import { type AppIcon, Sunrise, Sunset, Wind } from '../icons';
import { PixelArt } from '../pixel/Art';
import { useFrame } from '../pixel/frame';
import { SCENE_H, weatherScene } from '../pixel/weatherscene';
import { type Theme, useTheme } from '../theme';
import { artPixel, artWidth, type RangeBar, type WeatherDayRow, type WeatherFact, weatherCard } from '../weather';

/** One frame of the scene and the icons: the mockup's 90 ms, slow enough that whole-pixel steps read as weather. */
export const WEATHER_TICK_MS = 90;

/** The card's width before the page has measured it, and in a server render: a desktop column. */
const UNMEASURED_PX = 640;

/** The card's width in CSS pixels, following it as the column resizes. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(UNMEASURED_PX);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const watch = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width);
      if (next > 0) setWidth(next);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return width;
}

/**
 * Whether the card is on screen, so it moves only then: a card scrolled away, or one in a conversation the owner
 * left, takes nothing from the frame clock. False until the page has looked, which a server render never does.
 */
function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver !== 'function') {
      setSeen(true);
      return;
    }
    const watch = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting));
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return seen;
}

/**
 * The scene on a canvas of `width` by SCENE_H art pixels; the stylesheet scales it up in whole CSS pixels. It is inside
 * the card's hidden part, so a screen reader skips it and reads the summary.
 */
function SceneCanvas({
  width,
  kind,
  theme,
  frame,
}: {
  width: number;
  kind: WeatherKind;
  theme: Theme;
  frame: number;
}): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  const rects = useMemo(() => weatherScene(width, kind, theme, frame), [width, kind, theme, frame]);
  useEffect(() => {
    const g = canvas.current?.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, width, SCENE_H);
    for (const r of rects) {
      g.fillStyle = r.color;
      g.fillRect(r.x, r.y, r.w, r.h);
    }
  }, [rects, width]);
  return (
    <canvas
      ref={canvas}
      className="weather-sky"
      width={width}
      height={SCENE_H}
      style={{ '--weather-art-w': width } as CSSProperties}
    />
  );
}

/** The icons that stand for a fact's name, and the name a pointer resting on one shows. */
const FACT_ICONS: Record<NonNullable<WeatherFact['icon']>, { Glyph: AppIcon; name: string }> = {
  wind: { Glyph: Wind, name: 'Wind' },
  sunrise: { Glyph: Sunrise, name: 'Sunrise' },
  sunset: { Glyph: Sunset, name: 'Sunset' },
};

/** One fact of a one-day forecast: its words, or an icon and a number. */
function Fact({ fact }: { fact: WeatherFact }): ReactNode {
  const icon = fact.icon && FACT_ICONS[fact.icon];
  return (
    <li className={fact.wet ? 'weather-wet' : undefined} title={icon?.name}>
      {icon && <icon.Glyph className="weather-fact-icon" />}
      {fact.text}
    </li>
  );
}

/** A range bar: the fill on the card's scale in its temperatures' colours, and the dot for now when it has one. */
function Bar({ bar }: { bar: RangeBar }): ReactNode {
  return (
    <span className="weather-bar">
      <span
        className="weather-bar-fill"
        style={{ left: `${bar.left}%`, right: `${bar.right}%`, backgroundImage: bar.fill }}
      />
      {bar.now !== undefined && <span className="weather-now-dot" style={{ left: `${bar.now}%` }} />}
    </span>
  );
}

/** One day's row: its name, its moving icon, its chance of rain, then low, bar and high. */
function DayRow({ day, theme, frame }: { day: WeatherDayRow; theme: Theme; frame: number }): ReactNode {
  const rows = useMemo(() => weatherIcon(day.kind, frame), [day.kind, frame]);
  return (
    <li className="weather-day">
      <span>{day.name}</span>
      <PixelArt
        rows={rows}
        palette={theme === 'light' ? WEATHER_ICON_LIGHT : WEATHER_ICON_DARK}
        className="weather-icon"
      />
      <span className="weather-wet">{day.rain ?? ''}</span>
      <span className="weather-low">{day.low}</span>
      <Bar bar={day} />
      <span>{day.high}</span>
    </li>
  );
}

/**
 * The weather card under a weather call (docs/superpowers/specs/2026-12-21-weather-card-design.md): a pixel scene of
 * Home's quail out in the weather now, with the temperature, condition and place over its sky, then a one-day
 * forecast's facts and range, or a row a day on one shared scale. The drawing is hidden from screen readers, which
 * read the card's summary instead. `now`, `locale` and `timeZone` are the reader's clock; a test passes them.
 */
export function WeatherView({
  weather,
  now,
  locale,
  timeZone,
}: {
  weather: WeatherDisplay;
  now?: number;
  locale?: string;
  timeZone?: string;
}): ReactNode {
  const figure = useRef<HTMLElement>(null);
  const width = useWidth(figure);
  const frame = useFrame(WEATHER_TICK_MS, useOnScreen(figure));
  const theme = useTheme();
  // The reader's clock is read once, when the card is drawn: it only decides whether to say how old the forecast is.
  const [mounted] = useState(Date.now);
  const at = now ?? mounted;
  const view = useMemo(() => weatherCard(weather, { now: at, locale, timeZone }), [weather, at, locale, timeZone]);
  return (
    <figure className="weather" ref={figure} data-narrow={artPixel(width) === 3 ? '' : undefined}>
      <figcaption className="sr-only">{view.summary}</figcaption>
      <div className="weather-card" aria-hidden="true">
        <div className="weather-scene" data-night={view.scene === 'night' ? '' : undefined}>
          <SceneCanvas width={artWidth(width)} kind={view.scene} theme={theme} frame={frame} />
          <p className="weather-headline">
            <b className="weather-temp">{view.temp}</b>
            <span className="weather-condition">{view.condition}</span>
            <span className="weather-place">{view.place}</span>
          </p>
        </div>
        {view.range ? (
          <>
            <ul className="weather-facts">
              {view.facts.map((f) => (
                <Fact key={f.icon ?? f.text} fact={f} />
              ))}
            </ul>
            <p className="weather-range">
              <span className="weather-low">{view.range.low}</span>
              <Bar bar={view.range} />
              <span>{view.range.high}</span>
            </p>
          </>
        ) : (
          <ol className="weather-days">
            {view.days.map((d) => (
              <DayRow key={d.date} day={d} theme={theme} frame={frame} />
            ))}
          </ol>
        )}
        {view.age && <p className="weather-age">{view.age}</p>}
      </div>
    </figure>
  );
}
