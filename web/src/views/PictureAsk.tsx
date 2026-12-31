import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { dataUrl, isPicture } from '../attachment';
import { imageFiles, pasteSource } from '../capture';
import type { DesktopBridge } from '../desktop';
import { dropHint, takeDroppedFiles } from '../filedrop';
import { useFocusAfter } from '../focus';
import { Plus, Xmark } from '../icons';
import { pictureToEdit } from '../picturecanvas';
import {
  drawingTime,
  MEGAPIXELS,
  type PictureBoxState,
  type PictureMegapixels,
  type PictureQuality,
  type PictureShape,
  type PictureSource,
  type PicturesStore,
  QUALITIES,
  SHAPES,
  wordsOver,
} from '../pictures';
import { takeFiles } from './Composer';
import { useThumb } from './PictureFrame';
import { usePending } from './page';

/** The part of the app's bridge a paste may need: Chromium hands the page no file that was copied in Finder. */
export type PasteBridge = Pick<DesktopBridge, 'clipboardImages'>;

/** Makes a file ready to be edited (pictureToEdit); the tests, which have no canvas, pass their own. */
export type ReadPicture = typeof pictureToEdit;

const NO_PICTURE = 'That is not a picture. Choose a PNG or JPEG file.';
const unreadable = (name: string) => `Quail can’t read ${name}. Open it in Preview, export it as a PNG, and add that.`;

/**
 * The picture to edit, from a file that was chosen, dropped or pasted anywhere on the page while the box is there: it
 * is made small enough to send first. The last one given is the one that counts.
 */
function useTakesPicture({
  bridge,
  read,
  onSource,
  fail,
}: {
  bridge?: PasteBridge;
  read: ReadPicture;
  onSource: (source: PictureSource) => void;
  fail: (message: string) => void;
}): { isReading: boolean; take: (files: readonly File[]) => void } {
  const [isReading, setReading] = useState(false);
  const nth = useRef(0);
  const take = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const file = files.find(isPicture);
    if (!file) return fail(NO_PICTURE);
    const mine = ++nth.current;
    setReading(true);
    const made = await read(file).catch(() => undefined);
    if (mine !== nth.current) return;
    setReading(false);
    if (made) onSource({ name: file.name, ...made });
    else fail(unreadable(file.name));
  };
  const latest = useRef(take);
  latest.current = take;
  useEffect(() => takeDroppedFiles((data) => void latest.current([...data.files])), []);
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!e.clipboardData || document.querySelector('dialog[open]')) return;
      const files = [...e.clipboardData.files];
      const types = [...e.clipboardData.types];
      const from = pasteSource({ files, types, bridge: typeof bridge?.clipboardImages === 'function' });
      if (from === 'default') return;
      e.preventDefault();
      if (from === 'event') return void latest.current(files);
      bridge?.clipboardImages?.().then(
        (images) => void latest.current(imageFiles(images)),
        () => {}, // the clipboard held nothing for this page
      );
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [bridge]);
  return { isReading, take: (files) => void take(files) };
}

/** Gives the box the keyboard with its words selected, so that typing replaces them and an arrow key keeps them. */
export function focusWords(words: HTMLTextAreaElement | null): void {
  words?.focus();
  words?.select();
}

/**
 * What to draw: the words, a picture to change, the shape, the quality and the size. ⌘↵ draws from anywhere in the box.
 * The words and the picture stay after it, since the next one is often the same with a small change.
 */
export function PictureAsk({
  store,
  box,
  onBox,
  words,
  bridge,
  read = pictureToEdit,
  fail,
}: {
  store: PicturesStore;
  box: PictureBoxState;
  onBox: (change: Partial<PictureBoxState>) => void;
  words: RefObject<HTMLTextAreaElement | null>;
  bridge?: PasteBridge;
  read?: ReadPicture;
  fail: (message: string) => void;
}): ReactNode {
  const id = useId();
  const { isMobile } = useAppShellMobile();
  const add = useRef<HTMLButtonElement>(null);
  const [, run] = usePending();
  const { isReading, take } = useTakesPicture({ bridge, read, onSource: (source) => onBox({ source }), fail });
  const isDragged = useSyncExternalStore(dropHint.subscribe, dropHint.get, () => undefined) !== undefined;
  const over = wordsOver(box.words);
  const canDraw = box.words.trim() !== '' && over === 0 && !isReading;

  const draw = () => {
    if (!canDraw) return;
    const { shape, quality, megapixels, source } = box;
    const from = source && ('id' in source ? { picture: source.id } : { image: source.data });
    run(async () => {
      // Before the request: words typed until its reply would be selected, and replaced by the next key.
      focusWords(words.current);
      const size = megapixels && { megapixels };
      await store.draw({ prompt: box.words, shape, quality, ...size, ...(from && { from }) });
    }).catch((e: Error) => fail(e.message));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.repeat || isImeKeyEvent(e.nativeEvent)) return;
    e.preventDefault();
    draw();
  };

  return (
    <form
      className="picture-ask"
      data-narrow={isMobile ? '' : undefined}
      data-dropping={isDragged ? '' : undefined}
      onKeyDown={onKeyDown}
      onSubmit={(e) => {
        e.preventDefault();
        draw();
      }}
    >
      <label className="sr-only" htmlFor={id}>
        Describe a picture
      </label>
      <textarea
        ref={words}
        id={id}
        className="picture-words"
        dir="auto"
        rows={2}
        placeholder={isDragged ? 'Drop a picture to edit it' : 'Describe a picture'}
        value={box.words}
        aria-describedby={over > 0 ? `${id}-over` : undefined}
        aria-invalid={over > 0 || undefined}
        onChange={(e) => onBox({ words: e.target.value })}
      />
      {over > 0 && (
        <Text id={`${id}-over`} type="supporting" display="block" role="status" className="picture-over">
          {`The description is too long by ${over} ${over === 1 ? 'character' : 'characters'}. Shorten it to draw.`}
        </Text>
      )}
      <div className="picture-choices">
        {box.source ? (
          <SourcePill
            store={store}
            source={box.source}
            onRemove={() => onBox({ source: undefined })}
            next={() => add.current}
          />
        ) : (
          <AddPicture button={add} isReading={isReading} onFiles={take} />
        )}
        {/* An edit has the proportions of the picture it changes. */}
        {!box.source && (
          <SegmentedControl
            className="picture-choice"
            layout={isMobile ? 'fill' : 'hug'}
            label="Shape"
            value={box.shape}
            onChange={(shape) => onBox({ shape: shape as PictureShape })}
          >
            {SHAPES.map(({ value, label }) => (
              <SegmentedControlItem key={value} value={value} label={label} />
            ))}
          </SegmentedControl>
        )}
        <SegmentedControl
          className="picture-choice"
          layout={isMobile ? 'fill' : 'hug'}
          label="Quality"
          value={box.quality}
          onChange={(quality) => onBox({ quality: quality as PictureQuality })}
        >
          {QUALITIES.map(({ value, label }) => (
            <SegmentedControlItem key={value} value={value} label={label} />
          ))}
        </SegmentedControl>
        <SegmentedControl
          className="picture-choice"
          layout={isMobile ? 'fill' : 'hug'}
          label="Size"
          value={String(box.megapixels ?? 1)}
          onChange={(size) => onBox({ megapixels: Number(size) as PictureMegapixels })}
        >
          {MEGAPIXELS.map(({ value, label }) => (
            <SegmentedControlItem key={value} value={String(value)} label={label} />
          ))}
        </SegmentedControl>
        <Text type="supporting" className="picture-time" role="status">
          {drawingTime(box.quality, box.megapixels ?? 1)}
        </Text>
        <Button type="submit" variant="primary" label="Draw" tooltip="Draw (⌘↵)" isDisabled={!canDraw} />
      </div>
    </form>
  );
}

function AddPicture({
  button,
  isReading,
  onFiles,
}: {
  button: RefObject<HTMLButtonElement | null>;
  isReading: boolean;
  onFiles: (files: readonly File[]) => void;
}): ReactNode {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={picker} type="file" accept="image/*" hidden onChange={(e) => onFiles(takeFiles(e.target))} />
      <Button
        ref={button}
        variant="secondary"
        icon={<Icon icon={Plus} />}
        label={isReading ? 'Adding the picture…' : 'Add a picture to edit'}
        onClick={() => picker.current?.click()}
      />
    </>
  );
}

/** The picture that will be edited, small, with the way to take it out again. */
function SourcePill({
  store,
  source,
  onRemove,
  next,
}: {
  store: PicturesStore;
  source: PictureSource;
  onRemove: () => void;
  next: () => HTMLElement | null;
}): ReactNode {
  const pill = useRef<HTMLSpanElement>(null);
  useFocusAfter(pill, next);
  return (
    <span ref={pill} className="picture-source">
      {'id' in source ? (
        <LibrarySource key={source.id} store={store} id={source.id} />
      ) : (
        <img className="picture-source-image" src={dataUrl(source)} alt="" />
      )}
      <span className="picture-source-words">Editing this picture</span>
      <IconButton
        variant="ghost"
        size="sm"
        label="Remove the picture to edit"
        tooltip="Remove"
        icon={<Icon icon={Xmark} />}
        onClick={onRemove}
      />
    </span>
  );
}

function LibrarySource({ store, id }: { store: PicturesStore; id: string }): ReactNode {
  const { url } = useThumb(store, id);
  return url ? (
    <img className="picture-source-image" src={url} alt="" />
  ) : (
    <span className="picture-source-image" aria-hidden="true" />
  );
}
