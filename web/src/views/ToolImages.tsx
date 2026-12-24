import { type ReactNode, useEffect, useReducer, useRef, useState } from 'react';
import type { ShownImage } from '../activity';
import { bytesBase64 } from '../attachment';
import type { ReadToolImage, ToolImageBytes } from '../toolimages';
import { ImageViewer } from './ImageViewer';

/** One image as the component holds it: still coming, here as a blob address, or not to be had. */
type Held = { state: 'loading' } | { state: 'missing' } | { state: 'ready'; url: string; image: ToolImageBytes };

/**
 * The pictures a tool showed, under its row: a thumbnail each, a button that opens it in the viewer to look at only.
 * The bytes come from `read` (image.read) into blob addresses, which the page's policy allows for images; each is
 * fetched once while the component lives, however often the transcript redraws, and revoked when it goes. Without
 * `read` (a static render) each is a placeholder button. A picture that cannot be read is a quiet tile that says so.
 * `title` is what the viewer calls a picture whose path is no name to show, `gone` how many more there were that
 * nothing can be read for, each the same tile, and `className` places the row.
 */
export function ToolImages({
  images,
  read,
  title,
  gone = 0,
  className = 'tool-images',
}: {
  images: readonly Pick<ShownImage, 'path'>[];
  read?: ReadToolImage;
  title?: string;
  gone?: number;
  className?: string;
}): ReactNode {
  const held = useRef(new Map<string, Held>());
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [open, setOpen] = useState<number>();
  const row = useRef<HTMLDivElement>(null);
  const reader = useRef(read);
  reader.current = read;
  const paths = images.map((i) => i.path).join('\n');

  useEffect(() => {
    const fetch = reader.current;
    if (!fetch) return;
    const mine = held.current;
    const load = (path: string) => {
      fetch(path).then(
        (image) => {
          // Gone by the time the bytes arrive (unmounted): nobody is left to revoke the address, so make none.
          if (mine.get(path)?.state !== 'loading') return;
          const url = URL.createObjectURL(new Blob([image.bytes], { type: image.mime }));
          mine.set(path, { state: 'ready', url, image });
          redraw();
        },
        () => {
          if (mine.get(path)?.state !== 'loading') return;
          mine.set(path, { state: 'missing' });
          redraw();
        },
      );
    };
    for (const path of paths.split('\n')) {
      // No images at all is one empty path, which names nothing to ask for.
      if (!path || mine.has(path)) continue;
      mine.set(path, { state: 'loading' });
      load(path);
    }
  }, [paths]);

  useEffect(() => {
    const mine = held.current;
    return () => {
      for (const entry of mine.values()) if (entry.state === 'ready') URL.revokeObjectURL(entry.url);
      mine.clear();
    };
  }, []);

  if (images.length === 0 && gone === 0) return null;
  const name = (i: number) => (images.length > 1 ? `Open image ${i + 1} of ${images.length}` : 'Open image');
  const close = () => {
    const from = open;
    setOpen(undefined);
    requestAnimationFrame(() => row.current?.querySelectorAll<HTMLElement>('.tool-image')[from ?? 0]?.focus());
  };
  const opened = open === undefined ? undefined : held.current.get(images[open].path);
  return (
    <div ref={row} className={className}>
      {images.map((image, i) => {
        const entry = held.current.get(image.path);
        if (entry?.state === 'missing') return <MissingImage key={image.path} />;
        return (
          <button
            key={image.path}
            type="button"
            className={entry?.state === 'ready' ? 'sent-image tool-image' : 'sent-image tool-image tool-image-pending'}
            aria-label={name(i)}
            disabled={entry?.state !== 'ready'}
            onClick={() => setOpen(i)}
          >
            {entry?.state === 'ready' ? <img src={entry.url} alt="" /> : <span className="tool-image-blank" />}
          </button>
        );
      })}
      {Array.from({ length: gone }, (_, i) => (
        <MissingImage key={i} />
      ))}
      {open !== undefined && opened?.state === 'ready' && (
        <ImageViewer
          image={{
            name: title ?? images[open].path.split('/').pop() ?? 'Image',
            mime: opened.image.mime,
            data: bytesBase64(new Uint8Array(opened.image.bytes)),
          }}
          onClose={close}
        />
      )}
    </div>
  );
}

/** The tile in place of a picture that cannot be had. */
const MissingImage = () => <span className="tool-image-missing">Image not found</span>;
