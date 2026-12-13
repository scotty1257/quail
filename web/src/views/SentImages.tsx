import { type ReactNode, useRef, useState } from 'react';
import { dataUrl, sniffMime } from '../attachment';
import { ImageViewer } from './ImageViewer';

/**
 * The images that went with one of the owner's messages, under its bubble. Each is a button that opens it in the
 * viewer, to look at only: what was sent cannot be marked up after the fact.
 */
export function SentImages({ images }: { images?: string[] }): ReactNode {
  const [open, setOpen] = useState<number>();
  const row = useRef<HTMLDivElement>(null);
  if (!images?.length) return null;
  const pictures = images.map((data, i) => ({
    data,
    mime: sniffMime(data),
    name: images.length > 1 ? `Image ${i + 1} of ${images.length}` : 'Image',
  }));
  const close = () => {
    const from = open;
    setOpen(undefined);
    // The keyboard goes back to the thumbnail the viewer was opened from.
    requestAnimationFrame(() => row.current?.querySelectorAll<HTMLElement>('.sent-image')[from ?? 0]?.focus());
  };
  return (
    <div ref={row} className="sent-images">
      {pictures.map((picture, i) => (
        <button
          key={i}
          type="button"
          className="sent-image"
          aria-label={images.length > 1 ? `Open image ${i + 1} of ${images.length}` : 'Open image'}
          onClick={() => setOpen(i)}
        >
          <img src={dataUrl(picture)} alt="" />
        </button>
      ))}
      {open !== undefined && <ImageViewer image={pictures[open]} onClose={close} />}
    </div>
  );
}
