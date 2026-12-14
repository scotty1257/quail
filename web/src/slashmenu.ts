/**
 * The composer's menus, the slash commands and the @ paths, as pure logic the tests call without a browser: which
 * commands it offers where, where the menu floats and how tall it may grow. Composer.tsx draws it.
 */

import type { CommandEntry } from './composer';

/** Where the composer is: on home, before a conversation exists, or in one. */
export type MenuPlace = 'home' | 'conversation';

/**
 * The commands that act on a conversation that has already begun: its turns and answers (/retry, /copy), the files
 * its turns changed (/undo, /diff), its background commands and speed, or the conversation itself (/clear, /exit).
 * Home's line opens a new conversation and runs there, where these have nothing to act on. /context and /rename do
 * work there: one shows the new conversation's prompt and tools, the other names it.
 */
const NEEDS_A_CONVERSATION = new Set([
  '/retry',
  '/edit',
  '/delete',
  '/rewind',
  '/undo',
  '/diff',
  '/jobs',
  '/output',
  '/copy',
  '/export',
  '/compact',
  '/clear',
  '/perf',
  '/exit',
]);

/** The commands the web engine never runs: it answers them by pointing at the Conversations page. */
const NOT_ON_THE_WEB = new Set(['/resume', '/sessions']);

/**
 * The commands the menu offers in `place`, in the order the engine lists them: none the web can't run, and on home
 * none that need a conversation to act on. A command this does not know (one the engine added since) is offered.
 */
export function offeredCommands(list: CommandEntry[], place: MenuPlace): CommandEntry[] {
  return list.filter(
    (c) => !NOT_ON_THE_WEB.has(c.name) && (place === 'conversation' || !NEEDS_A_CONVERSATION.has(c.name)),
  );
}

/** A row of the composer's menu: what choosing it puts in the box, the name it shows, and the words after the name. */
export interface MenuRow {
  value: string;
  label: string;
  hint?: string;
}

/** The top and bottom of a box on screen, in CSS pixels from the top of the window. */
export interface Edges {
  top: number;
  bottom: number;
}

/** Which side of the message box the menu floats on, and the room it has there in CSS pixels. */
export interface MenuPlacement {
  side: 'above' | 'below';
  room: number;
}

/**
 * How far the menu stands from the message box, as the stylesheet places it: the same above or below, so it is read
 * from whichever side the menu is on now. Never less than none.
 */
export function gapBetween(box: Edges, menu: Edges): number {
  return Math.max(0, box.top - menu.bottom, menu.top - box.bottom);
}

/**
 * The room the menu has above and below the message box: up to the nearest edge of anything that clips it (each
 * scrolling area it sits in, and the visible part of the window), less `gap` to the box and as much again from that
 * edge. This is the one place the gaps come off: the stylesheet gives the menu the room as it is. Never less than none.
 */
export function roomAround(box: Edges, clips: Edges[], gap = 0): { above: number; below: number } {
  const top = Math.max(...clips.map((c) => c.top));
  const bottom = Math.min(...clips.map((c) => c.bottom));
  return { above: Math.max(0, box.top - top - 2 * gap), below: Math.max(0, bottom - box.bottom - 2 * gap) };
}

/**
 * Where the menu floats: above the box, over the conversation or home's greeting, so the box and what follows it stay
 * where they are. It goes below only when it does not fit above and there is more room below (home in a short
 * window). `wanted` is the menu's full height; the room is the most it may take, so it scrolls inside the window.
 */
export function menuPlacement(room: { above: number; below: number }, wanted: number): MenuPlacement {
  const side = room.above >= wanted || room.above >= room.below ? 'above' : 'below';
  return { side, room: room[side] };
}

/**
 * Where the menu scrolls to so `span` (a row, measured from the top of the menu's content) shows whole, with `pad`
 * beyond it: as little a move as does it, and none when it shows already. The menu sets its own scroll position:
 * asking the row to scroll itself into view would scroll the page under the floating menu too.
 */
export function scrollToShow(span: Edges, view: { scrollTop: number; height: number }, pad = 0): number {
  const top = span.top - pad;
  const bottom = span.bottom + pad;
  if (top < view.scrollTop) return Math.max(0, top);
  // A span taller than the menu shows from its top.
  if (bottom > view.scrollTop + view.height) return Math.max(0, Math.min(top, bottom - view.height));
  return view.scrollTop;
}
