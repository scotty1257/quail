import { createRequire } from 'node:module';

/**
 * The sidebar's Liquid Glass. macOS 26 draws it with NSGlassEffectView, which Electron's `vibrancy` doesn't offer
 * and a page can't imitate, since a page never sees what is behind its window. So a small Node-API module
 * (electron/glass/glass.mm, built by scripts/desktop-build.mjs) puts that view into the window behind the page, as a
 * panel floating in the sidebar's column. The page reports the column's width and stays clear over the panel
 * (app.css, `data-glass="native"`).
 */

/** What the add-on does: glass.mm's two functions. */
export interface GlassAddon {
  /** Whether this Mac has Liquid Glass: macOS 26 or later. */
  supported(): boolean;
  /** Puts the glass on the window's sidebar column, or takes it away (null); false when it could not. */
  setGlass(handle: Buffer, glass: GlassPanel | null): boolean;
}

/** The glass panel, in points: the column's width, the panel's inset from the window's edges, its corners and tints. */
export interface GlassPanel {
  width: number;
  inset: number;
  radius: number;
  /** [r, g, b, a], each 0 to 1. */
  tintLight: number[];
  tintDark: number[];
}

/**
 * How the panel sits and what it's tinted, in CSS pixels at the page's 100% zoom. The inset and radius are app.css's
 * --quail-glass-inset (8px) and --quail-glass-radius (18px), which draw the chat-coloured margin around the panel: a
 * test holds them equal. 18 at an 8px inset keeps the panel's corners concentric with the window's. The tints are the
 * sidebar's CSS glass (astryx.css, --quail-sidebar-glass), so the sidebar is as dark on either: a test holds them equal.
 */
export const SIDEBAR_GLASS = {
  inset: 8,
  radius: 18,
  tintLight: [0xf7 / 255, 1, 1, 0x9e / 255],
  tintDark: [0x0d / 255, 0x1a / 255, 0x1a / 255, 0xb5 / 255],
} as const;

/**
 * The panel, in the window's points, for the sidebar width a page reported in CSS pixels, or null to take the glass
 * away. The page's zoom (View ▸ Zoom In and Out) scales CSS pixels against points, so the width, the inset and the
 * radius are all multiplied by `zoom`, and the panel lines up with the margin the page draws at any zoom. The width
 * comes from a renderer, so anything but a finite number wider than the two insets and no wider than the window is
 * refused (null): a page can put glass only on its own window's left column.
 */
export function glassPanel(width: unknown, windowWidth: number, zoom = 1): GlassPanel | null {
  if (typeof width !== 'number' || !Number.isFinite(width)) return null;
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  if (width <= SIDEBAR_GLASS.inset * 2 || width * zoom > windowWidth) return null;
  return {
    width: Math.round(width * zoom),
    inset: SIDEBAR_GLASS.inset * zoom,
    radius: SIDEBAR_GLASS.radius * zoom,
    tintLight: [...SIDEBAR_GLASS.tintLight],
    tintDark: [...SIDEBAR_GLASS.tintDark],
  };
}

/**
 * The add-on at `path`, or undefined when it is missing, won't load or this Mac is older than macOS 26: then the
 * sidebar keeps its CSS glass. `load` is Node's require, replaceable in a test.
 */
export function loadGlass(
  path: string,
  load: (path: string) => unknown = createRequire(import.meta.url),
): GlassAddon | undefined {
  try {
    const addon = load(path) as Partial<GlassAddon> | undefined;
    if (typeof addon?.supported !== 'function' || typeof addon.setGlass !== 'function') return undefined;
    return addon.supported() ? (addon as GlassAddon) : undefined;
  } catch {
    return undefined;
  }
}
