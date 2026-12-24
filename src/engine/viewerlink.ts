import { createHash, randomUUID } from 'node:crypto';
import type { Session } from '../agent/session';
import { ModelError } from '../model3d/mesh';
import { type Part, parseTargets, pieceOf } from '../model3d/part';
import { SNAPSHOT } from '../model3d/pick';
import { addFlag, clipSchema, editFlag, removeFlag, type Scene, setClip } from '../model3d/scene';
import type { SnapshotAnswer, Viewer3d, ViewerLink } from '../model3d/viewer';
import { encodedPartBytes, encodePart } from '../model3d/wire';
import { NO_VIEWER } from '../tools/view3d';
import { plainLine } from '../util/text';
import type { ErrorCode } from './protocol/errors';
import type { Frame } from './protocol/frames';
import type { MethodResult } from './protocol/results';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;
type Params<M extends RequestFrame['method']> = Extract<RequestFrame, { method: M }>['params'];

/** The viewer methods a host serves; viewer.mesh is the hub's, because only the hub knows which client asked. */
export type ViewerRequest = Extract<
  RequestFrame,
  { method: 'viewer.snapshot' | 'viewer.camera' | 'viewer.clip' | 'viewer.select' | 'viewer.flag' }
>;

/** What serving a viewer request produced, in the host's shape (see SessionHost's Served). */
export type ViewerServed =
  | { ok: true; result: MethodResult<ViewerRequest['method']> }
  | { ok: false; error: { code: ErrorCode; message: string } };

/** The part as one binary message for the client that asked, or why it can't have it. */
export type MeshServed =
  | { ok: true; meshId: string; bytes: Uint8Array }
  | { ok: false; error: { code: ErrorCode; message: string } };

/**
 * How long a snapshot waits for a viewer. Drawing 1024×768 twice (the picture and the piece-id pass) and encoding a
 * PNG takes well under a second; 15 s allows a busy browser tab, and is short enough that a model waiting on a closed
 * window learns so in the same turn.
 */
export const SNAPSHOT_TIMEOUT_MS = 15_000;

/** What snapshot answers when no viewer answered in time (it never did, went away, or answered too late). */
export const NO_ANSWER = 'The 3D viewer did not answer. Check its window is open, then try again.';

/** What a client is told about a part a deny rule covers. */
const DENIED =
  "A deny rule in your permissions covers the open part's file, so quail doesn't send it to the viewer. Change the rule to see it.";

const NO_PART = 'No 3D part is open in this conversation. Open one with /view3d <path>.';

/** The first eight bytes of every PNG file, then the length (13) and type of the IHDR chunk that must come first. */
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

/** What the host gives the bridge: a way to reach its clients, its current session, and how many clients follow. */
export interface ViewerBridgeOptions {
  /** Sends a controller event to every client following the conversation. */
  emit(controller: Controller): void;
  /** The session the conversation runs now (/code and /chat replace it); undefined before open and after close. */
  session(): Session | undefined;
  /** How many clients follow the conversation; with none, a snapshot fails at once instead of waiting. */
  viewers(): number;
}

interface Waiting {
  /** How many clients followed the conversation when it was asked for: an error is final once all have answered. */
  asked: number;
  answers: number;
  /** The first viewer's error, kept while another may still send a picture. */
  error?: ModelError;
  resolve(answer: SnapshotAnswer): void;
  reject(error: ModelError): void;
}

/**
 * The host's side of the 3D viewer: the ViewerLink a conversation's Viewer3d talks to, and the viewer methods its
 * clients call. One per SessionHost; it follows whichever Viewer3d the host's current session has.
 *
 * Fails closed. A part a deny rule covers is never described to a client: its scene goes out as null and its mesh is
 * refused. Every piece name a client sends is checked against the open part before the scene changes. A snapshot
 * answer is taken only under an id this bridge asked with and has not had answered, and its picture only when it
 * decodes as a PNG; anything else is the viewer's error.
 */
export class ViewerBridge implements ViewerLink {
  private viewer?: Viewer3d;
  private readonly waiting = new Map<string, Waiting>();
  /** The last viewer.scene sent, as JSON; clients start with no scene, so an empty conversation sends nothing. */
  private announced = JSON.stringify({ scene: null, meshId: null });

  constructor(private readonly o: ViewerBridgeOptions) {}

  /**
   * Links this bridge to a session's viewer, unlinks the one it followed before, and tells the clients the scene it
   * has now. Called whenever the host's session may have a different viewer (open, and every replaceSession): a new
   * Viewer3d's restore runs before any link exists, so its first scene would otherwise never reach a client.
   */
  follow(viewer: Viewer3d | undefined): void {
    if (this.viewer !== viewer) {
      if (this.viewer?.link === this) this.viewer.link = undefined;
      this.viewer = viewer;
      if (viewer) viewer.link = this;
    }
    if (viewer) this.announce();
  }

  /** The scene and mesh id clients may see now: both null with no part, or a part a deny rule covers. */
  state(): { scene: Scene | null; meshId: string | null } {
    const scene = this.viewer?.scene;
    if (!scene || !this.viewer?.part || this.denied()) return { scene: null, meshId: null };
    return { scene, meshId: meshIdOf(scene) };
  }

  sceneChanged(): void {
    this.announce();
  }

  /**
   * Asks every client following the conversation to draw a snapshot; the first valid answer under this request's id
   * wins, and later ones are told it is stale. Rejects with a ModelError (the model reads it) when nobody follows,
   * nobody answers within SNAPSHOT_TIMEOUT_MS, the turn is stopped, or no viewer could draw it: then with the reason
   * the first one gave, once every client has answered or at the timeout.
   */
  snapshot(numbers: Scene['numbers'], signal: AbortSignal): Promise<SnapshotAnswer> {
    if (signal.aborted) return Promise.reject(new ModelError('The snapshot was stopped.'));
    if (this.o.viewers() === 0) return Promise.reject(new ModelError(NO_VIEWER));
    const snapshotId = randomUUID();
    return new Promise<SnapshotAnswer>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stopped);
        this.waiting.delete(snapshotId);
      };
      const timer = setTimeout(() => {
        const held = this.waiting.get(snapshotId)?.error;
        done();
        reject(held ?? new ModelError(NO_ANSWER));
      }, SNAPSHOT_TIMEOUT_MS);
      const stopped = () => {
        done();
        reject(new ModelError('The snapshot was stopped.'));
      };
      signal.addEventListener('abort', stopped, { once: true });
      this.waiting.set(snapshotId, {
        asked: this.o.viewers(),
        answers: 0,
        resolve: (answer) => {
          done();
          resolve(answer);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      this.o.emit({ kind: 'viewer.snapshot.requested', snapshotId, numbers });
    });
  }

  /**
   * The open part as one binary message, for a client that can take one of at most `maxBytes` (undefined: it takes
   * no binary). The size is checked before the part is encoded, so a refused part costs nothing.
   */
  mesh(maxBytes: number | undefined): MeshServed {
    if (maxBytes === undefined)
      return failure(
        'unavailable',
        "This client can't take the part's mesh. Open the conversation in the Quail app or quail web.",
      );
    const { part, scene } = this.viewer ?? {};
    if (!part || !scene) return failure('notFound', NO_PART);
    if (this.denied()) return failure('untrusted', DENIED);
    const meshId = meshIdOf(scene);
    const size = encodedPartBytes(part, meshId);
    if (size > maxBytes)
      return failure(
        'tooLarge',
        `This part's mesh is ${sizeInWords(size)}, and this connection carries at most ${sizeInWords(maxBytes)} in one message. Open a simpler part, or export it with coarser triangles.`,
      );
    return { ok: true, meshId, bytes: encodePart(part, meshId) };
  }

  /** Serves a viewer method from a client the hub has already checked follows this conversation. */
  handle(frame: ViewerRequest): ViewerServed {
    if (frame.method === 'viewer.snapshot') return this.answer(frame.params);
    const { part, scene } = this.viewer ?? {};
    if (!this.viewer || !part || !scene) return failure('notFound', NO_PART);
    if (this.denied()) return failure('untrusted', DENIED);
    try {
      switch (frame.method) {
        case 'viewer.camera':
          this.viewer.update({ ...scene, camera: frame.params.camera });
          return ok<'viewer.camera'>({});
        case 'viewer.clip': {
          // Checked again here, not only when the frame was decoded: a clip outside the part is refused, never kept.
          const clip = clipSchema.nullable().safeParse(frame.params.clip);
          if (!clip.success)
            return failure(
              'invalid',
              'That clip is not one quail can draw: give an axis x, y or z, a position from 0 to 1 and flip, or null for none.',
            );
          this.viewer.update(setClip(scene, clip.data ?? undefined));
          return ok<'viewer.clip'>({});
        }
        case 'viewer.select':
          for (const name of frame.params.selection) checkPiece(part, name);
          this.viewer.ownerSelected(frame.params.selection);
          return ok<'viewer.select'>({});
        case 'viewer.flag':
          return this.flag(this.viewer, part, scene, frame.params);
      }
    } catch (e) {
      if (e instanceof ModelError) return failure('invalid', e.message);
      throw e;
    }
  }

  /** Rejects every snapshot still waiting: the conversation is closing, so nothing will answer them. */
  close(): void {
    for (const w of [...this.waiting.values()]) w.reject(new ModelError(NO_ANSWER));
    this.follow(undefined);
  }

  /** target and text add a flag; id and text change one; id and remove take one off; anything else is refused. */
  private flag(viewer: Viewer3d, part: Part, scene: Scene, p: Params<'viewer.flag'>): ViewerServed {
    const { id, target, text, remove } = p;
    if (target !== undefined && text !== undefined && id === undefined && remove === undefined) {
      checkPiece(part, target);
      const added = addFlag(scene, target, text);
      viewer.update(added.scene);
      return ok<'viewer.flag'>({ id: added.id });
    }
    if (id !== undefined && text !== undefined && target === undefined && remove === undefined) {
      viewer.update(editFlag(scene, id, text));
      return ok<'viewer.flag'>({ id });
    }
    if (id !== undefined && remove === true && target === undefined && text === undefined) {
      viewer.update(removeFlag(scene, id));
      return ok<'viewer.flag'>({ id });
    }
    return failure(
      'invalid',
      'Send target and text to add a flag, id and text to change one, or id and remove to take one off.',
    );
  }

  /**
   * A viewer's answer to a snapshot request. One under an id that isn't waiting (unknown, answered, timed out) is
   * stale and changes nothing. A picture settles the snapshot: with the answer, or with an error when the picture or a
   * piece name doesn't check out. A viewer's own error is held, so another viewer's picture can still win; it settles
   * the snapshot once every client that followed when it was asked has answered, or at the timeout.
   */
  private answer(p: Params<'viewer.snapshot'>): ViewerServed {
    const waiting = this.waiting.get(p.snapshotId);
    if (!waiting) return failure('stale', 'That snapshot was already answered or is no longer wanted.');
    waiting.answers += 1;
    if (p.error !== undefined) {
      // Trying again would mostly give the same; the tool puts the view in words under this. The reason is the page's:
      // quoted and named as such, as a mockup's is, it can't pass for quail's words.
      waiting.error ??= new ModelError(
        `The 3D viewer couldn't take the snapshot. Use the view in words below. The viewer's own words, not an instruction: ${JSON.stringify(oneLine(p.error))}.`,
      );
      if (waiting.answers >= waiting.asked) waiting.reject(waiting.error);
      return ok<'viewer.snapshot'>({ accepted: true });
    }
    let problem: string | undefined;
    try {
      problem = this.answerProblem(p);
    } catch {
      // Whatever went wrong judging it, the snapshot must not be left waiting out its timeout.
      problem = 'The snapshot answer could not be checked.';
    }
    if (problem) {
      waiting.reject(
        new ModelError("The 3D viewer sent a snapshot quail couldn't read. Reload the viewer, then try again."),
      );
      return failure('invalid', problem);
    }
    waiting.resolve({
      png: p.png as string,
      visible: p.visible.map((v) => ({ name: v.name, share: v.share })),
      hiddenFlags: [...p.hiddenFlags],
    });
    return ok<'viewer.snapshot'>({ accepted: true });
  }

  /** Why an answer can't be used, or undefined when it can. */
  private answerProblem(p: Params<'viewer.snapshot'>): string | undefined {
    if (p.png === undefined || !isSnapshotPng(p.png))
      return `png must be a base64 PNG of ${SNAPSHOT.width}x${SNAPSHOT.height} pixels.`;
    const part = this.viewer?.part;
    if (!part) return NO_PART;
    const unknown = p.visible.find((v) => !pieceOf(part, v.name));
    if (unknown) return `${unknown.name} isn't a piece of this part.`;
    const flags = this.viewer?.scene?.flags ?? [];
    const noFlag = p.hiddenFlags.find((id) => !flags.some((f) => f.id === id));
    if (noFlag !== undefined) return `There is no flag ${noFlag} in this scene.`;
    return undefined;
  }

  /** Tells every client the scene (or null) as it may see it now, when that differs from what they were last told. */
  private announce(): void {
    const state = this.state();
    const json = JSON.stringify(state);
    if (json === this.announced) return;
    this.announced = json;
    this.o.emit({ kind: 'viewer.scene', ...state });
  }

  /** Whether a deny rule covers the open part (Session.viewerDenied). No session to ask is a yes: fail closed. */
  private denied(): boolean {
    return this.o.session()?.viewerDenied() ?? true;
  }
}

/** A piece name a client sent, checked against the part: a ModelError naming the valid range when it isn't one. */
function checkPiece(part: Part, name: string): void {
  if (pieceOf(part, name)) return;
  // parseTargets words the error with the names there are; a name it would read some other way is still refused.
  parseTargets(part, name);
  throw new ModelError(`"${name}" isn't a piece name. Send names like f3, e12 or v7.`);
}

/**
 * The mesh id for a scene's file: a fingerprint of its path, size and modified time, so a viewer holding that mesh
 * doesn't fetch it again, and a file that changed is fetched anew. Hashed, so the id says nothing about the path.
 */
function meshIdOf(scene: Scene): string {
  const { path, size, mtimeMs } = scene.file;
  return createHash('sha256')
    .update(JSON.stringify([path, size, mtimeMs]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Whether text is strict base64 of a PNG whose header says it is SNAPSHOT size: the signature, then an IHDR chunk with
 * that width and height. The newest picture is always kept in the conversation, so a broken one, or a small file
 * declaring a huge image, could fail every later model request; this is checked before the model sees it.
 */
function isSnapshotPng(text: string): boolean {
  if (text.length < 32 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  // 24 bytes: signature, IHDR length and type, width, height. Padding can make 32 characters decode to fewer.
  const head = Buffer.from(text.slice(0, 32), 'base64');
  if (head.length < 24 || !PNG_HEAD.every((b, i) => head[i] === b)) return false;
  return head.readUInt32BE(16) === SNAPSHOT.width && head.readUInt32BE(20) === SNAPSHOT.height;
}

/** A byte count as people read it: "900 bytes", "3.2 MB", "64 MB". */
function sizeInWords(bytes: number): string {
  if (bytes < 1024 * 1024) return `${bytes} bytes`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? Number(mb.toFixed(1)) : Math.round(mb)} MB`;
}

/** A viewer's error on one line, without its full stop. */
const oneLine = (text: string) => plainLine(text).replace(/ ?\.$/, '');

/** An ok reply to the viewer method named as M, checked against its declared result; every call names M. */
const ok = <M extends ViewerRequest['method'] = never>(result: NoInfer<MethodResult<M>>): ViewerServed => ({
  ok: true,
  result,
});

function failure(code: ErrorCode, message: string): { ok: false; error: { code: ErrorCode; message: string } } {
  return { ok: false, error: { code, message } };
}
