import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Size } from '../annotate';
import { dataUrl } from '../attachment';
import { MediaImage } from '../icons';
import {
  nextSaid,
  PictureGone,
  type PictureJobView,
  type PicturesState,
  type PicturesStore,
  type Said,
} from '../pictures';

/** The pictures and drawings as they are now, for as long as the component is on the page. */
export function usePictures(store: PicturesStore): PicturesState {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/**
 * A picture in a box of its own proportions, so nothing moves as it comes. While it is drawn the box holds its preview,
 * a few points across, blurred the less the more of it is drawn; the picture itself then fades in over that. One that
 * was read before is there at once.
 */
export function PictureFrame({
  size,
  preview,
  drawn = 0,
  under,
  src,
  alt = '',
  children,
}: {
  size: Size;
  /** A small PNG in base64. */
  preview?: string;
  /** How much of it is drawn, from 0 to 1. */
  drawn?: number;
  /** The address of its small copy, to stand there until `src` is loaded. */
  under?: string;
  src?: string;
  alt?: string;
  /** What stands in the box in place of a picture that can't be had. */
  children?: ReactNode;
}): ReactNode {
  const [isAtOnce] = useState(src !== undefined);
  const [isLoaded, setLoaded] = useState(false);
  const style = {
    aspectRatio: `${size.width} / ${size.height}`,
    '--quail-drawn': drawn,
    '--quail-proportion': size.width / size.height,
  } as CSSProperties;
  return (
    <span className="picture-frame" style={style}>
      {children ||
        (preview === undefined && under === undefined && src === undefined && <MediaImage className="picture-blank" />)}
      {preview !== undefined && (
        <img className="picture-preview" src={dataUrl({ mime: 'image/png', data: preview })} alt="" />
      )}
      {under !== undefined && <img className="picture-under" src={under} alt="" />}
      {src !== undefined && (
        <img
          className="picture-full"
          data-shown={isAtOnce || isLoaded ? '' : undefined}
          src={src}
          alt={alt}
          decoding="async"
          onLoad={() => setLoaded(true)}
        />
      )}
    </span>
  );
}

/** What is said of a picture that is there but could not be read. */
export const UNREAD = 'This picture could not be read.';

/** What was read of a picture. */
interface Found {
  url?: string;
  /** The bytes, of a picture as it was drawn. */
  blob?: Blob;
  /** Why there is none: it was deleted, or it could not be read, which `again` may change. */
  failed?: 'gone' | 'unread';
}

export interface Read extends Found {
  /** Reads it once more. What failed is said until that has an answer. */
  again: () => void;
}

const whyNot = (e: unknown): Found => ({ failed: e instanceof PictureGone ? 'gone' : 'unread' });

/** Counts the times a read was asked for, which its effect goes by. */
function useTimes(): [number, () => void] {
  const [times, setTimes] = useState(0);
  return [times, useCallback(() => setTimes((n) => n + 1), [])];
}

/** A picture's small copy, read once `wanted`: a wall of hundreds reads those near the view. */
export function useThumb(store: PicturesStore, id: string, wanted = true): Read {
  const [read, setRead] = useState<Found>(() => ({ url: store.thumbNow(id) }));
  const [times, again] = useTimes();
  const isRead = read.url !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `times` is there to read it once more.
  useEffect(() => {
    if (!wanted || isRead) return;
    let isLive = true;
    store.thumb(id).then(
      (url) => isLive && setRead({ url }),
      (e) => isLive && setRead(whyNot(e)),
    );
    return () => {
      isLive = false;
    };
  }, [store, id, wanted, isRead, times]);
  return { ...read, again };
}

/** A picture as it was drawn, some megabytes: held for as long as the component is on the page. Key it by the picture. */
export function useFullPicture(store: PicturesStore, id: string | undefined): Read {
  const [read, setRead] = useState<Found>({});
  const [times, again] = useTimes();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `times` is there to read it once more.
  useEffect(() => {
    if (id === undefined) return;
    let url: string | undefined;
    let isLive = true;
    store.full(id).then(
      (blob) => {
        if (!isLive) return;
        url = URL.createObjectURL(blob);
        setRead({ url, blob });
      },
      (e) => isLive && setRead(whyNot(e)),
    );
    return () => {
      isLive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [store, id, times]);
  return { ...read, again };
}

/**
 * Tells a screen reader how the drawings go (nextSaid). Many don't read a live region that comes with its words in it,
 * so it is in the page before there is anything to say, and its first words follow it.
 */
export function DrawingsSaid({ jobs }: { jobs: readonly PictureJobView[] }): ReactNode {
  const [said, setSaid] = useState<Said>();
  useEffect(() => setSaid((last) => nextSaid(last, jobs)), [jobs]);
  return (
    <span className="sr-only" role="status" aria-live="polite">
      {said?.words}
    </span>
  );
}

/** Runs something the owner asked of the engine; what it refuses is said through `fail`. */
export function useAsk(fail: (message: string) => void): (ask: () => Promise<unknown>) => void {
  const latest = useRef(fail);
  latest.current = fail;
  return useCallback((ask) => void ask().catch((e: Error) => latest.current(e.message)), []);
}

/** For a button that asks the engine to draw: a browser presses it again for every repeat of an Enter that is held. */
export function oncePerPress(e: KeyboardEvent): void {
  if (e.repeat && e.key === 'Enter') e.preventDefault();
}
