import { SideNavRenderContext } from '@astryxdesign/core/SideNav';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disclosure,
  forgetAssistant,
  getCollapsed,
  loadSidebar,
  noteAssistant,
  readCollapsed,
  setCollapsed,
  subscribeSidebar,
  writeCollapsed,
} from '../web/src/sidebar';
import { Shell, ShellNav } from '../web/src/views/Shell';

/** What the shell last handed out: SideNav its collapse config, and Recent's first day label its disclosure. */
const handed = vi.hoisted(() => ({
  sidebar: undefined as { isCollapsed?: boolean; hasButton?: boolean } | undefined,
  recentLabel: undefined as { onClick: () => void } | undefined,
}));

// A pass-through that notes the shell's collapse config, so a test can read what the wide window's sidebar is.
vi.mock('@astryxdesign/core/SideNav', async (importOriginal) => {
  const real = await importOriginal<typeof import('@astryxdesign/core/SideNav')>();
  const react = await import('react');
  return {
    ...real,
    SideNav: (props: Parameters<typeof real.SideNav>[0]) => {
      handed.sidebar = props.collapsible as typeof handed.sidebar;
      return react.createElement(real.SideNav, props);
    },
  };
});

// A pass-through that notes the disclosure the shell builds for Recent's first day label, so a test can click it.
vi.mock('../web/src/sidebar', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/src/sidebar')>();
  return {
    ...real,
    disclosure: (...args: Parameters<typeof real.disclosure>) => {
      const props = real.disclosure(...args);
      handed.recentLabel = props;
      return props;
    },
  };
});

/** A storage holding `values`, recording what is written to it. */
const memory = (values: Record<string, string> = {}) => ({
  values,
  getItem: (key: string) => values[key] ?? null,
  setItem: (key: string, value: string) => {
    values[key] = value;
  },
});
const throwing = () => {
  throw new Error('blocked');
};

afterEach(() => {
  vi.unstubAllGlobals();
  loadSidebar(undefined);
});

describe('readCollapsed', () => {
  it('is open unless this browser stored collapsed', () => {
    expect(readCollapsed('recent', memory({ 'quail.sidebar.recentCollapsed': 'true' }))).toBe(true);
    expect(readCollapsed('settings.models', memory({ 'quail.settings.models.collapsed': 'true' }))).toBe(true);
    expect(readCollapsed('recent', memory({ 'quail.sidebar.recentCollapsed': 'false' }))).toBe(false);
    expect(readCollapsed('recent', memory({ 'quail.sidebar.recentCollapsed': 'yes' }))).toBe(false);
    expect(readCollapsed('recent', memory())).toBe(false);
    expect(readCollapsed('settings.models', memory())).toBe(false);
  });

  it('keeps Recent and each settings section apart', () => {
    const storage = memory({ 'quail.sidebar.recentCollapsed': 'true' });
    expect(readCollapsed('recent', storage)).toBe(true);
    expect(readCollapsed('settings.models', storage)).toBe(false);
  });

  it('is open when storage is blocked or missing', () => {
    expect(readCollapsed('recent', { getItem: throwing })).toBe(false);
    expect(readCollapsed('recent', undefined)).toBe(false);
  });
});

describe('writeCollapsed', () => {
  it('round-trips through readCollapsed', () => {
    const storage = memory();
    writeCollapsed('recent', true, storage);
    writeCollapsed('settings.models', true, storage);
    expect(storage.values).toEqual({
      'quail.sidebar.recentCollapsed': 'true',
      'quail.settings.models.collapsed': 'true',
    });
    expect(readCollapsed('recent', storage)).toBe(true);
    expect(readCollapsed('settings.models', storage)).toBe(true);
    writeCollapsed('recent', false, storage);
    expect(readCollapsed('recent', storage)).toBe(false);
    expect(readCollapsed('settings.models', storage)).toBe(true);
  });

  it('does not throw when storage refuses or is missing', () => {
    expect(() => writeCollapsed('recent', true, { setItem: throwing })).not.toThrow();
    expect(() => writeCollapsed('recent', true, undefined)).not.toThrow();
  });
});

describe("the sidebar's state", () => {
  it('starts open in Node, where there is no stored choice to read', () => {
    expect(getCollapsed('recent')).toBe(false);
    expect(getCollapsed('settings.models')).toBe(false);
  });

  it('loads what this browser stored', () => {
    loadSidebar(memory({ 'quail.settings.models.collapsed': 'true' }));
    expect(getCollapsed('settings.models')).toBe(true);
    expect(getCollapsed('recent')).toBe(false);
    loadSidebar(memory({ 'quail.sidebar.recentCollapsed': 'true' }));
    expect(getCollapsed('settings.models')).toBe(false);
    expect(getCollapsed('recent')).toBe(true);
  });

  it('sets, remembers and tells the listeners', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    const seen: boolean[] = [];
    const off = subscribeSidebar(() => seen.push(getCollapsed('recent')));
    setCollapsed('recent', true);
    expect(storage.values['quail.sidebar.recentCollapsed']).toBe('true');
    expect(getCollapsed('recent')).toBe(true);
    setCollapsed('settings.models', true);
    expect(storage.values['quail.settings.models.collapsed']).toBe('true');
    off();
    setCollapsed('recent', false);
    expect(seen).toEqual([true, true]);
    expect(getCollapsed('recent')).toBe(false);
  });

  it('still changes for this visit when storage refuses', () => {
    vi.stubGlobal('localStorage', { getItem: throwing, setItem: throwing });
    setCollapsed('recent', true);
    expect(getCollapsed('recent')).toBe(true);
  });
});

describe('disclosure', () => {
  it("gives a label its state and the list it controls, and a click that flips the part's state", () => {
    const onCollapsedChange = vi.fn();
    const open = disclosure({ isCollapsed: false, onCollapsedChange }, 'list');
    expect(open['aria-expanded']).toBe(true);
    expect(open['aria-controls']).toBe('list');
    open.onClick();
    expect(onCollapsedChange).toHaveBeenLastCalledWith(true);
    const folded = disclosure({ isCollapsed: true, onCollapsedChange }, 'list');
    expect(folded['aria-expanded']).toBe(false);
    folded.onClick();
    expect(onCollapsedChange).toHaveBeenLastCalledWith(false);
  });
});

describe('loading the page', () => {
  it('reads the stored choices, so a reload keeps them', async () => {
    vi.resetModules();
    vi.stubGlobal('document', {});
    vi.stubGlobal(
      'localStorage',
      memory({ 'quail.settings.models.collapsed': 'true', 'quail.sidebar.recentCollapsed': 'true' }),
    );
    // The module itself, as a fresh page loads it, not this file's pass-through of it.
    const fresh = await vi.importActual<typeof import('../web/src/sidebar')>('../web/src/sidebar');
    expect(fresh.getCollapsed('settings.models')).toBe(true);
    expect(fresh.getCollapsed('recent')).toBe(true);
  });
});

describe("the shell's sidebar", () => {
  const recent = [{ id: 'a', title: 'Alpha' }];

  it("keeps a wide window's sidebar folded into the rail, with no toggle and nothing stored", () => {
    const storage = memory({ 'quail.sidebar.collapsed': 'false' });
    vi.stubGlobal('localStorage', storage);
    loadSidebar(storage);
    renderToStaticMarkup(createElement(Shell, { current: 'home', recent } as Parameters<typeof Shell>[0], 'body'));
    expect(handed.sidebar).toEqual({ isCollapsed: true, hasButton: false });
    expect(storage.values).toEqual({ 'quail.sidebar.collapsed': 'false' });
  });

  it("folding Recent from its first day label in the phone's drawer is remembered and shows it folded", () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    const drawer = () =>
      renderToStaticMarkup(
        createElement(
          SideNavRenderContext,
          { value: 'drawer-content' },
          createElement(ShellNav, { current: 'home', recent }),
        ),
      );
    expect(drawer()).toMatch(/aria-expanded="true"[^>]*>Today<span class="sr-only">, recent conversations/);
    handed.recentLabel?.onClick();
    expect(storage.values['quail.sidebar.recentCollapsed']).toBe('true');
    expect(drawer()).toMatch(/aria-expanded="false"[^>]*>Today<span class="sr-only">, recent conversations/);
  });

  it('lists Assistant after Projects and the app’s Money, with the number of what waits there in its name and on the row', () => {
    const html = (client: 'browser' | 'desktop') =>
      renderToStaticMarkup(createElement(Shell, { current: 'home', client } as Parameters<typeof Shell>[0], 'body'));
    const pages = (markup: string) => [...markup.matchAll(/data-page="([^"]*)"/g)].map((m) => m[1]);
    for (const client of ['browser', 'desktop'] as const) {
      const money = client === 'desktop' ? ['money'] : [];
      const first = ['home', 'sessions', 'projects', ...money, 'assistant'];
      expect(pages(html(client)).slice(0, first.length)).toEqual(first);
      expect(html(client)).not.toContain('data-count');
    }
    noteAssistant(3, 2, 1);
    try {
      for (const client of ['browser', 'desktop'] as const) {
        expect(html(client)).toMatch(/<a [^>]*data-page="assistant"[^>]*data-count="3"/);
        expect(html(client)).toMatch(/<a [^>]*aria-label="Assistant, 3 waiting"/);
      }
    } finally {
      forgetAssistant();
    }
  });
});
