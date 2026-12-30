import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { useAppShellMobile } from '@astryxdesign/core/AppShell';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type Next, useFocusAfter, useFocusAfterRow } from '../focus';
import { Copy, Download, EditPencil, Refresh, Trash, Xmark } from '../icons';
import {
  canDrawNow,
  columnsFor,
  drawnPart,
  isShown,
  jobSize,
  type PictureBoxState,
  type PictureJobView,
  type PicturesStore,
  type PictureView,
  type Placed,
  pictureFileName,
  shownWords,
  statusWords,
  wallOf,
} from '../pictures';
import type { Route } from '../router';
import { DrawingBar, StopDrawing, TryAgain } from './Drawing';
import { NothingYet } from './Nest';
import { OpenPicture, type PictureDeeds } from './OpenPicture';
import { focusWords, type PasteBridge, PictureAsk, type ReadPicture } from './PictureAsk';
import { DrawingsSaid, oncePerPress, PictureFrame, UNREAD, useAsk, usePictures, useThumb } from './PictureFrame';
import { ErrorLine, LoadError, Loading, Page } from './page';
import { RowMore, useRowMenu } from './RowMenu';

/** What a refused copy says. */
const NOT_COPIED = 'The picture could not be copied. Use Save as… instead.';

/**
 * The pictures drawn on this Mac: the box to ask for one, those being drawn, and every one there is. `show` and `edit`
 * name the picture a conversation sent the owner here for.
 */
export function PicturesPage({
  store,
  show,
  edit,
  bridge,
  read,
}: {
  store: PicturesStore;
  bridge?: PasteBridge;
  read?: ReadPicture;
} & Pick<Extract<Route, { page: 'pictures' }>, 'show' | 'edit'>): ReactNode {
  const state = usePictures(store);
  const { pictures, jobs, missing, folder, error, more, previews } = state;
  const canDraw = canDrawNow(state);
  const words = useRef<HTMLTextAreaElement>(null);
  const [failure, fail] = useState<string>();
  const [box, onBox] = useBox(store);
  const [openId, setOpenId] = useState<string>();
  /** Opens a picture, or closes the open one. What failed for the last one is not said of the next. */
  const open = useCallback((id?: string) => {
    fail(undefined);
    setOpenId(id);
  }, []);
  const [asking, setAsking] = useState<string>();
  const ask = useAsk(fail);
  const toWords = useCallback(() => words.current, []);

  const deeds = useMemo<PictureDeeds>(
    () => ({
      edit: (id) => {
        open(undefined);
        onBox({ source: { id } });
        // After the dialog has given the focus back.
        requestAnimationFrame(() => focusWords(words.current));
      },
      again: (id) => {
        open(undefined);
        ask(async () => {
          await store.again(id);
          document.querySelector('[role="main"]')?.scrollTo({ top: 0 });
        });
      },
      copy: (id) => {
        fail(undefined);
        return copyPicture(store, id).then(
          () => true,
          () => {
            fail(NOT_COPIED);
            return false;
          },
        );
      },
      save: (picture) => {
        fail(undefined);
        ask(() => savePicture(store, picture));
      },
      remove: setAsking,
    }),
    [store, ask, onBox, open],
  );

  // Once per picture named: the page can be open already when a conversation in another window sends the owner here.
  useEffect(() => {
    if (edit && canDraw) deeds.edit(edit);
  }, [edit, canDraw, deeds]);
  const isLoaded = pictures !== undefined;
  useEffect(() => {
    if (show && isLoaded) requestAnimationFrame(() => focusTile(show));
  }, [show, isLoaded]);

  const close = () => {
    const last = openId;
    open(undefined);
    // To the picture that was looked at last, which the arrow keys may have changed.
    requestAnimationFrame(() => last && focusTile(last));
  };
  const remove = (id: string) => {
    setAsking(undefined);
    fail(undefined);
    ask(async () => {
      const [before, after] = besides(store.get().pictures, id);
      await store.remove(id);
      setOpenId((shown) => (shown === id ? (after ?? before) : shown));
      if (store.box.source && 'id' in store.box.source && store.box.source.id === id) onBox({ source: undefined });
    });
  };

  const shown = jobs.filter((job) => isShown(job, state));
  return (
    <Page title="Pictures" page="pictures" width="wide">
      <LoadError what="the pictures" error={error} onRetry={store.refresh} next={toWords} />
      <ErrorLine text={openId === undefined ? failure : undefined} onDismiss={() => fail(undefined)} next={toWords} />
      {canDraw && (
        <PictureAsk store={store} box={box} onBox={onBox} words={words} bridge={bridge} read={read} fail={fail} />
      )}
      {missing.length > 0 && <MissingFiles files={missing} />}
      {shown.length > 0 && <Line jobs={shown} store={store} canDraw={canDraw} ask={ask} fail={fail} next={toWords} />}
      <DrawingsSaid jobs={jobs} />
      {!isLoaded && !error && <Loading text="Loading pictures…" />}
      {pictures?.length === 0 && shown.length === 0 && canDraw && (
        <NothingYet text="Nothing drawn yet. Describe a picture above; it is drawn on this Mac and stays here." />
      )}
      {pictures !== undefined && pictures.length > 0 && (
        <Wall
          pictures={pictures}
          previews={previews}
          store={store}
          deeds={deeds}
          canDraw={canDraw}
          onOpen={open}
          last={toWords}
        />
      )}
      {more && (
        <Text type="supporting" display="block" className="pictures-more">
          {`Older pictures are in ${folder}.`}
        </Text>
      )}
      <OpenPicture
        store={store}
        pictures={pictures ?? []}
        id={openId}
        deeds={deeds}
        canDraw={canDraw}
        failure={failure}
        onDismiss={() => fail(undefined)}
        onShow={open}
        onClose={close}
      />
      <AlertDialog
        isOpen={asking !== undefined}
        onOpenChange={(isOpen) => !isOpen && setAsking(undefined)}
        title="Delete this picture?"
        description="It can’t be brought back."
        actionLabel="Delete"
        actionVariant="destructive"
        onAction={() => asking && remove(asking)}
      />
    </Page>
  );
}

/** The box, kept in the store so that another page looked at in between costs none of it. */
function useBox(store: PicturesStore): [PictureBoxState, (change: Partial<PictureBoxState>) => void] {
  const [box, setBox] = useState(store.box);
  const change = useCallback(
    (part: Partial<PictureBoxState>) => {
      store.box = { ...store.box, ...part };
      setBox(store.box);
    },
    [store],
  );
  return [box, change];
}

/** The pictures before and after one, by id. */
function besides(pictures: readonly PictureView[] = [], id: string): [before?: string, after?: string] {
  const at = pictures.findIndex((picture) => picture.id === id);
  return at < 0 ? [] : [pictures[at - 1]?.id, pictures[at + 1]?.id];
}

function focusTile(id: string): void {
  const tile = document.getElementById(tileId(id));
  tile?.focus({ preventScroll: true });
  tile?.scrollIntoView({ block: 'nearest' });
}

const tileId = (id: string) => `picture-${id}`;

/** Puts a picture on the clipboard as a PNG. The bytes are promised, so that the write starts within the press. */
async function copyPicture(store: PicturesStore, id: string): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': store.full(id) })]);
}

/** How long the address of a saved picture stays good: the app asks where to put it before it reads it. */
const SAVE_MS = 60_000;

async function savePicture(store: PicturesStore, picture: PictureView): Promise<void> {
  const url = URL.createObjectURL(await store.full(picture.id));
  const link = document.createElement('a');
  link.href = url;
  link.download = pictureFileName(picture.prompt);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), SAVE_MS);
}

/** What stands in the box's place while the model's files are not all there. */
function MissingFiles({ files }: { files: readonly string[] }): ReactNode {
  const [one] = files.length === 1 ? files : [];
  return (
    <Card padding={5}>
      <Text display="block" weight="medium">
        {one
          ? 'A file is missing, so nothing can be drawn yet.'
          : 'Some files are missing, so nothing can be drawn yet.'}
      </Text>
      <ul className="pictures-missing-files">
        {files.map((file) => (
          <li key={file}>
            <code>{file}</code>
          </li>
        ))}
      </ul>
      <Text type="supporting" display="block">
        The steps are in docs/guide/pictures.md. This page looks again when you come back to it.
      </Text>
    </Card>
  );
}

/** What is asked of the engine for a drawing, and where its refusals go. */
interface LineParts {
  store: PicturesStore;
  canDraw: boolean;
  ask: (what: () => Promise<unknown>) => void;
  fail: (message: string) => void;
  /** What takes the focus of a button that goes. */
  next: Next;
}

/** The drawings under way, in their order, and those that failed. */
function Line({ jobs, ...parts }: { jobs: readonly PictureJobView[] } & LineParts): ReactNode {
  const { isMobile } = useAppShellMobile();
  return (
    <ul className="picture-line" data-narrow={isMobile ? '' : undefined} aria-label="Being drawn">
      {jobs.map((job) => (
        <li key={job.id} className="picture-job" data-state={job.state}>
          {job.state === 'failed' ? <FailedJob job={job} {...parts} /> : <ActiveJob job={job} {...parts} />}
        </li>
      ))}
    </ul>
  );
}

function ActiveJob({ job, store, fail, next }: { job: PictureJobView } & LineParts): ReactNode {
  const isDrawn = job.state === 'drawing';
  return (
    <>
      {isDrawn && (
        <span className="picture-job-image">
          <PictureFrame size={jobSize(job)} preview={job.progress?.preview} drawn={drawnPart(job)} />
        </span>
      )}
      <div className="picture-job-about">
        <JobWords job={job} />
        {isDrawn && <DrawingBar job={job} />}
        <Text type="supporting" display="block" className="picture-job-status">
          {statusWords(job)}
        </Text>
      </div>
      <StopDrawing job={job} store={store} fail={fail} next={next} />
    </>
  );
}

function FailedJob({ job, store, canDraw, ask, next }: { job: PictureJobView } & LineParts): ReactNode {
  const away = useRef<HTMLButtonElement>(null);
  useFocusAfter(away, next);
  return (
    <>
      <div className="picture-job-about">
        <JobWords job={job} />
        <Text display="block" className="picture-job-error">
          {job.error ?? 'The picture could not be drawn.'}
        </Text>
      </div>
      <span className="picture-job-deeds">
        {canDraw && store.canRetry(job) && <TryAgain onRetry={() => ask(() => store.retry(job))} next={next} />}
        <IconButton
          ref={away}
          variant="ghost"
          size="sm"
          label="Dismiss"
          tooltip="Dismiss"
          icon={<Icon icon={Xmark} />}
          onClick={() => store.dismiss(job.id)}
        />
      </span>
    </>
  );
}

const JobWords = ({ job }: { job: PictureJobView }) => (
  <p className="picture-job-words" dir="auto">
    {shownWords(job)}
  </p>
);

// The wall

/** The gap between two pictures (--spacing-3), which the places are worked out with. */
const WALL_GAP = 12;
/** The wall's width before the page has measured it, and where nothing can be measured. */
const UNMEASURED_PX = 1088;

/** An element's width, known before the page is first drawn, so the pictures never stand in the wrong places. */
function useMeasured(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(UNMEASURED_PX);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return width;
}

/** Tells an element when it comes near the view and when it leaves. */
type WatchNear = (el: Element, tell: (isNear: boolean) => void) => () => void;

/** How far from the view a picture is read, so that a scroll at a usual pace finds it there. */
const NEAR = '800px 0px';

/** One observer for the whole wall. Its root is the shell's own scroller: a margin on the window would not reach past it. */
function useWatchNear(wall: RefObject<HTMLElement | null>): WatchNear {
  const tellers = useRef(new Map<Element, (isNear: boolean) => void>());
  const observer = useRef<IntersectionObserver>(undefined);
  useEffect(() => () => observer.current?.disconnect(), []);
  return useCallback(
    (el, tell) => {
      observer.current ??= new IntersectionObserver(
        (entries) => {
          for (const entry of entries) tellers.current.get(entry.target)?.(entry.isIntersecting);
        },
        { root: wall.current?.closest('[role="main"]') ?? null, rootMargin: NEAR },
      );
      const watch = observer.current;
      tellers.current.set(el, tell);
      watch.observe(el);
      return () => {
        tellers.current.delete(el);
        watch.unobserve(el);
      };
    },
    [wall],
  );
}

/** Every picture, the newest first. */
function Wall({
  pictures,
  previews,
  ...tile
}: {
  pictures: readonly PictureView[];
  previews: ReadonlyMap<string, string>;
} & Pick<TileProps, 'store' | 'deeds' | 'canDraw' | 'onOpen' | 'last'>): ReactNode {
  const wall = useRef<HTMLUListElement>(null);
  const width = useMeasured(wall);
  const watchNear = useWatchNear(wall);
  const { tiles, height } = useMemo(
    () => wallOf(pictures, { width, columns: columnsFor(width), gap: WALL_GAP }),
    [pictures, width],
  );
  return (
    <ul ref={wall} className="picture-wall" aria-label="Pictures" style={{ height }}>
      {pictures.map((picture, i) => (
        <Tile
          key={picture.id}
          picture={picture}
          {...tiles[i]}
          preview={previews.get(picture.id)}
          watchNear={watchNear}
          {...tile}
        />
      ))}
    </ul>
  );
}

interface TileProps extends Placed {
  picture: PictureView;
  /** The last preview of one that was drawn while the page looked. */
  preview?: string;
  store: PicturesStore;
  deeds: PictureDeeds;
  /** Whether the model's files are there, without which it can't be edited or drawn again. */
  canDraw: boolean;
  onOpen: (id: string) => void;
  watchNear: WatchNear;
  /** What takes the focus once the last picture is deleted. */
  last: Next;
}

/** How much of the words a tile's button is named by; the opened picture has all of them. */
const NAMED_BY = 160;

const tileName = (picture: PictureView): string => {
  const words = shownWords(picture);
  return words.length > NAMED_BY ? `${words.slice(0, NAMED_BY).trimEnd()}…` : words;
};

/**
 * One picture on the wall, a button that opens it. Its words and what can be done with it show over it while it is
 * pointed at or has the keyboard; far from the view it is the button alone, so a wall of hundreds stays quick.
 */
const Tile = memo(function Tile({
  picture,
  preview,
  store,
  deeds,
  canDraw,
  onOpen,
  watchNear,
  last,
  left,
  top,
  width,
  height,
}: TileProps): ReactNode {
  const { id } = picture;
  const row = useRef<HTMLLIElement>(null);
  const [isNear, setNear] = useState(false);
  useEffect(() => {
    const el = row.current;
    // One that holds the keyboard keeps its buttons, however far it is scrolled away.
    return el
      ? watchNear(el, (near) => setNear((was) => near || (was && el.contains(document.activeElement))))
      : undefined;
  }, [watchNear]);
  useFocusAfterRow(row, last);
  const thumb = useThumb(store, id, isNear);
  const items = (): DropdownMenuOption[] => [
    { label: 'Copy', icon: Copy, onClick: () => void deeds.copy(id) },
    { label: 'Save as…', icon: Download, onClick: () => deeds.save(picture) },
    { type: 'divider' },
    { label: 'Delete', icon: Trash, onClick: () => deeds.remove(id) },
  ];
  const { row: handlers, menu } = useRowMenu('Picture', () => [
    ...(canDraw
      ? [
          { label: 'Edit', icon: EditPencil, onClick: () => deeds.edit(id) },
          { label: 'Draw again', icon: Refresh, onClick: () => deeds.again(id) },
        ]
      : []),
    ...items(),
  ]);
  const onPress = () => {
    if (thumb.failed === 'unread') thumb.again();
    onOpen(id);
  };
  return (
    <li ref={row} className="picture-tile" data-row="picture" style={{ left, top, width, height }} {...handlers}>
      <button type="button" id={tileId(id)} className="picture-open" aria-label={tileName(picture)} onClick={onPress}>
        <PictureFrame size={picture} preview={preview} drawn={1} src={thumb.url}>
          {thumb.failed && (
            <span className="picture-gone">{thumb.failed === 'gone' ? 'Picture not found' : UNREAD}</span>
          )}
        </PictureFrame>
      </button>
      {isNear && (
        <div className="picture-caption">
          {/* The button over it is named by the same words. */}
          <p className="picture-caption-words" dir="auto" aria-hidden="true">
            {tileName(picture)}
          </p>
          <div className="picture-caption-deeds">
            {canDraw && (
              <>
                <Button
                  className="picture-deed"
                  size="sm"
                  variant="ghost"
                  label="Edit"
                  onClick={() => deeds.edit(id)}
                />
                <Button
                  className="picture-deed"
                  size="sm"
                  variant="ghost"
                  label="Draw again"
                  onKeyDown={oncePerPress}
                  onClick={() => deeds.again(id)}
                />
              </>
            )}
            <RowMore label="More" className="picture-deed" items={items()} />
          </div>
        </div>
      )}
      {menu}
    </li>
  );
});
