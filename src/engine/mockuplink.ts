import { randomUUID } from 'node:crypto';
import type { MockupLink, Mockups, PictureAnswer } from '../mockup/mockups';
import { matchingPictureSize, type PictureSize } from '../mockup/picture';
import {
  emptyStore,
  type Letter,
  MODEL_PICTURE_SIDE,
  MockupError,
  type MockupSummary,
  summaryOf,
  versionOf,
  WIDTHS,
} from '../mockup/store';
import { plainLine, withoutUnseen } from '../util/text';
import { Asked, type ClientId } from './asked';
import { type KeepPlace, keepMockup } from './mockupkeep';
import type { ErrorCode } from './protocol/errors';
import type { Frame } from './protocol/frames';
import type { MethodResult } from './protocol/results';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Params<M extends RequestFrame['method']> = Extract<RequestFrame, { method: M }>['params'];
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

/** The Mockups pane's methods, which a host serves for a client the hub has checked follows the conversation. */
export type MockupRequest = Extract<
  RequestFrame,
  { method: 'mockup.html' | 'mockup.picture' | 'mockup.open' | 'mockup.pick' | 'mockup.point' | 'mockup.keep' }
>;

/** What serving a mockup request produced, in the host's shape (see SessionHost's Served). */
export type MockupServed =
  | { ok: true; result: MethodResult<MockupRequest['method']> }
  | { ok: false; error: { code: ErrorCode; message: string } };

/** What the host gives the bridge, as for the 3D viewer's ViewerBridge. */
export interface MockupBridgeOptions {
  /** Sends a controller event to every client following the conversation. */
  emit(controller: Controller): void;
  /** The clients that follow the conversation; with none, a picture is not asked for at all. */
  viewers(): readonly ClientId[];
  /** The host's current session, whose folder, rules and /undo a Keep uses; absent, Keep is refused. */
  session(): KeepPlace | undefined;
}

const NO_MOCKUPS = 'This conversation has no mockups.';

/**
 * How long a picture waits for a pane. A pane fetches the page, lays it out in a frame of its own and draws it, which
 * takes a second or two in a busy tab; it gives up itself after 10 s (web/src/mockup/pictures.ts), so 15 s is enough
 * for its own error to arrive, and short enough that the model learns about a closed pane in the same turn. The 3D
 * viewer's snapshot waits as long.
 */
export const PICTURE_TIMEOUT_MS = 15_000;

/** What a picture rejects with when no pane answered in time (it never did, went away, or answered too late). */
export const NO_PANE_ANSWER = 'The Mockups pane did not answer. Check it is open, then look again.';

/** What a picture rejects with when the pane's answer didn't check out; the model never sees what it sent. */
export const UNREADABLE_PICTURE =
  "The Mockups pane sent a picture quail couldn't read. Reload the pane, then look again.";

const STOPPED = 'The picture was stopped.';

/** The first eight bytes of every PNG file, then the length (13) and type of the IHDR chunk that must come first. */
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

/** The last twelve bytes of every whole PNG file: the empty IEND chunk, its type and its CRC. */
const PNG_END = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

/** What the model reads in place of an outline that isn't one the shell writes. */
export const UNREADABLE_OUTLINE = "(the page sent an outline quail couldn't read)";

/** A JSON string literal: what outlineOf writes every label as. */
const QUOTED = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const LABEL = (missing: string) => `(?:${QUOTED}|\\(${missing}\\))`;
const OVERFLOW = String.raw`(?: \(overflows the width by \d{1,7} px\))?`;

/**
 * One line of an outline as web/src/mockup/outline.ts writes it: two spaces per level, then an element with its label
 * as a JSON string (or the words for none), then whether it overflows the page. The page line and the closing count
 * stand alone. Everything an outline says arrives from the frame, whose script the model wrote and which can post an
 * outline of its own; held to this grammar, the page's words can only ever sit inside quotes.
 */
const OUTLINE_LINE = new RegExp(
  [
    String.raw`^Page \d{1,7} × \d{1,7} px$`,
    String.raw`^… and \d{1,7} more$`,
    `^(?:  )*(?:${[
      `heading [1-6] ${LABEL('empty')}`,
      `(?:button|link|select|textarea) ${LABEL('no label')}`,
      `input [a-z-]{1,20} ${LABEL('no label')}`,
      `image ${LABEL('no alt')}`,
      `[a-z][a-z0-9-]{0,40}(?: ${QUOTED})?`,
    ].join('|')})${OVERFLOW}$`,
  ].join('|'),
);

/**
 * The outline as the pane sent it when every line is one outlineOf writes, with a space for each character in a label
 * that a reader would not see; otherwise UNREADABLE_OUTLINE, whole.
 */
export function checkedOutline(text: string): string {
  if (text === '') return text;
  const lines = text.split('\n');
  return lines.every((line) => OUTLINE_LINE.test(line)) ? lines.map(withoutUnseen).join('\n') : UNREADABLE_OUTLINE;
}

interface Waiting {
  /** The version's width in CSS px when it was asked for, which the picture must be drawn at. */
  width: number;
  asked: Asked;
  /** A pane's error, kept while another may still send a picture: the first with an outline, or else the last. */
  error?: PictureAnswer;
  resolve(answer: PictureAnswer): void;
  reject(error: MockupError): void;
}

/**
 * The host's side of the Mockups pane: the MockupLink a conversation's Mockups talks to, and the mockup methods its
 * clients call. One per SessionHost; it follows whichever Mockups the host's current session has.
 *
 * Fails closed. Every set and letter a client names is checked against the store before anything changes, and one
 * that isn't there is refused with the store unchanged. Clients get the store's summary, never its pages: a page is
 * fetched with mockup.html, one version per reply. Nothing a client sends here is the model's or the mockup's: each
 * method is one of the pane's own buttons, and a point's words are quoted as the mockup page's in <context>.
 */
export class MockupBridge implements MockupLink {
  private mockups?: Mockups;
  private readonly waiting = new Map<string, Waiting>();
  /** The files Keep asked about, by real path: a hash of what each held then, which Replace may write over. */
  private readonly askedToReplace = new Map<string, string>();
  /** The last summary sent, as JSON; clients start with none, so a conversation with no mockups sends nothing. */
  private announced = JSON.stringify(summaryOf(emptyStore()));

  constructor(private readonly o: MockupBridgeOptions) {}

  /**
   * Links this bridge to a session's mockups, unlinks the ones it followed before, and tells the clients the summary
   * it has now. Called whenever the host's session may have other mockups (open, and every replaceSession): a resumed
   * store is restored before any link exists, so its summary would otherwise never reach a client.
   */
  follow(mockups: Mockups | undefined): void {
    if (this.mockups !== mockups) {
      if (this.mockups?.link === this) this.mockups.link = undefined;
      this.mockups = mockups;
      if (mockups) mockups.link = this;
    }
    if (mockups) this.changed(summaryOf(mockups.store));
  }

  /** The summary clients may see now, for the attach snapshot. */
  state(): MockupSummary {
    return summaryOf(this.mockups?.store ?? emptyStore());
  }

  /** Tells every client the summary, when it differs from the one they were last told. */
  changed(summary: MockupSummary): void {
    const json = JSON.stringify(summary);
    if (json === this.announced) return;
    this.announced = json;
    this.o.emit({ kind: 'mockups.changed', mockups: summary });
  }

  canDraw(): boolean {
    return this.o.viewers().length > 0;
  }

  /**
   * Asks every client following the conversation to draw a version; the first valid answer under this request's id
   * wins, and later ones are told it is stale. Rejects with a MockupError (the model reads it) when nobody follows,
   * nobody answers within PICTURE_TIMEOUT_MS, the answer can't be read, or the turn is stopped. A pane's own error
   * (no picture was possible) resolves, with the outline, so the model still gets that.
   */
  picture(set: string, letter: Letter, signal: AbortSignal): Promise<PictureAnswer> {
    if (signal.aborted) return Promise.reject(new MockupError(STOPPED));
    const mockups = this.mockups;
    if (!mockups) return Promise.reject(new MockupError(NO_MOCKUPS));
    if (!this.canDraw()) return Promise.reject(new MockupError(NO_PANE_ANSWER));
    let width: number;
    let name: string;
    try {
      const found = versionOf(mockups.store, set, letter);
      width = WIDTHS[found.version.width];
      name = found.set.name;
    } catch (e) {
      return Promise.reject(e);
    }
    const pictureId = randomUUID();
    return new Promise<PictureAnswer>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stopped);
        this.waiting.delete(pictureId);
      };
      const timer = setTimeout(() => {
        const held = this.waiting.get(pictureId)?.error;
        done();
        if (held) resolve(held);
        else reject(new MockupError(NO_PANE_ANSWER));
      }, PICTURE_TIMEOUT_MS);
      const stopped = () => {
        done();
        reject(new MockupError(STOPPED));
      };
      signal.addEventListener('abort', stopped, { once: true });
      this.waiting.set(pictureId, {
        width,
        asked: new Asked(this.o.viewers()),
        resolve: (answer) => {
          done();
          resolve(answer);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      this.o.emit({ kind: 'mockup.picture.requested', pictureId, set: name, letter });
    });
  }

  /** Serves a mockup method from the client `from`, which the hub has already checked follows this conversation. */
  async handle(frame: MockupRequest, from: ClientId): Promise<MockupServed> {
    if (frame.method === 'mockup.picture') return this.answer(frame.params, from);
    const mockups = this.mockups;
    if (!mockups) return failure('notFound', NO_MOCKUPS);
    const { set, letter } = frame.params;
    try {
      // Checked before anything changes: the store's own words name the sets or the letters there are.
      versionOf(mockups.store, set, letter);
    } catch (e) {
      if (!(e instanceof MockupError)) throw e;
      const missing = frame.method === 'mockup.html' || frame.method === 'mockup.keep';
      return failure(missing ? 'notFound' : 'invalid', e.message);
    }
    switch (frame.method) {
      case 'mockup.html': {
        const page = mockups.html(set, letter);
        if (!page) return failure('notFound', NO_MOCKUPS);
        return ok<'mockup.html'>(page);
      }
      case 'mockup.open':
        mockups.ownerOpened(set, letter);
        return ok<'mockup.open'>({});
      case 'mockup.pick':
        mockups.ownerPicked(set, letter);
        return ok<'mockup.pick'>({});
      case 'mockup.point': {
        const { tag, text, path } = frame.params;
        mockups.ownerPointed({ set, letter, tag, text, path });
        return ok<'mockup.point'>({});
      }
      case 'mockup.keep':
        return this.keep(frame.params);
    }
  }

  /**
   * The owner's Keep button: saves the version by write_file's rules (keepMockup), into the folder of the session
   * these mockups belong to. Refusals are invalid replies whose words the pane shows as they are.
   */
  private async keep(p: Params<'mockup.keep'>): Promise<MockupServed> {
    const place = this.o.session();
    if (!place || place.mockups !== this.mockups) return failure('notFound', NO_MOCKUPS);
    const outcome = await keepMockup({
      place,
      set: p.set,
      letter: p.letter,
      path: p.path,
      overwrite: p.overwrite === true,
      asked: this.askedToReplace,
    });
    if ('refused' in outcome) return failure('invalid', outcome.refused);
    return ok<'mockup.keep'>(outcome);
  }

  /** Rejects every picture still waiting and unlinks the conversation's mockups: it is closing. */
  close(): void {
    for (const w of [...this.waiting.values()]) w.reject(new MockupError(NO_PANE_ANSWER));
    this.follow(undefined);
  }

  /**
   * A pane's answer to a picture request. One under an id that isn't waiting (unknown, answered, timed out) is stale
   * and changes nothing. A picture settles it: with the picture and the outline, or with an error (and an invalid
   * reply) when the PNG doesn't check out. A pane's own error is held, so another pane's picture can still win; it
   * settles the request once no client that was asked may still send one (Asked), or at the timeout. An outline that
   * isn't one outlineOf writes is replaced whole (checkedOutline).
   */
  private answer(p: Params<'mockup.picture'>, from: ClientId): MockupServed {
    const waiting = this.waiting.get(p.pictureId);
    if (!waiting) return failure('stale', 'That picture was already answered or is no longer wanted.');
    if (p.error !== undefined) {
      if (!waiting.error?.outline) waiting.error = { outline: checkedOutline(p.outline), error: oneLine(p.error) };
      if (waiting.asked.cannotDraw(from, this.o.viewers())) waiting.resolve(waiting.error);
      return ok<'mockup.picture'>({ accepted: true });
    }
    let size: PictureSize | undefined;
    try {
      size = p.png === undefined ? undefined : pngSize(p.png, waiting.width, p.contentHeight);
    } catch {
      // Whatever went wrong judging it, the picture must not be left waiting out its timeout.
      size = undefined;
    }
    if (!size || p.png === undefined) {
      waiting.reject(new MockupError(UNREADABLE_PICTURE));
      return failure(
        'invalid',
        `png must be a whole base64 PNG of the page ${waiting.width} px wide and contentHeight tall, scaled so its longer side is at most 1024 pixels.`,
      );
    }
    waiting.resolve({ outline: checkedOutline(p.outline), png: p.png, size });
    return ok<'mockup.picture'>({ accepted: true });
  }
}

/**
 * The sizes of a picture of a page `width` CSS px wide and `contentHeight` tall, when `text` is strict base64 of a
 * whole PNG (its signature, an IHDR chunk first, the IEND chunk last) exactly the size the shell draws for that page
 * (matchingPictureSize, so 1 to 1024 pixels a side); undefined when it isn't, or no height was sent. The newest
 * picture is always kept in the conversation, so a broken one, or a small file declaring a huge image, could fail
 * every later model request; this is checked before the model sees it.
 */
function pngSize(text: string, width: number, contentHeight: number | undefined): PictureSize | undefined {
  if (contentHeight === undefined) return undefined;
  if (text.length < 32 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return undefined;
  const bytes = Buffer.from(text, 'base64');
  // 24 bytes: signature, IHDR length and type, width, height; then the 12-byte IEND chunk ends the file.
  if (bytes.length < 24 + PNG_END.length || !PNG_HEAD.every((b, i) => bytes[i] === b)) return undefined;
  const end = bytes.length - PNG_END.length;
  if (!PNG_END.every((b, i) => bytes[end + i] === b)) return undefined;
  const pngWidth = bytes.readUInt32BE(16);
  const pngHeight = bytes.readUInt32BE(20);
  if (pngWidth < 1 || pngHeight < 1 || pngWidth > MODEL_PICTURE_SIDE || pngHeight > MODEL_PICTURE_SIDE)
    return undefined;
  return matchingPictureSize(width, contentHeight, pngWidth, pngHeight);
}

/** A pane's error on one line, without its full stop, so it reads as part of the sentence it is put in. */
const oneLine = (text: string) => plainLine(text).replace(/ ?\.$/, '');

/** An ok reply to the mockup method named as M, checked against its declared result; every call names M. */
const ok = <M extends MockupRequest['method'] = never>(result: NoInfer<MethodResult<M>>): MockupServed => ({
  ok: true,
  result,
});

function failure(code: ErrorCode, message: string): { ok: false; error: { code: ErrorCode; message: string } } {
  return { ok: false, error: { code, message } };
}
