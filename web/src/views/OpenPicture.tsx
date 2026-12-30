import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Dialog } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import type { KeyboardEvent, ReactNode } from 'react';
import { NavArrowLeft, NavArrowRight, Xmark } from '../icons';
import { madeAt, type PicturesStore, type PictureView, QUALITIES, shownWords, tookWords } from '../pictures';
import { useCopied } from '../usecopied';
import { TryAgain } from './Drawing';
import { oncePerPress, PictureFrame, UNREAD, useFullPicture, useThumb } from './PictureFrame';
import { ErrorLine } from './page';

/** What can be done with a picture of the library, from its tile and with it opened. */
export interface PictureDeeds {
  edit: (id: string) => void;
  again: (id: string) => void;
  /** Resolves with whether the clipboard took it. */
  copy: (id: string) => Promise<boolean>;
  save: (picture: PictureView) => void;
  /** Asks first. */
  remove: (id: string) => void;
}

/**
 * One picture, large, beside what it was drawn from and what can be done with it. The arrow keys go to the one before
 * and after it on the wall, and Escape closes it.
 */
export function OpenPicture({
  store,
  pictures,
  id,
  deeds,
  canDraw,
  failure,
  onDismiss,
  onShow,
  onClose,
}: {
  store: PicturesStore;
  /** The library, newest first. */
  pictures: readonly PictureView[];
  /** The picture that is open; none closes the dialog. */
  id?: string;
  deeds: PictureDeeds;
  /** Whether the model's files are there, without which nothing can be edited or drawn again. */
  canDraw: boolean;
  /** Why the last thing asked of the picture failed: the page under the dialog can't be read. */
  failure?: string;
  onDismiss: () => void;
  onShow: (id: string) => void;
  onClose: () => void;
}): ReactNode {
  const { isMobile } = useAppShellMobile();
  const at = pictures.findIndex((picture) => picture.id === id);
  const picture = at === -1 ? undefined : pictures[at];
  const go = (by: number) => {
    const next = pictures[at + by];
    if (next) onShow(next.id);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    go(e.key === 'ArrowLeft' ? -1 : 1);
  };
  return (
    <Dialog
      className="open-picture"
      aria-label="Picture"
      isOpen={picture !== undefined}
      onOpenChange={(isOpen) => !isOpen && onClose()}
      purpose="info"
      padding={0}
      width={1200}
      maxHeight="calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - var(--spacing-8))"
      onKeyDown={onKeyDown}
    >
      {picture && (
        <div className="open-picture-parts" data-page="pictures" data-narrow={isMobile ? '' : undefined}>
          <LargePicture key={picture.id} store={store} picture={picture} />
          <div className="open-picture-side">
            <div className="open-picture-head">
              <IconButton
                variant="ghost"
                label="Newer picture"
                tooltip="Newer (←)"
                icon={<Icon icon={NavArrowLeft} />}
                aria-disabled={at === 0 || undefined}
                onClick={() => go(-1)}
              />
              <IconButton
                variant="ghost"
                label="Older picture"
                tooltip="Older (→)"
                icon={<Icon icon={NavArrowRight} />}
                aria-disabled={at === pictures.length - 1 || undefined}
                onClick={() => go(1)}
              />
              <IconButton
                variant="ghost"
                className="open-picture-close"
                label="Close"
                icon={<Icon icon={Xmark} />}
                onClick={onClose}
              />
            </div>
            <p className="open-picture-words" dir="auto" aria-live="polite">
              {shownWords(picture)}
            </p>
            <Facts picture={picture} pictures={pictures} onShow={onShow} />
            <ErrorLine text={failure} onDismiss={onDismiss} next={closeButton} />
            <Deeds picture={picture} deeds={deeds} canDraw={canDraw} />
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** What takes the focus of a part of the dialog that goes. */
const closeButton = () => document.querySelector<HTMLElement>('.open-picture-close');

/** The picture as it was drawn. Its small copy stands there while that is read, in the same place and size. */
function LargePicture({ store, picture }: { store: PicturesStore; picture: PictureView }): ReactNode {
  const thumb = useThumb(store, picture.id);
  const full = useFullPicture(store, picture.id);
  return (
    <div className="open-picture-well">
      {/* The small copy would lie over the words that say why there is no large one. */}
      <PictureFrame size={picture} under={full.failed ? undefined : thumb.url} src={full.url} alt={shownWords(picture)}>
        {full.failed === 'gone' && <span className="picture-gone">This picture is no longer in the library.</span>}
        {full.failed === 'unread' && (
          <span className="picture-gone">
            {UNREAD}
            <TryAgain onRetry={full.again} next={closeButton} />
          </span>
        )}
      </PictureFrame>
    </div>
  );
}

function Facts({
  picture,
  pictures,
  onShow,
}: {
  picture: PictureView;
  pictures: readonly PictureView[];
  onShow: (id: string) => void;
}): ReactNode {
  const { at, ms, width, height, quality, seed, hasSource } = picture;
  const from = pictures.find((p) => p.id === picture.from);
  const name = QUALITIES.find(({ value }) => value === quality)?.label.split(',')[0];
  return (
    <dl className="open-picture-facts">
      <dt>Made</dt>
      <dd>{madeAt(at, Date.now())}</dd>
      {(from || hasSource) && (
        <>
          <dt>From</dt>
          <dd>
            {from ? (
              <button type="button" className="open-picture-from" onClick={() => onShow(from.id)}>
                {shownWords(from)}
              </button>
            ) : (
              (picture.from && 'An earlier picture') || 'A picture you added'
            )}
          </dd>
        </>
      )}
      <dt>Size</dt>
      <dd>{`${width} × ${height}`}</dd>
      <dt>Quality</dt>
      <dd>{`${name}, drawn in ${tookWords(ms)}`}</dd>
      <dt>Seed</dt>
      <dd>{seed}</dd>
    </dl>
  );
}

function Deeds({
  picture,
  deeds,
  canDraw,
}: {
  picture: PictureView;
  deeds: PictureDeeds;
  canDraw: boolean;
}): ReactNode {
  const [copied, onCopied] = useCopied();
  const { id } = picture;
  return (
    <div className="open-picture-deeds">
      {canDraw && (
        <>
          <Button variant="primary" label="Edit this picture" onClick={() => deeds.edit(id)} />
          <Button variant="secondary" label="Draw again" onKeyDown={oncePerPress} onClick={() => deeds.again(id)} />
        </>
      )}
      <Button
        variant="secondary"
        label={copied ? 'Copied' : 'Copy'}
        onClick={() => void deeds.copy(id).then((isCopied) => isCopied && onCopied())}
      />
      <Button variant="secondary" label="Save as…" onClick={() => deeds.save(picture)} />
      <Button variant="secondary" label="Delete" onClick={() => deeds.remove(id)} />
    </div>
  );
}
