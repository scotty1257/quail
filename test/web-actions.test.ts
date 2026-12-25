import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import { menuTemplate } from '../electron/menu';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import {
  type ActionView,
  actionSections,
  isFindActionKey,
  offersActions,
  type PaletteAction,
  paletteActions,
} from '../web/src/actions';
import type { CommandEntry } from '../web/src/composer';
import { GEAR_MENU } from '../web/src/foot';
import { BUILT_IN_COMMANDS } from '../web/src/slashmenu';

/*
 * What the action search (⌘P) lists, where, in what order and with what words, as pure logic: views/ActionSearch.tsx
 * draws it, and test/web-action-search.test.ts drives that.
 */

const CODE = { mode: 'code', cwd: '/w', canStop: false } as const;
const view = (o: Partial<ActionView> = {}): ActionView => ({
  page: 'conversation',
  app: false,
  commands: BUILT_IN_COMMANDS,
  conversation: CODE,
  hasBox: true,
  ...o,
});
const settings = (o: Partial<ActionView> = {}) =>
  view({ page: 'settings', conversation: undefined, hasBox: false, ...o });
const home = (o: Partial<ActionView> = {}) => view({ page: 'home', conversation: undefined, ...o });

const names = (actions: PaletteAction[]) => actions.map((a) => a.name);
const named = (actions: PaletteAction[], name: string) => {
  const found = actions.filter((a) => a.name === name);
  if (found.length !== 1) throw new Error(`${found.length} actions named ${name}`);
  return found[0];
};
const running = (actions: PaletteAction[], line: string) =>
  actions.filter((a) => 'line' in a.does && a.does.line === line);

const PAGES = ['New conversation', 'Conversations', 'Projects', 'Extensions', 'Settings', 'Memory', 'Health'];

const OWN: CommandEntry[] = [
  { name: '/review', aliases: [], help: 'Review the diff', source: 'skill', needsWords: false },
  { name: '/ticket', aliases: [], help: 'Write up a ticket', source: 'command', needsWords: true },
  { name: '/linear:triage', aliases: [], help: 'Triage new issues', source: 'mcp', needsWords: false },
];

describe('the pages it lists', () => {
  it('are all of them, on every page', () => {
    for (const v of [view(), home(), settings(), settings({ page: 'notFound' })])
      for (const name of PAGES) expect(names(paletteActions(v)), `${name} on ${v.page}`).toContain(name);
  });

  it('go where their names say, the gear’s among them', () => {
    const actions = paletteActions(settings());
    expect(named(actions, 'New conversation').does).toEqual({ go: { page: 'home' } });
    expect(named(actions, 'Conversations').does).toEqual({ go: { page: 'sessions' } });
    for (const { page, label } of GEAR_MENU) expect(named(actions, label).does).toEqual({ go: { page } });
  });

  it('are searched on every page but the ones that sign in or approve one', () => {
    for (const page of ['home', 'conversation', 'settings', 'memory', 'notFound'] as const)
      expect(offersActions(page), page).toBe(true);
    for (const page of ['signin', 'enroll', 'approve', 'app-signin', 'document'] as const)
      expect(offersActions(page), page).toBe(false);
  });
});

describe('the commands it lists', () => {
  it('are listed only where there is a message box to send them from', () => {
    const commands = (v: ActionView) => paletteActions(v).filter((a) => 'line' in a.does);
    expect(commands(settings())).toEqual([]);
    // A conversation still loading, or gone, has no box.
    expect(commands(view({ conversation: undefined, hasBox: false }))).toEqual([]);
    expect(commands(view()).length).toBeGreaterThan(20);
    expect(commands(home()).length).toBeGreaterThan(10);
  });

  it('are the slash menu’s: none that need a conversation on home, and none the web can’t run anywhere', () => {
    expect(running(paletteActions(home()), '/retry')).toEqual([]);
    expect(running(paletteActions(view()), '/retry')).toHaveLength(1);
    for (const v of [home(), view()])
      for (const line of ['/resume', '/sessions']) expect(running(paletteActions(v), line)).toEqual([]);
  });

  it('have the shared names, with their /command at the right', () => {
    const [model] = running(paletteActions(view()), '/model');
    expect(model).toMatchObject({
      name: 'Change model',
      about: 'Switch this conversation to another model.',
      key: '/model',
    });
    expect(running(paletteActions(home()), '/model')[0].about).toBe('Pick the model to start on.');
  });

  it('say in the web’s words what /exit does there, and write Quail as the page does', () => {
    const actions = paletteActions(view());
    expect(running(actions, '/exit')[0].name).toBe('Leave this conversation');
    expect(running(actions, '/memory')[0].name).toBe('Show what Quail remembers');
  });

  it('never say the name again beside it, only what the description adds', () => {
    const actions = paletteActions(view());
    expect(running(actions, '/copy')[0]).toMatchObject({ name: 'Copy the last answer', about: '' });
    expect(running(actions, '/code')[0]).toMatchObject({
      name: 'Switch to code mode',
      about: 'Edit files and run commands.',
    });
    expect(running(actions, '/exit')[0].about).toBe('Go home.');
    // Here the name and a comma are part of what is said.
    expect(running(actions, '/delete')[0].about).toBe('Delete a message you sent, its answer and everything after it.');
    for (const { name, about } of actions) expect(about, name).not.toBe(`${name}.`);
  });

  it('list Settings once: the page, which its command finds too', () => {
    for (const v of [view(), home()]) {
      const actions = paletteActions(v);
      expect(running(actions, '/settings')).toEqual([]);
      expect(names(actionSections(actions, '/settings')[0].rows)).toEqual(['Settings']);
      expect(names(actions).filter((n) => /settings/i.test(n))).toEqual(['Settings']);
    }
  });

  it('are the owner’s own too, by their /name, with nothing more at the right', () => {
    const actions = paletteActions(view({ commands: [...BUILT_IN_COMMANDS, ...OWN] }));
    expect(named(actions, '/review')).toMatchObject({ about: 'Review the diff', does: { line: '/review' } });
    expect(named(actions, '/review').key).toBeUndefined();
    expect(named(actions, '/linear:triage').heading).toBe('Your commands');
  });

  it('ask for the words that the ones which need some do nothing without', () => {
    const actions = paletteActions(view({ commands: [...BUILT_IN_COMMANDS, ...OWN] }));
    const asking = actions.flatMap((a) => ('line' in a.does && a.does.asks ? [[a.does.line, a.does.asks]] : []));
    expect(asking).toEqual([
      ['/rename', 'New title'],
      ['/ticket', 'Words to send with /ticket'],
    ]);
  });

  it('take every built-in the engine has, by a name and a heading of its own', () => {
    const offered = paletteActions(view()).filter((a) => 'line' in a.does);
    // Settings is the page, and the web runs no /resume and no /sessions.
    expect(offered).toHaveLength(COMMAND_DESCRIPTORS.length - 3);
    expect(offered.filter((a) => a.heading === 'More')).toEqual([]);
  });
});

describe('the actions of the window', () => {
  const app = (o: Partial<ActionView> = {}) => view({ app: true, ...o });

  it('offer Changes in a conversation that works in a project, in a browser too', () => {
    expect(named(paletteActions(view()), 'Changes').does).toEqual({ command: 'toggleDiff' });
    const chat = view({ conversation: { ...CODE, mode: 'chat' } });
    for (const v of [chat, home(), settings()]) expect(names(paletteActions(v)), v.page).not.toContain('Changes');
  });

  it('offer Stop only while there is something to stop', () => {
    expect(names(paletteActions(view()))).not.toContain('Stop');
    const busy = view({ conversation: { ...CODE, canStop: true } });
    expect(named(paletteActions(busy), 'Stop').does).toEqual({ command: 'stop' });
    // Never the first: the row that Enter takes when nothing was typed.
    expect(names(paletteActions(busy))[0]).toBe('New conversation');
  });

  it('offer the terminal, Find, folders and Finder in the app alone, each where it works', () => {
    const only = ['Terminal', 'Find in this page', 'Open folder…', 'Reveal in Finder'];
    const offered = (v: ActionView) => only.filter((name) => names(paletteActions(v)).includes(name));
    expect(offered(view())).toEqual([]);
    expect(offered(app())).toEqual(only);
    expect(offered(app({ conversation: { ...CODE, cwd: undefined } }))).toEqual(['Find in this page', 'Open folder…']);
    expect(offered(home({ app: true }))).toEqual(['Terminal', 'Find in this page', 'Open folder…']);
    expect(offered(settings({ app: true }))).toEqual(['Find in this page', 'Open folder…']);
  });

  it('never offer Allow or Decline', () => {
    const all = paletteActions(app({ conversation: { ...CODE, canStop: true }, commands: BUILT_IN_COMMANDS }));
    expect(names(all).filter((n) => /allow|decline|approve/i.test(n))).toEqual([]);
  });
});

describe('the shortcuts', () => {
  /** An Electron accelerator as a Mac's menu shows it. */
  const drawn = (accelerator: string) => {
    const keys = accelerator.split('+');
    const has = (...any: string[]) => any.some((k) => keys.includes(k));
    const marks = [has('Ctrl') && '⌃', has('Alt') && '⌥', has('Shift') && '⇧', has('CmdOrCtrl') && '⌘'];
    return `${marks.filter(Boolean).join('')}${keys.at(-1)}`;
  };
  const flat = (list: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    list.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);

  it('are the app menu’s own, for each action the menu has', () => {
    const menu = flat(menuTemplate({ recent: [] }, 'darwin', () => {}));
    const inMenu: Record<string, string> = {
      'New conversation': 'New Conversation',
      Settings: 'Settings…',
      Stop: 'Stop',
      Changes: 'Changes',
      Terminal: 'Terminal',
      'Find in this page': 'Find…',
      'Open folder…': 'Open Folder…',
      'Reveal in Finder': 'Reveal in Finder',
    };
    const actions = paletteActions(view({ app: true, conversation: { ...CODE, canStop: true } }));
    for (const [name, label] of Object.entries(inMenu)) {
      const accelerator = menu.find((i) => i.label === label)?.accelerator;
      expect(named(actions, name).key, name).toBe(drawn(String(accelerator)));
    }
  });

  it('show in the app alone, where they work', () => {
    for (const a of paletteActions(view({ conversation: { ...CODE, canStop: true } })))
      expect(a.key ?? '/', a.name).toMatch(/^\//);
  });
});

describe('the list as it is drawn', () => {
  const actions = paletteActions(view({ commands: [...BUILT_IN_COMMANDS, ...OWN] }));
  const flat = (query: string) => names(actionSections(actions, query).flatMap((s) => s.rows));

  it('is grouped under the slash menu’s headings after the pages, when nothing is typed', () => {
    const sections = actionSections(actions, '  ');
    expect(sections.map((s) => s.heading)).toEqual([
      'Pages and window',
      'Modes',
      'Model',
      'This conversation',
      'Approvals',
      'Tools and memory',
      'Settings',
      'Skills',
      'Your commands',
      'Help',
    ]);
    expect(sections.flatMap((s) => s.rows)).toEqual(actions);
  });

  it('is ranked, with no headings, once something is', () => {
    const [found, ...more] = actionSections(actions, 'memory');
    expect(more).toEqual([]);
    expect(found.heading).toBeUndefined();
    expect(found.rows[0].name).toBe('Memory');
  });

  it('finds an action by its /command, its description and another name of its command', () => {
    expect(flat('/compact')).toEqual(['Compact the conversation']);
    expect(flat('free up')).toEqual(['Compact the conversation']);
    expect(flat('/?')).toEqual(['Show commands and shortcuts']);
  });

  it('is empty when nothing matches', () => {
    expect(actionSections(actions, 'zzzz')).toEqual([]);
  });

  it('gives each row an id of its own', () => {
    expect(new Set(actions.map((a) => a.id)).size).toBe(actions.length);
  });
});

describe('the key that opens it in a browser', () => {
  const press = (o: Partial<Parameters<typeof isFindActionKey>[0]>) => ({
    key: 'p',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...o,
  });

  it('is ⌘P on an Apple keyboard, where ctrl+p moves up a line in a text field', () => {
    for (const platform of ['MacIntel', 'iPad', 'iPhone']) {
      expect(isFindActionKey(press({ metaKey: true }), platform)).toBe(true);
      expect(isFindActionKey(press({ ctrlKey: true }), platform)).toBe(false);
    }
  });

  it('is Ctrl+P elsewhere', () => {
    expect(isFindActionKey(press({ ctrlKey: true }), 'Linux x86_64')).toBe(true);
    expect(isFindActionKey(press({ metaKey: true }), 'Win32')).toBe(false);
  });

  it('is no other key, and takes the letter that Caps Lock makes', () => {
    expect(isFindActionKey(press({ metaKey: true, key: 'P' }), 'MacIntel')).toBe(true);
    for (const o of [{ key: 'o' }, { shiftKey: true }, { altKey: true }, { ctrlKey: true }])
      expect(isFindActionKey(press({ metaKey: true, ...o }), 'MacIntel'), JSON.stringify(o)).toBe(false);
    expect(isFindActionKey(press({}), 'MacIntel')).toBe(false);
  });
});
