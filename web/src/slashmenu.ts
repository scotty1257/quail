/**
 * The composer's menus, the slash commands and the @ paths, as pure logic the tests call without a browser: which
 * commands it offers where, in what order and with what words, where the menu floats and how tall it may grow.
 * Composer.tsx draws it.
 */

import { COMMAND_DESCRIPTORS, descriptorFor } from '../../src/interaction/commands';
import { webName } from './approval';
import { type CommandEntry, commandMatches } from './composer';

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
  '/fork',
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
 * The built-ins as the engine lists them, for what must show before it answers, or when it doesn't. Without those that
 * only the app is offered: whether this page is the app's is the engine's to say.
 */
export const BUILT_IN_COMMANDS: readonly CommandEntry[] = COMMAND_DESCRIPTORS.filter((d) => !d.atThisMachine).map(
  ({ name, aliases, help }) => ({ name, aliases: [...aliases], help }),
);

/**
 * What to ask for before running a command that does nothing without words after its name; undefined for one that runs
 * as it is.
 */
export function wordsNeeded(c: CommandEntry): string | undefined {
  if (!c.source) return descriptorFor(c.name)?.needsWords;
  return c.needsWords === false ? undefined : `Words to send with ${c.name}`;
}

/**
 * The commands the menu offers in `place`, in the order the engine lists them: none the web can't run, and on home
 * none that need a conversation to act on. A command this does not know (one the engine added since) is offered.
 */
export function offeredCommands(list: readonly CommandEntry[], place: MenuPlace): CommandEntry[] {
  return list.filter(
    (c) => !NOT_ON_THE_WEB.has(c.name) && (place === 'conversation' || !NEEDS_A_CONVERSATION.has(c.name)),
  );
}

/**
 * The headings the slash menu groups its commands under, in the order it shows them. More holds a built-in the web has
 * no place for (one the engine added since); Skills and Your commands (custom commands and MCP prompts) hold the
 * user's own, after every built-in group but Help, which stays last.
 */
const GROUPS = [
  'Modes',
  'Model',
  'This conversation',
  'Approvals',
  'Tools and memory',
  'Settings',
  'More',
  'Skills',
  'Your commands',
  'Help',
] as const;

type Group = (typeof GROUPS)[number];

/**
 * A command as the web's menu shows it: the heading it goes under, and what it does in the web, as a sentence for a
 * conversation (`here`) and one for home where that differs (`home`), since a line sent from home starts a
 * conversation with it.
 */
interface WebCommand {
  group: Group;
  /** Its name in the action search, where the web's differs from the one the surfaces share (CommandDescriptor.title). */
  title?: string;
  here: string;
  home?: string;
}

/**
 * The web's place and words for each command, in the order the grouped menu shows them. The words are sentences in
 * sentence case that say what the command does here, in place of the terminal's help, which is written for a prompt
 * (lower case, with arguments to type such as `/model save`). A command missing from this list goes under More with
 * the terminal's help; the tests list any that are.
 */
const WEB_COMMANDS: Record<string, WebCommand> = {
  '/code': {
    group: 'Modes',
    here: 'Switch to code mode: edit files and run commands.',
    home: 'Start in code mode: edit files and run commands.',
  },
  '/work': {
    group: 'Modes',
    here: 'Switch to work mode: documents and research in a folder.',
    home: 'Start in work mode: documents and research in a folder.',
  },
  '/chat': {
    group: 'Modes',
    here: 'Switch to chat mode, the personal assistant.',
    home: 'Start in chat mode, the personal assistant.',
  },
  '/model': { group: 'Model', here: 'Switch this conversation to another model.', home: 'Pick the model to start on.' },
  '/connect': { group: 'Model', here: 'See where to set a hosted provider’s API key.' },
  '/heavy': {
    group: 'Model',
    here: 'Turn the heavy model for hard problems on or off.',
    home: 'Start on the heavy model, for hard problems.',
  },
  '/think': { group: 'Model', here: 'Turn the model’s thinking on or off.' },
  '/tune': { group: 'Model', here: 'See and set how this model answers: temperature, top-p and more.' },
  // Only the app's engine lists it.
  '/unload': { group: 'Model', here: 'Take the model out of memory until your next message.' },
  '/web': { group: 'Model', here: 'Change when Quail searches the web in ask and chat: off, auto or always.' },
  '/say': { group: 'Model', here: 'Turn reading answers aloud on this device on or off.' },
  '/retry': { group: 'This conversation', here: 'Run your last message again, undoing its answer first.' },
  '/edit': { group: 'This conversation', here: 'Put a message you sent back in the box to change and send again.' },
  '/delete': { group: 'This conversation', here: 'Delete a message you sent, its answer and everything after it.' },
  '/fork': { group: 'This conversation', here: 'Go on in a copy of this conversation, and keep this one as it is.' },
  '/rewind': { group: 'This conversation', here: 'Restore the files and the conversation to an earlier turn.' },
  '/undo': { group: 'This conversation', here: 'Undo the last file change.' },
  '/diff': { group: 'This conversation', here: 'Show what this conversation changed in the files.' },
  '/output': { group: 'This conversation', here: 'Show the last tool’s whole output.' },
  '/copy': { group: 'This conversation', here: 'Copy the last answer.' },
  '/export': { group: 'This conversation', here: 'Download this conversation as Markdown or a web page.' },
  '/rename': {
    group: 'This conversation',
    here: 'Rename this conversation.',
    home: 'Name the conversation this message starts.',
  },
  '/compact': { group: 'This conversation', here: 'Summarize the conversation to free up context.' },
  '/clear': { group: 'This conversation', here: 'Clear this conversation and start afresh.' },
  '/context': {
    group: 'This conversation',
    here: 'Show where the context goes: prompt, tools, messages and results.',
    home: 'Show how much context the prompt and tools take before you start.',
  },
  '/perf': { group: 'This conversation', here: 'Show cache reuse, prefill and decode speed for this conversation.' },
  '/jobs': { group: 'This conversation', here: 'Show the background commands and their output.' },
  '/exit': {
    group: 'This conversation',
    title: 'Leave this conversation',
    here: 'Leave this conversation and go home.',
  },
  '/auto': { group: 'Approvals', here: 'Turn auto mode on or off: edits and commands run without asking.' },
  '/plan': { group: 'Approvals', here: 'Turn plan mode on or off: read-only until you approve a plan.' },
  '/permissions': { group: 'Approvals', here: 'Show the permission rules, hooks and checks.' },
  '/trust': {
    group: 'Approvals',
    here: 'Trust this project’s own settings, instructions, agents, skills, commands and language servers.',
  },
  '/agents': { group: 'Tools and memory', here: 'List the subagents Quail can hand work to.' },
  '/mcp': { group: 'Tools and memory', here: 'List the MCP servers and their tools.' },
  '/view3d': { group: 'Tools and memory', here: 'Open a 3D part for Quail to look at.' },
  // Only the app's engine lists it.
  '/image': { group: 'Tools and memory', here: 'Draw a picture on this Mac from your own words.' },
  '/mockup': { group: 'Tools and memory', here: 'List the mockups Quail made, or remove them all.' },
  '/memory': { group: 'Tools and memory', here: 'See, search and edit what Quail remembers.' },
  '/todos': { group: 'Tools and memory', here: 'Show your open todos.' },
  '/schedule': {
    group: 'Tools and memory',
    here: 'Show the questions Quail asks itself at set times, on your Mac.',
  },
  '/assistant': {
    group: 'Tools and memory',
    here: 'Show what waits for your answer, and what Quail did by itself on your Mac.',
  },
  '/tell-me-when': {
    group: 'Tools and memory',
    here: 'Have Quail watch your mail for something, and tell you when it comes.',
  },
  '/settings': { group: 'Settings', here: 'Open Settings: models, approvals, interface and voice.' },
  '/config': { group: 'Settings', here: 'Show where the config files are.' },
  '/help': { group: 'Help', here: 'Show commands and shortcuts.' },
  '/doctor': { group: 'Help', here: 'Check the model server, models, config, git and sandbox.' },
};

/** The words beside a command in the menu: the web's own for `place`, or the terminal's help when it has none. */
export function commandHint(c: CommandEntry, place: MenuPlace): string {
  // The user's own command has only its own description, whatever its name.
  const web = c.source ? undefined : WEB_COMMANDS[c.name];
  if (!web) return c.help;
  return (place === 'home' && web.home) || web.here;
}

/** A command's name in the action search: what it does, or for the user's own its `/name`. */
export function commandTitle(c: CommandEntry): string {
  if (c.source) return c.name;
  return WEB_COMMANDS[c.name]?.title ?? webName(descriptorFor(c.name)?.title ?? c.name);
}

/** A run of the menu's rows, under a heading or under none. */
export interface MenuSection {
  heading?: string;
  rows: MenuRow[];
}

/**
 * A heading as `place` shows it. On home there is no conversation yet, so the commands for one (/context, /rename)
 * go under the conversation a line starts.
 */
function headingIn(group: Group, place: MenuPlace): string {
  return place === 'home' && group === 'This conversation' ? 'The new conversation' : group;
}

/** The heading a command goes under: the user's own by what they are, a built-in by WEB_COMMANDS, else More. */
function groupOf(c: CommandEntry): Group {
  if (c.source === 'skill') return 'Skills';
  if (c.source) return 'Your commands';
  return WEB_COMMANDS[c.name]?.group ?? 'More';
}

/**
 * Where a command sits in the grouped menu: its place in WEB_COMMANDS, after all of them when it has none (the user's
 * own then keep the engine's order).
 */
const ORDER = new Map(Object.keys(WEB_COMMANDS).map((name, i) => [name, i]));
const placeOf = (c: CommandEntry) => (c.source ? undefined : ORDER.get(c.name)) ?? ORDER.size;

/**
 * Commands offered in `place`, each under its heading (Modes, Model, This conversation, … Skills, Your commands, Help;
 * see headingIn) in the web's order, the user's own in the engine's. A heading with nothing under it is left out.
 */
export function commandGroups(
  offered: readonly CommandEntry[],
  place: MenuPlace,
): { heading: string; commands: CommandEntry[] }[] {
  const ordered = [...offered].sort((a, b) => placeOf(a) - placeOf(b));
  return GROUPS.map((group) => ({
    heading: headingIn(group, place),
    commands: ordered.filter((c) => groupOf(c) === group),
  })).filter((g) => g.commands.length > 0);
}

/**
 * The slash menu for what has been typed, in `place`. With only `/`, every command offered there, under its heading
 * (commandGroups). Once a name is being typed, the matches alone, with no headings, in the engine's order after the one
 * typed in full; nothing when none match.
 */
export function commandMenu(list: CommandEntry[], typed: string, place: MenuPlace): MenuSection[] {
  const matches = commandMatches(offeredCommands(list, place), typed);
  const inFull = (c: CommandEntry) => c.name === typed || c.aliases.includes(typed);
  const row = (c: CommandEntry): MenuRow => ({
    value: `${c.name} `,
    label: c.name,
    hint: commandHint(c, place),
    ...(inFull(c) && !wordsNeeded(c) ? { complete: true } : {}),
  });
  if (typed !== '/') {
    const rows = [...matches].sort((a, b) => Number(inFull(b)) - Number(inFull(a))).map(row);
    return rows.length ? [{ rows }] : [];
  }
  return commandGroups(matches, place).map(({ heading, commands }) => ({ heading, rows: commands.map(row) }));
}

/** A row of the composer's menu: what choosing it puts in the box, the name it shows, and the words after the name. */
export interface MenuRow {
  value: string;
  label: string;
  hint?: string;
  /** What is typed is this command in full and it needs no words after it, so Enter sends it. */
  complete?: boolean;
  /** Where the caret goes in `value`; the end when absent. A file picked mid-message leaves the rest after it. */
  caret?: number;
}

/**
 * Whether picking `row` would change nothing in the box, which holds `text` with the caret at `caret`: a command typed
 * in full that needs no words, or a folder (`@src/`), which gets no space after it. Enter sends the line then, as in
 * the terminal; picking would only close the menu.
 */
export function changesNothing(row: MenuRow | undefined, text: string, caret: number): boolean {
  if (!row) return false;
  return row.complete === true || (row.value === text && (row.caret ?? row.value.length) === caret);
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
