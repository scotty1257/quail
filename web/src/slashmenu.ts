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

/**
 * What a command does in the web, as its row in the menu says it: a sentence for a conversation (`here`), and one for
 * home where it differs (`home`), since a line sent from home starts a conversation with it.
 */
interface Description {
  here: string;
  home?: string;
}

/**
 * The web's words for each command: sentences in sentence case that say what it does here, in place of the terminal's
 * help, which is written for a prompt (lower case, with arguments to type such as `/model save`). A command missing
 * from this list shows the terminal's help; the tests list any that are.
 */
const DESCRIPTIONS: Record<string, Description> = {
  '/help': { here: 'Show commands and shortcuts.' },
  '/code': {
    here: 'Switch to code mode: edit files and run commands.',
    home: 'Start in code mode: edit files and run commands.',
  },
  '/work': {
    here: 'Switch to work mode: documents and research in a folder.',
    home: 'Start in work mode: documents and research in a folder.',
  },
  '/chat': {
    here: 'Switch to chat mode, the personal assistant.',
    home: 'Start in chat mode, the personal assistant.',
  },
  '/model': { here: 'Switch this conversation to another model.', home: 'Pick the model to start on.' },
  '/connect': { here: 'Connect a hosted provider with its API key.' },
  '/heavy': {
    here: 'Turn the heavy model for hard problems on or off.',
    home: 'Start on the heavy model, for hard problems.',
  },
  '/think': { here: 'Turn the model’s thinking on or off.' },
  '/output': { here: 'Show the last tool’s whole output.' },
  '/auto': { here: 'Turn auto mode on or off: edits and commands run without asking.' },
  '/plan': { here: 'Turn plan mode on or off: read-only until you approve a plan.' },
  '/agents': { here: 'List the subagents Quail can hand work to.' },
  '/mcp': { here: 'List the MCP servers and their tools.' },
  '/jobs': { here: 'Show the background commands and their output.' },
  '/permissions': { here: 'Show the permission rules, hooks and checks.' },
  '/trust': { here: 'Trust this project’s own settings, commands and language servers.' },
  '/web': { here: 'Change when Quail searches the web: off, auto or always.' },
  '/say': { here: 'Turn reading answers aloud on or off.' },
  '/retry': { here: 'Run your last message again, undoing its answer first.' },
  '/edit': { here: 'Put a message you sent back in the box to change and send again.' },
  '/delete': { here: 'Delete a message you sent, its answer and everything after it.' },
  '/rewind': { here: 'Restore the files and the conversation to an earlier turn.' },
  '/undo': { here: 'Undo the last file change.' },
  '/diff': { here: 'Show what this conversation changed in the files.' },
  '/clear': { here: 'Clear this conversation and start afresh.' },
  '/compact': { here: 'Summarize the conversation to free up context.' },
  '/perf': { here: 'Show cache reuse, prefill and decode speed for this conversation.' },
  '/context': {
    here: 'Show where the context goes: prompt, tools, messages and results.',
    home: 'Show how much context the prompt and tools take before you start.',
  },
  '/rename': { here: 'Rename this conversation.', home: 'Name the conversation this message starts.' },
  '/copy': { here: 'Copy the last answer.' },
  '/export': { here: 'Download this conversation as Markdown or a web page.' },
  '/memory': { here: 'See, search and edit what Quail remembers.' },
  '/todos': { here: 'Show your open todos.' },
  '/config': { here: 'Show where the config files are.' },
  '/settings': { here: 'Open Settings: models, approvals, interface and voice.' },
  '/view3d': { here: 'Open a 3D part for Quail to look at.' },
  '/doctor': { here: 'Check the model server, models, config, git and sandbox.' },
  '/exit': { here: 'Leave this conversation and go home.' },
};

/** The words beside a command in the menu: the web's own for `place`, or the terminal's help when it has none. */
export function commandHint(c: CommandEntry, place: MenuPlace): string {
  const words = DESCRIPTIONS[c.name];
  if (!words) return c.help;
  return (place === 'home' && words.home) || words.here;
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
