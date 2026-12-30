import { Button } from '@astryxdesign/core/Button';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useRef, useState } from 'react';
import { bytesBase64 } from '../attachment';
import { messageBox, type Next, useFocusAfter } from '../focus';
import {
  drawnPart,
  jobSize,
  type PictureJobView,
  type PicturesStore,
  type PictureView,
  shownWords,
  statusWords,
  tookWords,
} from '../pictures';
import type { Route } from '../router';
import { ImageViewer } from './ImageViewer';
import { DrawingsSaid, PictureFrame, type Read, useAsk, useFullPicture, usePictures } from './PictureFrame';

/** What a conversation needs to show a drawing: the pictures, and the way to their page. */
export interface PicturesHere {
  store: PicturesStore;
  go: (route: Route) => void;
}

/** How far a drawing is, as a bar. A screen reader finds the words of the line under it as its value. */
export function DrawingBar({ job }: { job: PictureJobView }): ReactNode {
  const part = drawnPart(job);
  return (
    <div className="picture-bar">
      <ProgressBar
        label="Drawing"
        isLabelHidden
        value={Math.round((part ?? 0) * 100)}
        isIndeterminate={part === undefined}
        formatValueLabel={() => statusWords(job)}
      />
    </div>
  );
}

/** Stops a drawing. One under way ends a moment later, so the button says that it was heard; `next` takes its focus. */
export function StopDrawing({
  job,
  store,
  fail,
  next,
}: {
  job: PictureJobView;
  store: PicturesStore;
  fail: (message: string) => void;
  next: Next;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [isStopping, setStopping] = useState(false);
  useFocusAfter(button, next);
  const stop = () => {
    if (isStopping) return;
    setStopping(true);
    store.stop(job.id).catch((e: Error) => {
      setStopping(false);
      fail(e.message);
    });
  };
  return (
    <Button
      ref={button}
      variant="secondary"
      size="sm"
      label={isStopping ? 'Stopping…' : 'Stop'}
      // Not disabled: that would drop the keyboard's focus before the drawing has gone.
      aria-disabled={isStopping || undefined}
      onClick={stop}
    />
  );
}

const NOTHING = () => {};

/**
 * A drawing that /image asked for, where the command stands in the conversation: how far it is, then the picture with
 * what can be done with it. What is asked for from here, once more or after it failed, is drawn under it. `fallback`
 * stands there for one the engine no longer lists, since a drawing is only known for an hour after it ended.
 */
export function DrawingView({
  job: id,
  pictures,
  fallback = null,
  onError = NOTHING,
}: {
  job: string;
  pictures: PicturesHere;
  fallback?: ReactNode;
  onError?: (message: string) => void;
}): ReactNode {
  const { store } = pictures;
  const state = usePictures(store);
  const job = state.jobs.find((j) => j.id === id);
  const follows = state.follows.get(id) ?? [];
  const isReplaced = job?.state === 'failed' && follows.length > 0;
  return (
    <>
      {job ? !isReplaced && <DrawingFigure job={job} pictures={pictures} fail={onError} /> : fallback}
      {follows.map((next) => (
        <DrawingView key={next} job={next} pictures={pictures} onError={onError} />
      ))}
    </>
  );
}

interface FigureProps {
  job: PictureJobView;
  pictures: PicturesHere;
  fail: (message: string) => void;
}

function DrawingFigure({ job, pictures, fail }: FigureProps): ReactNode {
  return (
    <div className="drawing" data-page="pictures">
      <DrawingBody job={job} pictures={pictures} fail={fail} />
      <DrawingsSaid jobs={[job]} />
    </div>
  );
}

function DrawingBody({ job, pictures, fail }: FigureProps): ReactNode {
  const { store } = pictures;
  const { previews, pictures: library } = usePictures(store);
  const ask = useAsk(fail);
  const { picture } = job;
  const isDeleted = picture !== undefined && library !== undefined && !library.some((p) => p.id === picture.id);
  const full = useFullPicture(store, isDeleted ? undefined : picture?.id);
  switch (job.state) {
    case 'stopped':
      return <DrawingLine text="Stopped." />;
    case 'failed':
      return (
        <div className="drawing-failed">
          <DrawingLine text={job.error ?? 'The picture could not be drawn.'} />
          {store.canRetry(job) && <TryAgain onRetry={() => ask(() => store.retry(job))} />}
        </div>
      );
    case 'done':
      if (!picture || isDeleted || full.isGone) return <DrawingLine text="This picture was deleted." />;
      return (
        <>
          <OpenablePicture picture={picture} read={full} preview={previews.get(picture.id)} />
          <PictureActions job={job} picture={picture} pictures={pictures} ask={ask} />
        </>
      );
    default:
      return (
        <>
          <span className="drawing-picture">
            <PictureFrame size={jobSize(job)} preview={job.progress?.preview} drawn={drawnPart(job)} />
          </span>
          {job.state === 'drawing' && <DrawingBar job={job} />}
          <div className="drawing-status">
            <DrawingLine text={statusWords(job)} />
            <StopDrawing job={job} store={store} fail={fail} next={messageBox} />
          </div>
        </>
      );
  }
}

/** A line of small quiet words about a drawing. */
const DrawingLine = ({ text }: { text: string }) => (
  <Text type="supporting" display="block">
    {text}
  </Text>
);

/** Asks for a drawing that failed once more. It goes with the line that says why, so it hands its focus on. */
export function TryAgain({ onRetry, next = messageBox }: { onRetry: () => void; next?: Next }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, next);
  return <Button ref={button} variant="secondary" size="sm" label="Try again" onClick={onRetry} />;
}

/** The picture in a conversation, a button that opens it large, to look at. */
function OpenablePicture({
  picture,
  read,
  preview,
}: {
  picture: PictureView;
  read: Read;
  preview?: string;
}): ReactNode {
  const [opened, setOpened] = useState<string>();
  const words = shownWords(picture);
  const open = async () => {
    if (read.blob) setOpened(bytesBase64(new Uint8Array(await read.blob.arrayBuffer())));
  };
  return (
    <>
      <button
        type="button"
        className="drawing-picture"
        aria-label={`Open picture: ${words}`}
        onClick={() => void open()}
      >
        <PictureFrame size={picture} preview={preview} drawn={1} src={read.url} />
      </button>
      {opened !== undefined && (
        <ImageViewer image={{ name: words, mime: 'image/png', data: opened }} onClose={() => setOpened(undefined)} />
      )}
    </>
  );
}

function PictureActions({
  job,
  picture,
  pictures: { store, go },
  ask,
}: {
  job: PictureJobView;
  picture: PictureView;
  pictures: PicturesHere;
  ask: (what: () => Promise<unknown>) => void;
}): ReactNode {
  const { id, ms } = picture;
  return (
    <div className="drawing-about">
      <div className="drawing-actions">
        <DrawingLine text={`Drawn on this Mac in ${tookWords(ms)}`} />
        <div className="drawing-deeds">
          <Button
            className="drawing-action"
            variant="ghost"
            size="sm"
            label="Edit"
            onClick={() => go({ page: 'pictures', edit: id })}
          />
          <Button
            className="drawing-action"
            variant="ghost"
            size="sm"
            label="Draw again"
            onClick={() => ask(() => store.again(id, job.id))}
          />
          <Button
            className="drawing-action"
            variant="ghost"
            size="sm"
            label="Show in Pictures"
            onClick={() => go({ page: 'pictures', show: id })}
          />
        </div>
      </div>
      <DrawingLine text="The chat model hasn’t seen this picture or its description." />
    </div>
  );
}
