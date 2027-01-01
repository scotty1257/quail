import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import { holdFocus } from '../web/src/composer';
import {
  BUILT_IN_COMMANDS,
  changesNothing,
  commandHint,
  commandMenu,
  gapBetween,
  menuPlacement,
  offeredCommands,
  roomAround,
  scrollToShow,
} from '../web/src/slashmenu';
import { Composer, ComposerMenu } from '../web/src/views/Composer';

/** Every built-in command, as command.list hands them to the page. */
const ALL = COMMAND_DESCRIPTORS.map((d) => ({ name: d.name, aliases: [...d.aliases], help: d.help }));
const names = (list: { name: string }[]) => list.map((c) => c.name);

const ROWS = [
  { value: '/help ', label: '/help', hint: 'Show commands and shortcuts.' },
  { value: '/code ', label: '/code', hint: 'Start in code mode: edit files and run commands.' },
  { value: '/model ', label: '/model' },
];

const menu = (o: Partial<Parameters<typeof ComposerMenu>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(ComposerMenu, {
      id: 'm',
      label: 'Commands',
      sections: [{ rows: ROWS }],
      selected: 1,
      onHover: () => {},
      onPick: () => {},
      ...o,
    }),
  );

/** Every element in a tree of React elements, depth first: ComposerMenu uses no hooks, so it can be called directly. */
function elements(node: unknown): { type: unknown; props: Record<string, unknown> }[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as { type: unknown; props: Record<string, unknown> };
  return [el, ...elements(el.props.children)];
}

describe('the commands the menu offers', () => {
  /** What acts on a conversation's turns, answers, files or speed, or on the conversation itself. */
  const NEEDS_ONE = [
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
  ];

  it('leaves out on home the commands that need a conversation, and offers them in one', () => {
    const home = names(offeredCommands(ALL, 'home'));
    const conversation = names(offeredCommands(ALL, 'conversation'));
    for (const name of NEEDS_ONE) {
      expect(home, name).not.toContain(name);
      expect(conversation, name).toContain(name);
    }
  });

  it('offers on home every other command, in the order the terminal lists them', () => {
    expect(names(offeredCommands(ALL, 'home'))).toEqual([
      '/help',
      '/code',
      '/work',
      '/chat',
      '/model',
      '/connect',
      '/heavy',
      '/think',
      '/tune',
      '/unload',
      '/image',
      '/auto',
      '/plan',
      '/agents',
      '/mcp',
      '/permissions',
      '/trust',
      '/web',
      '/say',
      '/context',
      '/rename',
      '/memory',
      '/todos',
      '/schedule',
      '/assistant',
      '/tell-me-when',
      '/config',
      '/settings',
      '/view3d',
      '/mockup',
      '/doctor',
    ]);
  });

  it('offers on home the commands that work on the conversation a line starts: its prompt and tools, its name', () => {
    expect(names(offeredCommands(ALL, 'home'))).toEqual(expect.arrayContaining(['/context', '/rename']));
  });

  it('offers nowhere the commands the web answers with a pointer to its Conversations page', () => {
    for (const place of ['home', 'conversation'] as const) {
      expect(names(offeredCommands(ALL, place))).not.toContain('/resume');
      expect(names(offeredCommands(ALL, place))).not.toContain('/sessions');
    }
  });

  it('does not offer what only the app may do before the engine has listed it', () => {
    expect(names([...BUILT_IN_COMMANDS])).not.toContain('/unload');
    expect(names([...BUILT_IN_COMMANDS])).toContain('/tune');
  });

  it('offers a command it does not know, which the engine may have added since', () => {
    const added = { name: '/brew', aliases: [], help: 'make tea' };
    expect(names(offeredCommands([...ALL, added], 'home'))).toContain('/brew');
    expect(names(offeredCommands([...ALL, added], 'conversation'))).toContain('/brew');
  });
});

describe("the words beside each command, the web's own", () => {
  const entry = (name: string) => ALL.find((c) => c.name === name) ?? { name, aliases: [], help: '' };

  it('say what a command does on home, before a conversation exists, and what it does in one', () => {
    expect(commandHint(entry('/code'), 'home')).toBe('Start in code mode: edit files and run commands.');
    expect(commandHint(entry('/code'), 'conversation')).toBe('Switch to code mode: edit files and run commands.');
    expect(commandHint(entry('/model'), 'home')).toBe('Pick the model to start on.');
    expect(commandHint(entry('/help'), 'home')).toBe(commandHint(entry('/help'), 'conversation'));
    expect(commandHint(entry('/rename'), 'home')).toBe('Name the conversation this message starts.');
    expect(commandHint(entry('/context'), 'home')).toBe(
      'Show how much context the prompt and tools take before you start.',
    );
  });

  it('never speak on home of “this conversation”, which does not exist yet', () => {
    for (const c of offeredCommands(ALL, 'home'))
      expect(commandHint(c, 'home'), c.name).not.toMatch(/this conversation/i);
  });

  it('are sentences in sentence case, with none of the terminal’s syntax', () => {
    for (const place of ['home', 'conversation'] as const) {
      for (const c of offeredCommands(ALL, place)) {
        const hint = commandHint(c, place);
        expect(hint, c.name).toMatch(/^[A-Z].*\.$/);
        // No command in the words (“/model save makes it the default”), and no arguments to type.
        expect(hint, c.name).not.toMatch(/\/[a-z]|<|\[|·|→/);
        expect(hint, c.name).not.toContain("'");
      }
    }
  });

  it('cover every command the menu can show: a missing one falls back to the terminal’s, listed here', () => {
    // A command the engine lists that the web has no words for shows the terminal's help. This list is the gap:
    // give each command in it a line in slashmenu.ts.
    const fallsBack = (place: 'home' | 'conversation') =>
      offeredCommands(ALL, place)
        .filter((c) => commandHint(c, place) === c.help)
        .map((c) => c.name);
    expect(fallsBack('home')).toEqual([]);
    expect(fallsBack('conversation')).toEqual([]);
    expect(commandHint({ name: '/brew', aliases: [], help: 'make tea' }, 'home')).toBe('make tea');
  });
});

describe('the order of the slash menu', () => {
  const headings = (typed: string, place: 'home' | 'conversation') =>
    commandMenu(ALL, typed, place).map((s) => s.heading);
  const rowsUnder = (heading: string, place: 'home' | 'conversation') =>
    commandMenu(ALL, '/', place)
      .find((s) => s.heading === heading)
      ?.rows.map((r) => r.label);

  it('groups every command under a small heading when only / is typed: modes, the model, this conversation, help', () => {
    expect(headings('/', 'conversation')).toEqual([
      'Modes',
      'Model',
      'This conversation',
      'Approvals',
      'Tools and memory',
      'Settings',
      'Help',
    ]);
    expect(rowsUnder('Modes', 'conversation')).toEqual(['/code', '/work', '/chat']);
    expect(rowsUnder('Model', 'conversation')).toEqual([
      '/model',
      '/connect',
      '/heavy',
      '/think',
      '/tune',
      '/unload',
      '/web',
      '/say',
    ]);
    expect(rowsUnder('Approvals', 'conversation')).toEqual(['/auto', '/plan', '/permissions', '/trust']);
    expect(rowsUnder('Help', 'conversation')).toEqual(['/help', '/doctor']);
    // Within a heading the web sets its own order: going back over the conversation first, where the terminal starts
    // with /output and /jobs.
    expect(rowsUnder('This conversation', 'conversation')?.slice(0, 3)).toEqual(['/retry', '/edit', '/delete']);
  });

  it('says /connect shows where a key is set, since a page takes none itself', () => {
    const rows = commandMenu(ALL, '/', 'conversation').flatMap((s) => s.rows);
    const connect = rows.find((r) => r.label === '/connect');
    expect(JSON.stringify(connect)).toContain('See where to set a hosted provider’s API key.');
  });

  it('promises of /tune only what a browser can set too, which is not the context window', () => {
    const rows = commandMenu(ALL, '/', 'conversation').flatMap((s) => s.rows);
    const tune = JSON.stringify(rows.find((r) => r.label === '/tune'));
    expect(tune).toContain('temperature');
    expect(tune).not.toMatch(/context window|batch|reload/i);
  });

  it('lists every command it offers once, under one heading', () => {
    for (const place of ['home', 'conversation'] as const) {
      const listed = commandMenu(ALL, '/', place).flatMap((s) => s.rows.map((r) => r.label));
      expect([...listed].sort(), place).toEqual(names(offeredCommands(ALL, place)).sort());
    }
  });

  it('leaves out on home a heading with nothing under it', () => {
    expect(headings('/', 'home')).toEqual([
      'Modes',
      'Model',
      'The new conversation',
      'Approvals',
      'Tools and memory',
      'Settings',
      'Help',
    ]);
  });

  it('heads home’s commands for a conversation as the one a line starts, since there is none yet', () => {
    expect(rowsUnder('The new conversation', 'home')).toEqual(['/rename', '/context']);
    expect(headings('/', 'conversation')).not.toContain('The new conversation');
  });

  it('shows the matches alone, with no headings, once a name is being typed', () => {
    const typed = commandMenu(ALL, '/co', 'conversation');
    expect(typed).toHaveLength(1);
    expect(typed[0].heading).toBeUndefined();
    expect(typed[0].rows.map((r) => r.label)).toEqual([
      '/code',
      '/connect',
      '/compact',
      '/context',
      '/copy',
      '/config',
    ]);
    expect(commandMenu(ALL, '/zz', 'conversation')).toEqual([]);
  });

  it('gives each row the line to put in the box and the words for where the composer is', () => {
    const [code] = commandMenu(ALL, '/cod', 'home')[0].rows;
    expect(code).toEqual({
      value: '/code ',
      label: '/code',
      hint: 'Start in code mode: edit files and run commands.',
    });
  });

  it('marks the command that is typed in full, by its name or another of its names, and puts it first', () => {
    const complete = (typed: string, list = ALL) =>
      commandMenu(list, typed, 'conversation').flatMap((s) => s.rows.filter((r) => r.complete).map((r) => r.label));
    expect(complete('/export')).toEqual(['/export']);
    expect(complete('/compact')).toEqual(['/compact']);
    expect(complete('/model')).toEqual(['/model']);
    expect(complete('/quit')).toEqual(['/exit']);
    expect(complete('/expor')).toEqual([]);
    expect(complete('/')).toEqual([]);
    const review = ['/review-pr', '/review'].map((name) => ({ name, aliases: [], help: name }));
    const rows = commandMenu(review, '/review', 'conversation')[0].rows;
    expect(rows.map((r) => [r.label, r.complete])).toEqual([
      ['/review', true],
      ['/review-pr', undefined],
    ]);
  });

  it('does not mark one that still needs a word', () => {
    const rename = commandMenu(ALL, '/rename', 'conversation')[0].rows;
    expect(rename.map((r) => [r.label, r.complete])).toEqual([['/rename', undefined]]);
  });

  it('marks one of your own only when the engine says that it needs no words', () => {
    const fix = { name: '/fix', aliases: [], help: 'Fix an issue.', source: 'command' as const };
    const marked = (needsWords?: boolean) => commandMenu([{ ...fix, needsWords }], '/fix', 'home')[0].rows[0].complete;
    expect([marked(false), marked(true), marked()]).toEqual([true, undefined, undefined]);
  });

  it('changes nothing for a row that is typed already: a command that needs no words, or a folder', () => {
    const [ship, rename, src] = [
      { value: '/ship ', label: '/ship', complete: true },
      { value: '/rename ', label: '/rename' },
      { value: 'Look at @src/', label: 'src/', caret: 13 },
    ];
    expect(changesNothing(ship, '/ship', 5)).toBe(true);
    expect(changesNothing(rename, '/rename', 7)).toBe(false);
    expect(changesNothing(src, 'Look at @src/', 13)).toBe(true);
    expect(changesNothing(src, 'Look at @sr', 11)).toBe(false);
    // Picking a file before other words moves the caret past the space, so that typing goes on.
    expect(changesNothing({ value: '@a.md and', label: 'a.md', caret: 6 }, '@a.md and', 5)).toBe(false);
    expect(changesNothing(undefined, '/ship', 5)).toBe(false);
  });

  it('puts a command it has no heading for under More, before Help', () => {
    const added = { name: '/brew', aliases: [], help: 'make tea' };
    const menu = commandMenu([...ALL, added], '/', 'home');
    expect(menu.map((s) => s.heading).slice(-2)).toEqual(['More', 'Help']);
    expect(menu.find((s) => s.heading === 'More')?.rows.map((r) => r.label)).toEqual(['/brew']);
  });
});

describe('your skills, commands and MCP prompts in the slash menu', () => {
  /** What the engine's `own` list adds, as the page merges it after the built-ins. */
  const OWN = [
    { name: '/review', aliases: [], help: 'Review the staged diff.', source: 'command' as const },
    { name: '/better-ui', aliases: [], help: 'Polishes surfaces and icons.', source: 'skill' as const },
    {
      name: '/better-accessibility',
      aliases: [],
      help: 'Reviews keyboard and focus behavior.',
      source: 'skill' as const,
    },
    { name: '/github:pr', aliases: [], help: 'Summarize a pull request.', source: 'mcp' as const },
  ];
  const LIST = [...ALL, ...OWN];
  const rowsUnder = (heading: string, place: 'home' | 'conversation') =>
    commandMenu(LIST, '/', place).find((s) => s.heading === heading)?.rows;

  it('heads them Skills and Your commands, after the built-in groups and before Help, on home and in a conversation', () => {
    for (const place of ['home', 'conversation'] as const) {
      expect(
        commandMenu(LIST, '/', place)
          .map((s) => s.heading)
          .slice(-3),
        place,
      ).toEqual(['Skills', 'Your commands', 'Help']);
      expect(rowsUnder('Skills', place), place).toEqual([
        { value: '/better-ui ', label: '/better-ui', hint: 'Polishes surfaces and icons.' },
        {
          value: '/better-accessibility ',
          label: '/better-accessibility',
          hint: 'Reviews keyboard and focus behavior.',
        },
      ]);
      expect(
        rowsUnder('Your commands', place)?.map((r) => r.label),
        place,
      ).toEqual(['/review', '/github:pr']);
    }
  });

  it('puts them after More, which holds a built-in the web has no place for', () => {
    const added = { name: '/brew', aliases: [], help: 'make tea' };
    const headings = commandMenu([...LIST, added], '/', 'conversation').map((s) => s.heading);
    expect(headings.slice(-4)).toEqual(['More', 'Skills', 'Your commands', 'Help']);
  });

  it('finds a skill by the start of its name, with its description beside it', () => {
    expect(commandMenu(LIST, '/bet', 'conversation')).toEqual([
      {
        rows: [
          { value: '/better-ui ', label: '/better-ui', hint: 'Polishes surfaces and icons.' },
          {
            value: '/better-accessibility ',
            label: '/better-accessibility',
            hint: 'Reviews keyboard and focus behavior.',
          },
        ],
      },
    ]);
  });
});

describe('the room the menu floats in', () => {
  it('runs from the box to the nearest edge of the window or of a scrolling area round it', () => {
    const box = { top: 500, bottom: 560 };
    expect(roomAround(box, [{ top: 0, bottom: 900 }])).toEqual({ above: 500, below: 340 });
    // A conversation scrolls inside the main area, under the corner's row: the menu stops at the scroller's top.
    expect(
      roomAround(box, [
        { top: 64, bottom: 880 },
        { top: 0, bottom: 900 },
      ]),
    ).toEqual({ above: 436, below: 320 });
  });

  it('is never less than none, when the box is scrolled past an edge', () => {
    expect(roomAround({ top: -20, bottom: 40 }, [{ top: 0, bottom: 900 }])).toEqual({ above: 0, below: 860 });
  });

  it('takes off the gap to the box and as much again from the edge, so the stylesheet uses the room as it is', () => {
    const box = { top: 500, bottom: 560 };
    expect(roomAround(box, [{ top: 0, bottom: 900 }], 4)).toEqual({ above: 492, below: 332 });
    expect(roomAround({ top: 6, bottom: 60 }, [{ top: 0, bottom: 900 }], 4)).toEqual({ above: 0, below: 832 });
  });

  it('reads the gap from where the menu stands now, above the box or below it', () => {
    const box = { top: 500, bottom: 560 };
    expect(gapBetween(box, { top: 176, bottom: 496 })).toBe(4);
    expect(gapBetween(box, { top: 564, bottom: 884 })).toBe(4);
    // Not yet laid out: no gap.
    expect(gapBetween({ top: 0, bottom: 0 }, { top: 0, bottom: 0 })).toBe(0);
  });
});

describe('the menu scrolling to the highlighted row', () => {
  const view = { scrollTop: 100, height: 200 };

  it('stays put while the row shows whole', () => {
    expect(scrollToShow({ top: 120, bottom: 148 }, view)).toBe(100);
  });

  it('moves as little as shows a row above or below what shows, with the padding beyond it', () => {
    expect(scrollToShow({ top: 80, bottom: 108 }, view, 4)).toBe(76);
    expect(scrollToShow({ top: 290, bottom: 318 }, view, 4)).toBe(122);
  });

  it('goes back to the very top for the first row, and never above it', () => {
    expect(scrollToShow({ top: 4, bottom: 32 }, view, 4)).toBe(0);
    expect(scrollToShow({ top: 2, bottom: 30 }, view, 4)).toBe(0);
  });

  it('shows a span taller than the menu from its top', () => {
    expect(scrollToShow({ top: 400, bottom: 700 }, view)).toBe(400);
  });
});

describe('where the menu floats', () => {
  it('floats above the box when it fits there, and takes the room above as its most', () => {
    expect(menuPlacement({ above: 400, below: 600 }, 320)).toEqual({ side: 'above', room: 400 });
  });

  it('stays above when it does not fit but there is no more room below; it scrolls inside the room', () => {
    expect(menuPlacement({ above: 200, below: 150 }, 320)).toEqual({ side: 'above', room: 200 });
  });

  it('goes below only when it does not fit above and there is more room below', () => {
    expect(menuPlacement({ above: 120, below: 400 }, 320)).toEqual({ side: 'below', room: 400 });
  });
});

describe("the composer's menu", () => {
  it('floats in a wrapper that casts its shadow, on the side it was placed, with its room', () => {
    const html = menu({ placement: { side: 'above', room: 412 } });
    expect(html).toMatch(/^<div class="menu-lift" data-side="above" style="--menu-room:412px">/);
    // Until it is measured it floats above, with no room of its own beyond the menu's cap.
    expect(menu()).toMatch(/^<div class="menu-lift" data-side="above">/);
    expect(menu({ placement: { side: 'below', room: 300 } })).toContain('data-side="below"');
  });

  it('is a listbox, named, whose rows are options with ids the message box can point at', () => {
    const html = menu();
    expect(html).toContain('<div role="listbox" id="m" aria-label="Commands">');
    expect(html.match(/role="option"/g)).toHaveLength(3);
    expect(html).toMatch(/<div[^>]*id="m-0"[^>]*>/);
    expect(html).toMatch(/<div[^>]*id="m-2"[^>]*>/);
  });

  it('marks the highlighted row as selected, in Covey’s fill, and no other', () => {
    const html = menu({ selected: 1 });
    const options = html.match(/<div[^>]*role="option"[^>]*>/g) ?? [];
    expect(options[1]).toContain('aria-selected="true"');
    expect(options[1]).toContain('menu-selected');
    for (const other of [options[0], options[2]]) {
      expect(other).toContain('aria-selected="false"');
      expect(other).not.toContain('menu-selected');
    }
  });

  it('shows each row’s name, and its words when it has some', () => {
    const html = menu();
    expect(html).toContain('<span class="menu-name">/code</span>');
    expect(html).toContain('<span class="menu-hint">Start in code mode: edit files and run commands.</span>');
    expect(html.match(/class="menu-hint"/g)).toHaveLength(2);
  });

  it('keeps the focus in the message box when a row is pressed, and picks the row on the click', () => {
    const picked: string[] = [];
    const hovered: number[] = [];
    const tree = ComposerMenu({
      id: 'm',
      label: 'Commands',
      sections: [{ rows: ROWS }],
      selected: 0,
      onHover: (i) => hovered.push(i),
      onPick: (row) => picked.push(row.label),
    });
    const all = elements(tree);
    expect(all.some((e) => e.props.className === 'menu' && e.props.onMouseDown === holdFocus)).toBe(true);
    const options = all.filter((e) => e.props.role === 'option');
    (options[2].props.onClick as () => void)();
    (options[1].props.onMouseMove as () => void)();
    // The pointer on the row already highlighted moves nothing.
    (options[0].props.onMouseMove as () => void)();
    expect(picked).toEqual(['/model']);
    expect(hovered).toEqual([1]);
  });
});

describe("the composer's menu under headings", () => {
  const sections = [
    { heading: 'Modes', rows: ROWS.slice(1, 2) },
    { heading: 'Help', rows: [ROWS[0], ROWS[2]] },
  ];

  it('holds each heading’s rows in a group the heading names, which a screen reader hears as it enters', () => {
    const html = menu({ sections, selected: 2 });
    const groups = html.match(/<div role="group" aria-labelledby="[^"]+">/g) ?? [];
    expect(groups).toEqual(['<div role="group" aria-labelledby="m-h0">', '<div role="group" aria-labelledby="m-h1">']);
    // The heading names the group, and is not read again as a row of the list.
    expect(html).toContain('<div id="m-h0" class="menu-heading" aria-hidden="true">Modes</div>');
    expect(html).toContain('<div id="m-h1" class="menu-heading" aria-hidden="true">Help</div>');
  });

  it('counts the rows straight through the groups, so the arrows and the ids run on past a heading', () => {
    const html = menu({ sections, selected: 2 });
    const options = html.match(/<div[^>]*role="option"[^>]*>/g) ?? [];
    expect(options.map((o) => o.match(/id="([^"]+)"/)?.[1])).toEqual(['m-0', 'm-1', 'm-2']);
    expect(options[2]).toContain('aria-selected="true"');
    expect(html.indexOf('/code')).toBeLessThan(html.indexOf('/help'));
  });

  it('picks and highlights by the place in the whole list', () => {
    const hovered: number[] = [];
    const picked: string[] = [];
    const tree = ComposerMenu({
      id: 'm',
      label: 'Commands',
      sections,
      selected: 0,
      onHover: (i) => hovered.push(i),
      onPick: (row) => picked.push(row.label),
    });
    const options = elements(tree).filter((e) => e.props.role === 'option');
    (options[2].props.onMouseMove as () => void)();
    (options[1].props.onClick as () => void)();
    expect(hovered).toEqual([2]);
    expect(picked).toEqual(['/help']);
  });
});

describe("the composer's message box", () => {
  it('says it offers a list of suggestions, and points at no menu while none is open', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, { connection: { request: (() => new Promise(() => {})) as never }, onError: () => {} }),
    );
    const box = html.match(/<textarea\b[^>]*>/)?.[0] ?? '';
    expect(box).toContain('aria-autocomplete="list"');
    expect(box).not.toContain('aria-controls');
    expect(box).not.toContain('aria-activedescendant');
  });
});
