/**
 * What the action search (⌘P) lists: the pages, what the window can do, the slash commands the composer's menu offers
 * here, and the conversations whose title holds what is typed, as pure logic the tests call without a browser.
 * views/ActionSearch.tsx draws the list and carries out what is picked.
 *
 * Allowing or declining a call is never listed: a key pressed in the search must not answer one (see holdAllow).
 */

import type { SessionRow } from '../../src/engine/protocol/results';
import {
  type FoundSection,
  foundSections,
  isNamed,
  looksForTitles,
  rankActions,
  rankTitles,
  TITLES_SHOWN,
} from '../../src/interaction/actionsearch';
import { visibleText } from '../../src/interaction/text';
import { folded } from '../../src/store/match';
import { isApple } from './approval';
import type { CommandEntry } from './composer';
import type { DesktopCommand } from './desktop';
import { GEAR_MENU } from './foot';
import { type Mode, showsProject } from './pickers';
import type { Route } from './router';
import { rowMeta, sessionName } from './sessions';
import { commandGroups, commandHint, commandTitle, type MenuPlace, offeredCommands, wordsNeeded } from './slashmenu';

/** What an action of the window does, by the name the app's menu sends it under, or File ▸ Open Folder…'s dialog. */
export type WindowCommand =
  | Extract<
      DesktopCommand['kind'],
      'stop' | 'reveal' | 'toggleTerminal' | 'toggleDiff' | 'find' | 'shortcuts' | 'quote'
    >
  | 'chooseFolder';

/** What picking an action does: goes to a page, runs a command (after asking for words, if it `asks`), or the window's. */
export type ActionDeed = { go: Route } | { line: string; asks?: string } | { command: WindowCommand };

/** One row of the search. */
export interface PaletteAction {
  id: string;
  name: string;
  /** What the name leaves out, in dimmed type after it; '' when that is nothing. */
  about: string;
  /** At the row's right: the shortcut the app's menu gives it, its `/command`, or a conversation's folder and day. */
  key?: string;
  /** What else finds it: a command's other names. */
  also: string;
  /** What it is under while nothing is typed. */
  heading: string;
  does: ActionDeed;
}

/** Where the search is opened, which decides what it lists. */
export interface ActionView {
  page: Route['page'];
  /** The conversation on screen; none on another page, and until the page has heard from it. */
  conversation?: { mode: Mode; cwd?: string; canStop: boolean };
  /** There is a message box, which is what sends a command. */
  hasBox: boolean;
  /** The page runs in the desktop app, which has shortcuts, a terminal and Finder. */
  app: boolean;
  /** Pictures are drawn on this Mac, which only the app can show. */
  pictures?: boolean;
  /** Words of an answer were selected as the search opened, and the message box takes them (quote.ts). */
  canQuote?: boolean;
  /** The commands the engine lists here, or the built-ins until it has. */
  commands: readonly CommandEntry[];
}

/** The pages with no search: whoever is on one is signing in, or deciding whether to let a device in. */
const WITHOUT_SEARCH = new Set<Route['page']>(['signin', 'enroll', 'approve', 'app-signin', 'document']);

/** Whether the search opens on `page`. */
export const offersActions = (page: Route['page']): boolean => !WITHOUT_SEARCH.has(page);

const WINDOW_HEADING = 'Pages and window';

/** An action the page has of its own, and where it is offered: everywhere unless `when` says otherwise. */
interface PageAction {
  name: string;
  about: string;
  /** Its shortcut in the app's menu (electron/menu.ts). */
  shortcut?: string;
  also?: string;
  does: ActionDeed;
  when?: (v: ActionView) => boolean;
}

/** What the gear's pages hold, for their rows; their names are the gear's own. */
const GEAR_ROWS: Record<(typeof GEAR_MENU)[number]['page'], Omit<PageAction, 'name' | 'does'>> = {
  // Also what /settings opens, so the command has no row of its own.
  settings: { about: 'Models, approvals, interface and voice.', shortcut: '⌘,', also: '/settings' },
  memory: { about: 'Read, search and edit what Quail remembers.' },
  health: { about: 'Checks of the setup, and the last 7 days in numbers.' },
};

/**
 * The page's own actions, in the order the search lists them. New conversation is first, as the row Enter takes when
 * nothing was typed: it loses nothing.
 */
const PAGE_ACTIONS: readonly PageAction[] = [
  { name: 'New conversation', about: 'Go to New to start one.', shortcut: '⌘N', does: { go: { page: 'home' } } },
  {
    name: 'Stop',
    about: 'Stop what Quail is doing.',
    shortcut: '⌘.',
    does: { command: 'stop' },
    when: (v) => v.conversation?.canStop === true,
  },
  {
    name: 'Quote in message',
    about: 'Add the words you selected to the message box.',
    does: { command: 'quote' },
    when: (v) => v.canQuote === true,
  },
  {
    name: 'Changes',
    about: 'Show or hide what changed in the project’s files.',
    shortcut: '⌃⇧G',
    does: { command: 'toggleDiff' },
    when: (v) => v.conversation !== undefined && showsProject(v.conversation.mode),
  },
  {
    name: 'Terminal',
    about: 'Show or hide the terminal.',
    shortcut: '⌃`',
    does: { command: 'toggleTerminal' },
    when: (v) => v.app && (v.page === 'home' || v.conversation?.cwd !== undefined),
  },
  {
    name: 'Find in this page',
    about: 'Search the words on this page.',
    shortcut: '⌘F',
    does: { command: 'find' },
    when: (v) => v.app,
  },
  {
    name: 'Open folder…',
    about: 'Start a conversation in a folder you choose.',
    shortcut: '⌘O',
    does: { command: 'chooseFolder' },
    when: (v) => v.app,
  },
  {
    name: 'Reveal in Finder',
    about: 'Show this conversation’s folder.',
    shortcut: '⇧⌘R',
    does: { command: 'reveal' },
    when: (v) => v.app && v.conversation?.cwd !== undefined,
  },
  { name: 'Conversations', about: 'Find, open or delete an earlier one.', does: { go: { page: 'sessions' } } },
  { name: 'Projects', about: 'Open a project to work in.', does: { go: { page: 'projects' } } },
  {
    name: 'Money',
    about: 'Your accounts, spending and budgets.',
    does: { go: { page: 'money' } },
    when: (v) => v.app,
  },
  {
    name: 'Pictures',
    about: 'Draw a picture on this Mac, or change one.',
    also: 'image images drawing',
    does: { go: { page: 'pictures' } },
    when: (v) => v.app && v.pictures === true,
  },
  { name: 'Extensions', about: 'Skills, plugins and MCP servers.', does: { go: { page: 'extensions' } } },
  ...GEAR_MENU.map(({ page, label }) => ({ name: label, does: { go: { page } }, ...GEAR_ROWS[page] })),
  {
    name: 'Keyboard shortcuts',
    about: 'What the keys do, from the message box to an open image.',
    shortcut: '⌘/',
    does: { command: 'shortcuts' },
  },
];

function pageRow({ name, about, shortcut, also = '', does }: PageAction, app: boolean): PaletteAction {
  return {
    id: `page:${name}`,
    name,
    about,
    ...(app && shortcut ? { key: shortcut } : {}),
    also,
    heading: WINDOW_HEADING,
    does,
  };
}

/** What a description says beyond the name it stands beside, as a sentence: many a command's repeats its name first. */
function beyond(name: string, about: string): string {
  const rest = about.startsWith(name) ? /^(?:[.:]| and)\s*(.*)$/.exec(about.slice(name.length))?.[1] : undefined;
  return rest === undefined ? about : rest.charAt(0).toUpperCase() + rest.slice(1);
}

function commandRow(c: CommandEntry, place: MenuPlace, heading: string): PaletteAction {
  const name = commandTitle(c);
  const asks = wordsNeeded(c);
  return {
    id: `command:${c.name}`,
    name,
    about: beyond(name, commandHint(c, place)),
    ...(name === c.name ? {} : { key: c.name }),
    also: [c.name, ...c.aliases].join(' '),
    heading,
    does: { line: c.name, ...(asks ? { asks } : {}) },
  };
}

/** The commands' rows, by the slash menu's headings and order. Settings is a page's row, so its command has none. */
function commandRows({ commands, hasBox, page }: ActionView): PaletteAction[] {
  if (!hasBox) return [];
  const place = page === 'home' ? 'home' : 'conversation';
  const offered = offeredCommands(commands, place).filter((c) => c.name !== '/settings');
  return commandGroups(offered, place).flatMap((g) => g.commands.map((c) => commandRow(c, place, g.heading)));
}

/** Every action that works here, the page's own first, in the order the search shows them while nothing is typed. */
export function paletteActions(view: ActionView): PaletteAction[] {
  const own = PAGE_ACTIONS.filter((a) => a.when?.(view) ?? true).map((a) => pageRow(a, view.app));
  return [...own, ...commandRows(view)];
}

/** The conversations the engine found by title for the words it was asked, TITLES_SHOWN at most. */
export interface TitleAnswer {
  query: string;
  rows: readonly SessionRow[];
}

/**
 * Whether `answer` holds every conversation there is to list for `query`, so that there is nothing to ask or wait for:
 * nothing typed looks for one, or the answer was for these words, or for the first letters of them and had room left.
 */
export function answersTitles(query: string, answer: TitleAnswer | undefined): boolean {
  if (!looksForTitles(query)) return true;
  if (!answer) return false;
  const [typed, asked] = [query, answer.query].map((words) => folded(words.trim()));
  return typed === asked || (answer.rows.length < TITLES_SHOWN && typed.startsWith(asked));
}

/**
 * The rows of the conversations `found`, by the words typed now: the engine may have been asked for fewer of them. Each
 * says its folder and its day as the Conversations page's rows do under Pinned (rowMeta), without the folders that
 * conversations open in by default. A title is someone's own words, and is shown as one line of plain text.
 */
export function conversationRows(
  found: readonly SessionRow[],
  query: string,
  { defaults, now }: { defaults: readonly string[]; now: number },
): PaletteAction[] {
  const newestFirst = [...found].sort((a, b) => b.updated - a.updated);
  return rankTitles(newestFirst, query).map((session) => ({
    id: `conversation:${session.id}`,
    name: sessionName({ title: visibleText(session.title ?? '').replace(/\s+/g, ' ') }),
    about: '',
    key: rowMeta(session, defaults, { says: 'nothing', now }),
    also: '',
    heading: 'Conversations',
    does: { go: { page: 'conversation', id: session.id } },
  }));
}

/** Whether what is typed is the whole name of one of `actions`, or its `/command` without the slash (isNamed). */
export const namesAction = (actions: readonly PaletteAction[], query: string): boolean =>
  actions.some((a) => isNamed(query, [a.name, ...a.also.split(' ')]));

/**
 * The rows for what is typed: every action under its heading while that is nothing, else the `conversations` found for
 * it (conversationRows) and the actions that match, the best of each first (foundSections has their order). None when
 * nothing matches.
 */
export function actionSections(
  actions: PaletteAction[],
  query: string,
  conversations: PaletteAction[] = [],
): FoundSection<PaletteAction>[] {
  if (query.trim()) {
    const found = rankActions(actions, query, (a) => ({ name: a.name, about: `${a.about} ${a.also}` }));
    return foundSections(conversations, found, namesAction(found, query));
  }
  const headings = [...new Set(actions.map((a) => a.heading))];
  return headings.map((heading) => ({ heading, rows: actions.filter((a) => a.heading === heading) }));
}

/**
 * Whether a key is the one that opens the search in a browser, where it prints otherwise: ⌘P on an Apple keyboard,
 * Ctrl+P on any other. ctrl+p on a Mac moves the caret up a line in a text field, and is left to it.
 */
export function isFindActionKey(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  platform: string,
): boolean {
  if (e.key.toLowerCase() !== 'p' || e.altKey || e.shiftKey) return false;
  return isApple(platform) ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
