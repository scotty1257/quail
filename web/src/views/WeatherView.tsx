import { type CSSProperties, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { WEATHER_ICON_DARK, WEATHER_ICON_LIGHT, weatherIcon } from '../../../src/art/weather';
import type { WeatherDisplay, WeatherKind } from '../../../src/interaction/weather';
import { type AppIcon, Sunrise, Sunset, Wind } from '../icons';
import { PixelArt } from '../pixel/Art';
import { useFrame } from '../pixel/frame';
import { SCENE_H, weatherScene } from '../pixel/weatherscene';
import { type Theme, useTheme } from '../theme';
import { useWidth } from '../usewidth';
import {
  artPixel,
  artWidth,
  type RangeBar,
  type WeatherDayRow,
  type WeatherFact,
  type WeatherHourTile,
  weatherCard,
} from '../weather';

/** One frame of the scene and the icons: the mockup's 90 ms, slow enough that whole-pixel steps read as weather. */
export const WEATHER_TICK_MS = 90;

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

/** One fact under the scene: its words, or an icon and a number. */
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

/** The moving pixel icon of a day or an hour, on the card's one frame clock. */
function KindIcon({ kind, theme, frame }: { kind: WeatherKind; theme: Theme; frame: number }): ReactNode {
  const rows = useMemo(() => weatherIcon(kind, frame), [kind, frame]);
  return (
    <PixelArt
      rows={rows}
      palette={theme === 'light' ? WEATHER_ICON_LIGHT : WEATHER_ICON_DARK}
      className="weather-icon"
    />
  );
}

/** One day's row: its name, its moving icon, its chance of rain, then low, bar and high. */
function DayRow({ day, theme, frame }: { day: WeatherDayRow; theme: Theme; frame: number }): ReactNode {
  return (
    <li className="weather-day">
      <span>{day.name}</span>
      <KindIcon kind={day.kind} theme={theme} frame={frame} />
      <span className="weather-wet">{day.rain ?? ''}</span>
      <span className="weather-low">{day.low}</span>
      <Bar bar={day} />
      <span>{day.high}</span>
    </li>
  );
}

/** One hour's tile: its time, its moving icon and its temperature, then its chance of rain when it has one to show. */
function HourTile({ tile, theme, frame }: { tile: WeatherHourTile; theme: Theme; frame: number }): ReactNode {
  return (
    <li className="weather-hour">
      <span className="weather-hour-time">{tile.time}</span>
      <KindIcon kind={tile.kind} theme={theme} frame={frame} />
      <span>{tile.temp}</span>
      {tile.rain && <span className="weather-wet">{tile.rain}</span>}
    </li>
  );
}

/**
 * The weather card under a weather call (docs/superpowers/specs/2026-12-21-weather-card-design.md): a pixel scene of
 * Home's quail out in the weather now, with the temperature, condition and place over its sky, then a one-day
 * forecast's facts and range, a row a day on one shared scale, or, for a question about part of a day, the facts and a
 * tile an hour (2026-12-25-hourly-weather-tiles-design.md). The drawing is hidden from screen readers, which read the
 * card's summary instead. `now`, `locale` and `timeZone` are the reader's clock; a test passes them.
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
        {view.facts.length > 0 && (
          <ul className="weather-facts">
            {view.facts.map((f) => (
              <Fact key={f.icon ?? f.text} fact={f} />
            ))}
          </ul>
        )}
        {view.range && (
          <p className="weather-range">
            <span className="weather-low">{view.range.low}</span>
            <Bar bar={view.range} />
            <span>{view.range.high}</span>
          </p>
        )}
        {view.days.length > 0 && (
          <ol className="weather-days">
            {view.days.map((d) => (
              <DayRow key={d.date} day={d} theme={theme} frame={frame} />
            ))}
          </ol>
        )}
        {view.hours && (
          <>
            <p className="weather-hours-heading">{view.hours.heading}</p>
            <ol className="weather-hours">
              {view.hours.tiles.map((t) => (
                <HourTile key={t.hour} tile={t} theme={theme} frame={frame} />
              ))}
            </ol>
          </>
        )}
        {view.age && <p className="weather-age">{view.age}</p>}
      </div>
    </figure>
  );
}
