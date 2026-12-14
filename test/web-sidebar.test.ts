import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disclosure,
  getCollapsed,
  loadSidebar,
  readCollapsed,
  setCollapsed,
  subscribeSidebar,
  writeCollapsed,
} from '../web/src/sidebar';
import { Shell } from '../web/src/views/Shell';

type Collapsible = { isCollapsed: boolean; onCollapsedChange: (isCollapsed: boolean) => void };

/** What the shell last handed out: SideNav its collapse config, and Recent's first day label its disclosure. */
const handed = vi.hoisted(() => ({
  sidebar: undefined as Collapsible | undefined,
  recentLabel: undefined as { onClick: () => void } | undefined,
}));

// A pass-through that notes the shell's collapse config, so a test can work the toggle as a click on it would.
vi.mock('@astryxdesign/core/SideNav', async (importOriginal) => {
  const real = await importOriginal<typeof import('@astryxdesign/core/SideNav')>();
  const react = await import('react');
  return {
    ...real,
    SideNav: (props: Parameters<typeof real.SideNav>[0]) => {
      handed.sidebar = props.collapsible as Collapsible;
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
    expect(readCollapsed('sidebar', memory({ 'quail.sidebar.collapsed': 'true' }))).toBe(true);
    expect(readCollapsed('recent', memory({ 'quail.sidebar.recentCollapsed': 'true' }))).toBe(true);
    expect(readCollapsed('sidebar', memory({ 'quail.sidebar.collapsed': 'false' }))).toBe(false);
    expect(readCollapsed('sidebar', memory({ 'quail.sidebar.collapsed': 'yes' }))).toBe(false);
    expect(readCollapsed('sidebar', memory())).toBe(false);
    expect(readCollapsed('recent', memory())).toBe(false);
  });

  it('keeps the sidebar and Recent apart', () => {
    const storage = memory({ 'quail.sidebar.collapsed': 'true' });
    expect(readCollapsed('sidebar', storage)).toBe(true);
    expect(readCollapsed('recent', storage)).toBe(false);
  });

  it('is open when storage is blocked or missing', () => {
    expect(readCollapsed('sidebar', { getItem: throwing })).toBe(false);
    expect(readCollapsed('recent', undefined)).toBe(false);
  });
});

describe('writeCollapsed', () => {
  it('round-trips through readCollapsed', () => {
    const storage = memory();
    writeCollapsed('sidebar', true, storage);
    writeCollapsed('recent', true, storage);
    expect(storage.values).toEqual({ 'quail.sidebar.collapsed': 'true', 'quail.sidebar.recentCollapsed': 'true' });
    expect(readCollapsed('sidebar', storage)).toBe(true);
    expect(readCollapsed('recent', storage)).toBe(true);
    writeCollapsed('recent', false, storage);
    expect(readCollapsed('recent', storage)).toBe(false);
    expect(readCollapsed('sidebar', storage)).toBe(true);
  });

  it('does not throw when storage refuses or is missing', () => {
    expect(() => writeCollapsed('sidebar', true, { setItem: throwing })).not.toThrow();
    expect(() => writeCollapsed('sidebar', true, undefined)).not.toThrow();
  });
});

describe("the sidebar's state", () => {
  it('starts open in Node, where there is no stored choice to read', () => {
    expect(getCollapsed('sidebar')).toBe(false);
    expect(getCollapsed('recent')).toBe(false);
  });

  it('loads what this browser stored', () => {
    loadSidebar(memory({ 'quail.sidebar.collapsed': 'true' }));
    expect(getCollapsed('sidebar')).toBe(true);
    expect(getCollapsed('recent')).toBe(false);
    loadSidebar(memory({ 'quail.sidebar.recentCollapsed': 'true' }));
    expect(getCollapsed('sidebar')).toBe(false);
    expect(getCollapsed('recent')).toBe(true);
  });

  it('sets, remembers and tells the listeners', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    const seen: boolean[] = [];
    const off = subscribeSidebar(() => seen.push(getCollapsed('sidebar')));
    setCollapsed('sidebar', true);
    expect(storage.values['quail.sidebar.collapsed']).toBe('true');
    expect(getCollapsed('sidebar')).toBe(true);
    setCollapsed('recent', true);
    expect(storage.values['quail.sidebar.recentCollapsed']).toBe('true');
    off();
    setCollapsed('sidebar', false);
    expect(seen).toEqual([true, true]);
    expect(getCollapsed('sidebar')).toBe(false);
  });

  it('still changes for this visit when storage refuses', () => {
    vi.stubGlobal('localStorage', { getItem: throwing, setItem: throwing });
    setCollapsed('sidebar', true);
    expect(getCollapsed('sidebar')).toBe(true);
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
      memory({ 'quail.sidebar.collapsed': 'true', 'quail.sidebar.recentCollapsed': 'true' }),
    );
    // The module itself, as a fresh page loads it, not this file's pass-through of it.
    const fresh = await vi.importActual<typeof import('../web/src/sidebar')>('../web/src/sidebar');
    expect(fresh.getCollapsed('sidebar')).toBe(true);
    expect(fresh.getCollapsed('recent')).toBe(true);
  });
});

describe("the shell's toggles", () => {
  const render = () =>
    renderToStaticMarkup(
      createElement(
        Shell,
        { current: 'home', recent: [{ id: 'a', title: 'Alpha' }] } as Parameters<typeof Shell>[0],
        'body',
      ),
    );

  it('collapsing the sidebar is remembered and shows the rail', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    expect(render()).toContain('aria-label="Collapse sidebar"');
    handed.sidebar?.onCollapsedChange(true);
    expect(storage.values['quail.sidebar.collapsed']).toBe('true');
    expect(render()).toContain('aria-label="Expand sidebar"');
  });

  it('folding Recent from its first day label is remembered and shows it folded', () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    expect(render()).toMatch(/aria-expanded="true"[^>]*>Today<span class="sr-only">, recent conversations/);
    handed.recentLabel?.onClick();
    expect(storage.values['quail.sidebar.recentCollapsed']).toBe('true');
    expect(render()).toMatch(/aria-expanded="false"[^>]*>Today<span class="sr-only">, recent conversations/);
  });
});
