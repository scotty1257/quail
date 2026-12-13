import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCollapsed,
  loadSidebar,
  readCollapsed,
  setCollapsed,
  subscribeSidebar,
  writeCollapsed,
} from '../web/src/sidebar';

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
