/**
 * The composer's images from the desktop app's main process: a paste the page can't read an image from (files copied
 * in Finder, a clipboard image Chromium doesn't hand over) and Screenshot…. The decisions are here, so a test can call
 * them; Composer and ScreenshotPicker wire them to the page.
 */

import type { CaptureSource, DesktopBridge } from './desktop';

/**
 * Where a paste's images come from: the paste event's own image files (`event`), the app's main process (`app`), or
 * nowhere, so the box takes the paste as it would (`default`). The app is asked when files were copied but none came
 * as an image the page can read, or when the paste carries nothing the page can read at all; a paste of text is left
 * alone, so it needs no round trip and keeps its undo.
 */
export function pasteSource(o: {
  files: readonly { type: string }[];
  types: readonly string[];
  bridge: boolean;
}): 'event' | 'app' | 'default' {
  if (o.files.some((f) => f.type.startsWith('image/'))) return 'event';
  if (!o.bridge) return 'default';
  if (o.types.includes('Files') || o.types.length === 0) return 'app';
  return 'default';
}

/**
 * The bridge's images as Files for the composer's `attach`, read by shape: anything that isn't a named image with its
 * bytes is left out.
 */
export function imageFiles(images: unknown): File[] {
  if (!Array.isArray(images)) return [];
  return images.flatMap((image: unknown) => {
    if (typeof image !== 'object' || image === null) return [];
    const { name, type, bytes } = image as Record<string, unknown>;
    if (typeof name !== 'string' || typeof type !== 'string' || !type.startsWith('image/')) return [];
    if (!(bytes instanceof Uint8Array)) return [];
    return [new File([bytes as Uint8Array<ArrayBuffer>], name, { type })];
  });
}

/**
 * The box after pasting `text` over the selection, and the caret after it: what the paste the page held back would
 * have done, for when the app had no image after all.
 */
export function pastedText(
  value: string,
  selection: { start: number; end: number },
  text: string,
): { value: string; caret: number } {
  const before = value.slice(0, selection.start);
  return { value: before + text + value.slice(selection.end), caret: before.length + text.length };
}

/** Whether the page can offer Screenshot…: in the app, with both calls. */
export function canCapture(
  bridge: Pick<DesktopBridge, 'captureSources' | 'capture'> | undefined,
): bridge is Required<Pick<DesktopBridge, 'captureSources' | 'capture'>> {
  return typeof bridge?.captureSources === 'function' && typeof bridge.capture === 'function';
}

/** A row of the attach menu. */
export interface AttachItem {
  id: 'choose' | 'screenshot';
  label: string;
}

/** The attach menu's rows, in the app: the file picker the plus opens elsewhere, and Screenshot…. */
export const ATTACH_ITEMS: readonly AttachItem[] = [
  { id: 'choose', label: 'Choose an image…' },
  { id: 'screenshot', label: 'Screenshot…' },
];

/** The attach control's menu: none (the plus opens the file picker itself) unless the page can take screenshots. */
export function attachItems(capture: boolean): readonly AttachItem[] {
  return capture ? ATTACH_ITEMS : [];
}

/** A group of the picker: the screens, then the windows. */
export interface SourceGroup {
  heading: 'Screens' | 'Windows';
  sources: CaptureSource[];
}

/** The picker's groups, screens first, each in the order the app listed them, an empty one left out. */
export function sourceGroups(sources: readonly CaptureSource[]): SourceGroup[] {
  const groups: SourceGroup[] = [
    { heading: 'Screens', sources: sources.filter((s) => s.kind === 'screen') },
    { heading: 'Windows', sources: sources.filter((s) => s.kind === 'window') },
  ];
  return groups.filter((g) => g.sources.length > 0);
}
