import { basename, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Captured, CaptureList, CaptureSource, ImageFile } from '../web/src/desktop';

/**
 * Images from the main process for the composer: what the clipboard holds (an image, or image files copied in
 * Finder, which the page's paste event doesn't carry as files) and screenshots of a window or screen through
 * desktopCapturer. electron/main.ts hands in Electron's clipboard, nativeImage and desktopCapturer as the small
 * interfaces below, so this runs under plain Node in the tests.
 */

/** The extensions of the copied files that are read as images. nativeImage reads each of these on macOS. */
export const CLIPBOARD_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'heic',
  'heif',
  'tif',
  'tiff',
]);

/** At most this many copied files are read in one paste. */
export const MAX_CLIPBOARD_FILES = 8;

/** A copied file bigger than this is skipped before it is read: a photo is a few MB, a raw scan can be hundreds. */
export const MAX_CLIPBOARD_FILE_BYTES = 20 * 1024 * 1024;

/** An image as nativeImage gives one. */
export interface ImageLike {
  isEmpty(): boolean;
  toPNG(): Uint8Array;
}

/** An entry of Electron's clipboard (ClipboardItem): its types, and the data under one as a Blob. */
export interface ClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<unknown>;
}

/** What is read of Electron's clipboard: its entries, one per pasteboard item. */
export interface ClipboardLike {
  read(): Promise<ClipboardItemLike[]>;
}

/** What lstat says of a file. */
export interface FileStat {
  isFile(): boolean;
  size: number;
}

export interface ClipboardDeps {
  clipboard: ClipboardLike;
  /** lstat: throws for a file that is gone. A symlink is not a regular file to it, so it is skipped. */
  lstat(path: string): FileStat;
  /** nativeImage.createFromPath: an empty image for a file it can't read. */
  imageFromPath(path: string): ImageLike;
  /** nativeImage.createFromBuffer: an empty image for bytes it can't read. */
  imageFromBytes(bytes: Uint8Array): ImageLike;
}

/** The type under which Electron's clipboard carries a raw macOS pasteboard type. */
export function rawFormat(name: string): string {
  return `electron application/osclipboard;format="${name}"`;
}

/** macOS's list of the paths of the files copied in Finder, an XML plist. */
const FILENAMES = rawFormat('NSFilenamesPboardType');
/** One copied file's URL, on its own pasteboard item; often a file reference URL (`file:///.file/id=…`). */
const FILE_URL = rawFormat('public.file-url');
const URI_LIST = 'text/uri-list';

/**
 * The paths of the files copied in Finder: those in each NSFilenamesPboardType list (macOS's plist of every copied
 * file's path), then those of the file URLs and URI lists, each once. Anything that isn't an absolute local path is
 * left out; a file reference URL's path has no extension, so it is never read as an image.
 */
export function copiedFilePaths(texts: { filenames: readonly string[]; urls: readonly string[] }): string[] {
  const listed = texts.filenames.flatMap(plistStrings);
  const linked = texts.urls.flatMap(uriListPaths);
  return [...new Set([...listed, ...linked].filter((p) => p.length > 1 && isAbsolute(p)))];
}

/** The `<string>` entries of an XML plist, unescaped. A binary plist or anything else gives none. */
function plistStrings(plist: string): string[] {
  if (!plist.includes('<plist')) return [];
  return [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescapeXml(m[1]));
}

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return XML_ENTITIES[entity];
  });
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The local paths of a URL or a URI list (one per line, `#` lines are comments). */
function uriListPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'))
    .flatMap((line) => fileUrlPath(line) ?? []);
}

/** The local path a file URL names, or undefined for another host, another scheme or nonsense. */
function fileUrlPath(url: string): string | undefined {
  // The pasteboard's data can end in a NUL.
  const text = url.replace(/\0+$/, '').trim();
  try {
    if (new URL(text).protocol !== 'file:') return undefined;
    return fileURLToPath(text);
  } catch {
    return undefined;
  }
}

/**
 * The images to attach from the clipboard, as PNGs. Copied files win: Finder puts each file's icon on the clipboard
 * as an image too, so when files were copied only those that are images (by extension) are read, and the icon never
 * is. With no files, the clipboard's own image, through nativeImage so only an image goes back. Fails closed: a file
 * that is gone, isn't a regular file, is over MAX_CLIPBOARD_FILE_BYTES or comes out empty is skipped, an entry that
 * can't be read is passed over, and a clipboard that fails gives nothing.
 */
export async function readClipboardImages(deps: ClipboardDeps): Promise<ImageFile[]> {
  let items: ClipboardItemLike[];
  try {
    items = await deps.clipboard.read();
  } catch {
    return [];
  }
  const paths = copiedFilePaths({
    filenames: await textsOf(items, FILENAMES),
    urls: [...(await textsOf(items, FILE_URL)), ...(await textsOf(items, URI_LIST))],
  });
  if (paths.length > 0) return copiedImages(paths, deps);
  for (const bytes of await bytesOf(items, 'image/png')) {
    const pasted = safely(() => deps.imageFromBytes(bytes));
    if (pasted && !pasted.isEmpty()) return [pngFile('Pasted image.png', pasted)];
  }
  return [];
}

/** The data under `type` in every entry that has it, as bytes; an entry that fails to give it is passed over. */
async function bytesOf(items: readonly ClipboardItemLike[], type: string): Promise<Uint8Array[]> {
  const found: Uint8Array[] = [];
  for (const entry of items) {
    if (!entry.types.includes(type)) continue;
    try {
      const blob = await entry.getType(type);
      if (isBlob(blob)) found.push(new Uint8Array(await blob.arrayBuffer()));
    } catch {
      // Gone since the clipboard was listed, or never readable: nothing to read here.
    }
  }
  return found;
}

/** A Blob by shape: Electron's may not be this realm's Blob. */
function isBlob(value: unknown): value is { arrayBuffer(): Promise<ArrayBuffer> } {
  return typeof (value as { arrayBuffer?: unknown } | null)?.arrayBuffer === 'function';
}

async function textsOf(items: readonly ClipboardItemLike[], type: string): Promise<string[]> {
  const decoder = new TextDecoder();
  return (await bytesOf(items, type)).map((bytes) => decoder.decode(bytes));
}

function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function copiedImages(paths: string[], deps: ClipboardDeps): ImageFile[] {
  const images: ImageFile[] = [];
  for (const path of paths.filter(isImagePath).slice(0, MAX_CLIPBOARD_FILES)) {
    const file = copiedImage(path, deps);
    if (file) images.push(file);
  }
  return images;
}

function isImagePath(path: string): boolean {
  return CLIPBOARD_IMAGE_EXTENSIONS.has(extname(path).slice(1).toLowerCase());
}

function copiedImage(path: string, deps: ClipboardDeps): ImageFile | undefined {
  const stat = safely(() => deps.lstat(path));
  if (!stat?.isFile() || stat.size > MAX_CLIPBOARD_FILE_BYTES) return undefined;
  const read = safely(() => deps.imageFromPath(path));
  if (!read || read.isEmpty()) return undefined;
  return safely(() => pngFile(`${basename(path, extname(path))}.png`, read));
}

function pngFile(name: string, image: ImageLike): ImageFile {
  return { name, type: 'image/png', bytes: new Uint8Array(image.toPNG()) };
}

/**
 * The sentence the picker and a capture show without Screen Recording. macOS reads the grant when the app starts, so
 * it says to reopen Quail.
 */
export const SCREEN_RECORDING_ERROR =
  'Quail needs Screen Recording to take a screenshot. Turn Quail on in System Settings ▸ Privacy & Security ▸ Screen Recording, then quit and reopen Quail.';

/** The thumbnails' size in the picker: about a column of a grid in a dialog. */
const THUMBNAIL_SIZE = { width: 320, height: 240 };

/** The bound for a window's capture when no display is known. */
const FALLBACK_BOUND = { width: 4096, height: 4096 };

/** A window or screen as desktopCapturer gives one. */
export interface SourceLike {
  id: string;
  name: string;
  /** The screen's display, as a string of Display.id; empty for a window. */
  display_id: string;
  thumbnail: ImageLike & { toDataURL(): string };
}

/** A display as the screen module gives one. */
export interface DisplayLike {
  id: number;
  size: { width: number; height: number };
  scaleFactor: number;
}

type SourceKind = CaptureSource['kind'];

export interface CapturerDeps {
  /** systemPreferences.getMediaAccessStatus('screen'). */
  status(): string;
  getSources(o: { types: SourceKind[]; thumbnailSize: { width: number; height: number } }): Promise<SourceLike[]>;
  /** The media source ids of Quail's own windows (BrowserWindow.getMediaSourceId). */
  ownSourceIds(): string[];
  displays(): DisplayLike[];
}

/** What a page was last shown of a source, kept so a capture can find it again. */
interface Listed {
  kind: SourceKind;
  name: string;
  displayId: string;
}

/**
 * The Screenshot… picker's main-process side. A page may capture only a source from the latest list this gave that
 * same page, so a page can't name a window it wasn't shown (or one of Quail's own, which are never listed).
 */
export class ScreenCapture {
  private readonly listed = new Map<number, Map<string, Listed>>();

  constructor(private readonly deps: CapturerDeps) {}

  /** The windows and screens to pick from for page `contentsId`, screens first, with small thumbnails. */
  async sources(contentsId: number): Promise<CaptureList> {
    this.listed.delete(contentsId);
    const refused = await this.refusal();
    if (refused) return refused;
    let found: SourceLike[];
    try {
      found = await this.deps.getSources({ types: ['window', 'screen'], thumbnailSize: THUMBNAIL_SIZE });
    } catch (e) {
      return { ok: false, error: `Quail couldn't list the windows: ${messageOf(e)}` };
    }
    const own = new Set(this.deps.ownSourceIds().map(windowKey));
    const shown = found.filter((s) => !own.has(windowKey(s.id)));
    const sources = [
      ...shown.filter((s) => kindOf(s.id) === 'screen'),
      ...shown.filter((s) => kindOf(s.id) === 'window'),
    ];
    this.listed.set(contentsId, new Map(sources.map((s) => [s.id, listedOf(s)])));
    return {
      ok: true,
      sources: sources.map((s) => ({
        id: s.id,
        name: s.name,
        kind: kindOf(s.id),
        thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      })),
    };
  }

  /** A full-size PNG of source `id`, which must be in page `contentsId`'s latest list. */
  async capture(contentsId: number, id: unknown): Promise<Captured> {
    const refused = await this.refusal(false);
    if (refused) return refused;
    const listed = typeof id === 'string' ? this.listed.get(contentsId)?.get(id) : undefined;
    if (!listed)
      return { ok: false, error: 'That window is no longer in the list. Open Screenshot… again and pick it.' };
    let found: SourceLike[];
    try {
      found = await this.deps.getSources({ types: [listed.kind], thumbnailSize: this.fullSize(listed) });
    } catch (e) {
      return { ok: false, error: `Quail couldn't take the screenshot: ${messageOf(e)}` };
    }
    const shot = found.find((s) => s.id === id)?.thumbnail;
    if (!shot) return { ok: false, error: `${listed.name} has closed since the list was made. Pick another.` };
    if (shot.isEmpty()) return { ok: false, error: `macOS gave Quail an empty picture of ${listed.name}.` };
    return { ok: true, file: pngFile(screenshotName(listed.name), shot) };
  }

  /** Drops what page `contentsId` was shown, when it goes. */
  forget(contentsId: number): void {
    this.listed.delete(contentsId);
  }

  /**
   * The refusal without Screen Recording, or undefined with it. When macOS hasn't asked yet, listing the sources once
   * makes it ask (`prompt`), and the grant counts only after Quail reopens.
   */
  private async refusal(prompt = true): Promise<{ ok: false; error: string } | undefined> {
    const status = this.deps.status();
    if (status === 'granted') return undefined;
    if (prompt && status === 'not-determined')
      await this.deps.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => []);
    return { ok: false, error: SCREEN_RECORDING_ERROR };
  }

  /**
   * The thumbnail size that is the source at full size: a screen's pixels, or for a window the largest screen's,
   * which no window outgrows.
   */
  private fullSize(listed: Listed): { width: number; height: number } {
    const displays = this.deps.displays();
    const pixels = (d: DisplayLike) => ({
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    });
    const own = displays.find((d) => String(d.id) === listed.displayId);
    if (listed.kind === 'screen' && own) return pixels(own);
    if (displays.length === 0) return FALLBACK_BOUND;
    return displays
      .map(pixels)
      .reduce((a, b) => ({ width: Math.max(a.width, b.width), height: Math.max(a.height, b.height) }));
  }
}

/** A screenshot's file name, from the window's: what a file name can't hold becomes a space, and it is kept short. */
export function screenshotName(name: string): string {
  const clean = name
    .replace(/[/\\:\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return clean ? `Screenshot of ${clean}.png` : 'Screenshot.png';
}

function kindOf(id: string): SourceKind {
  return id.startsWith('screen:') ? 'screen' : 'window';
}

/**
 * A source id without its last part: `window:<id>:<n>`, where getMediaSourceId and desktopCapturer may differ in
 * `<n>`.
 */
function windowKey(id: string): string {
  return id.split(':').slice(0, 2).join(':');
}

function listedOf(s: SourceLike): Listed {
  return { kind: kindOf(s.id), name: s.name, displayId: s.display_id };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
