import {
  type Letter,
  MAX_PICTURE_CHARS,
  MAX_PICTURE_HEIGHT,
  MODEL_PICTURE_SIDE,
  type MockupSummary,
  WIDTHS,
} from '../../../src/mockup/limits';
import type { MockupSource } from './link';
import { acceptFromFrame, MOCKUP_FRAME_PATH, type ToShell } from './messages';

/**
 * How long a picture may take in the pane: fetching the page, laying it out, drawing it. Under the engine's 15 s
 * (PICTURE_TIMEOUT_MS), so the model hears the pane's own reason rather than that it didn't answer.
 */
export const PICTURE_TAKER_TIMEOUT_MS = 10_000;

/** What a frame that didn't finish in time is answered with. */
export const NOT_FINISHED = 'the page did not finish drawing';

/** The class that keeps a picture's frame out of sight while it still lays out and draws (app.css). */
export const OFFSCREEN_CLASS = 'mockup-offscreen';

/** The longest error the pane sends (the engine takes 300). */
const MAX_ERROR = 200;

const errorWords = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR);

/**
 * Answers the engine's picture requests for one conversation: for each, the version's page in a frame of its own (the
 * same sandboxed frame shell the pane draws in, at the version's width, out of sight but laid out), then its outline
 * and its picture, sent back under the request's id. Each request is answered once, also when the frame never
 * finishes (NOT_FINISHED after PICTURE_TAKER_TIMEOUT_MS) or the taker is stopped, and its frame is removed.
 *
 * What the frame sends is data the model wrote. Only messages from that frame's own window, in the shapes
 * acceptFromFrame allows, are read, never a point; the outline and picture are passed on for the engine, which checks
 * the PNG before the model sees it.
 */
export class PictureTaker {
  private summary?: MockupSummary;
  /** Drops each picture still being taken, without answering it. */
  private readonly dropping = new Set<() => void>();

  /** `host` is where the frames are put: an element in the page, such as its body. */
  constructor(
    private readonly source: MockupSource,
    private readonly host: HTMLElement,
  ) {}

  /**
   * Starts answering requests. The function it returns stops, removes the frames and answers nothing more: another
   * pane may still send a picture, and the engine's timeout says what happened when none does. An error from here
   * would only stand in the way of their answer.
   */
  start(): () => void {
    const stopSummary = this.source.onMockups((summary) => {
      this.summary = summary;
    });
    const stopRequests = this.source.onPictureRequest((r) => void this.take(r));
    return () => {
      stopSummary();
      stopRequests();
      for (const drop of [...this.dropping]) drop();
    };
  }

  /** The version's change time as the summary has it, so the page fetched is the one the pane shows. */
  private changedAt(set: string, letter: Letter): number {
    const found = this.summary?.sets.find((s) => s.name === set)?.versions.find((v) => v.letter === letter);
    return found?.changedAt ?? 0;
  }

  private async take({ pictureId, set, letter }: { pictureId: string; set: string; letter: Letter }): Promise<void> {
    const doc = this.host.ownerDocument;
    const win = doc.defaultView;
    if (!win) {
      this.source.answerPicture({ pictureId, outline: '', error: 'the pane has no window' });
      return;
    }
    const frame = doc.createElement('iframe');
    let outline: string | undefined;
    let picture: { png?: string; error?: string } | undefined;
    /** The page's height as the shell measured it when shown, which the engine checks the PNG's size against. */
    let contentHeight: number | undefined;
    let settled = false;

    /** Ends this picture: removes its frame and stops listening, then sends `answer` when there is one. */
    const finish = (answer?: { png?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', listen);
      frame.parentNode?.removeChild(frame);
      this.dropping.delete(drop);
      if (!answer) return;
      const height = answer.png && contentHeight !== undefined ? { contentHeight } : {};
      this.source.answerPicture({ pictureId, outline: outline ?? '', ...answer, ...height });
    };
    const end = (error: string) => finish({ error });
    const drop = () => finish();
    const timer = setTimeout(() => end(NOT_FINISHED), PICTURE_TAKER_TIMEOUT_MS);
    this.dropping.add(drop);

    const post = (message: ToShell) => frame.contentWindow?.postMessage(message, '*');
    let page: { html: string; width: keyof typeof WIDTHS } | undefined;
    const listen = (e: MessageEvent) => {
      const message = acceptFromFrame(e, frame.contentWindow, false);
      if (!message || !page) return;
      if (message.type === 'ready') post({ type: 'show', html: page.html, width: WIDTHS[page.width] });
      else if (message.type === 'shown' && contentHeight === undefined) {
        contentHeight = Math.max(1, Math.ceil(message.height));
        // The height the pane gives the same page, so what is drawn is laid out as the owner sees it.
        const height = Math.min(contentHeight, MAX_PICTURE_HEIGHT);
        frame.style.setProperty('height', `${height}px`);
        post({ type: 'outline', id: pictureId });
        post({
          type: 'picture',
          id: pictureId,
          maxSide: MODEL_PICTURE_SIDE,
          maxHeight: MAX_PICTURE_HEIGHT,
          maxChars: MAX_PICTURE_CHARS,
        });
      } else if (message.type === 'outline' && message.id === pictureId && outline === undefined) {
        outline = message.text;
      } else if (message.type === 'picture' && message.id === pictureId && picture === undefined) {
        picture = message.png ? { png: message.png } : { error: message.error ?? 'the frame sent no picture' };
      }
      if (outline !== undefined && picture) finish(picture);
    };

    try {
      page = await this.source.fetchHtml(set, letter, this.changedAt(set, letter));
    } catch (e) {
      end(`the pane could not fetch the page: ${errorWords(e)}`);
      return;
    }
    if (settled) return;
    win.addEventListener('message', listen);
    frame.className = OFFSCREEN_CLASS;
    frame.title = `Picture of mockup ${set} ${letter}`;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('inert', '');
    frame.style.setProperty('width', `${WIDTHS[page.width]}px`);
    frame.style.setProperty('height', '1px');
    frame.setAttribute('src', MOCKUP_FRAME_PATH);
    this.host.appendChild(frame);
  }
}
