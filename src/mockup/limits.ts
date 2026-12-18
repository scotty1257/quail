/**
 * The mockups' letters, widths and limits, apart from the store's schemas so the browser client can import them
 * without zod: zod's object parsers probe for eval, which the page's Content-Security-Policy refuses
 * (test/web-build.test.ts). store.ts re-exports everything here.
 */

/** A set's version letters, in order. */
export const LETTERS = ['A', 'B', 'C'] as const;
export type Letter = (typeof LETTERS)[number];
/** The most versions one set holds: enough to compare, few enough for a small model to keep apart. */
export const MAX_VERSIONS = LETTERS.length;
/** The widths a version is drawn at, in CSS pixels. */
export const WIDTHS = { phone: 390, tablet: 820, desktop: 1280 } as const;
export type WidthName = keyof typeof WIDTHS;
/** Measured on JSON.stringify(html) as UTF-8, so any stored version fits one mockup.html reply (MAX_FRAME_BYTES). */
export const MAX_VERSION_BYTES = 256 * 1024;
/** The whole store as saved with the session; past it the oldest sets are dropped. */
export const MAX_STORE_BYTES = 2 * 1024 * 1024;
/** The most sets a session holds (oldest dropped first), so the metadata clients get stays small. */
export const MAX_SETS = 20;
export const MAX_SET_NAME = 60;
/** CSS px of content drawn in a picture. */
export const MAX_PICTURE_HEIGHT = 2000;
/** The longer side of the PNG the model gets, as for a 3D snapshot, to keep prefill down. */
export const MODEL_PICTURE_SIDE = 1024;
/** The tallest page a pane may report, in CSS px: far past any mockup, and small enough that the size maths stays exact. */
export const MAX_CONTENT_HEIGHT = 1_000_000;
/** Base64 characters of one picture answer. */
export const MAX_PICTURE_CHARS = 700_000;
export const MAX_OUTLINE_CHARS = 4000;
export const MAX_POINTED_TEXT = 60;
export const MAX_POINTED_PATH = 120;
export const MAX_TAG = 16;

/** What clients get of the store: names, letters, widths, change times and picks, never a page. */
export interface MockupSummary {
  sets: { name: string; versions: { letter: Letter; width: WidthName; changedAt: number }[]; pick: Letter | null }[];
  open: { set: string; letter: Letter } | null;
}

/** 'Login form!' → 'login-form'; nothing left → 'mockup'. Lowercase letters, digits and hyphens only. */
export function safeFileName(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const safe = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SET_NAME)
    .replace(/-+$/, '');
  return safe || 'mockup';
}

/** Where Keep saves a version unless the owner types another path: 'mockups/login-form-b.html'. */
export function defaultKeepPath(set: string, letter: Letter): string {
  return `mockups/${safeFileName(set)}-${letter.toLowerCase()}.html`;
}
