import { afterEach, describe, expect, it, vi } from 'vitest';

/** A fresh copy of the module: what `quail web` says of its process holds for the rest of it. */
const fresh = async () => {
  vi.resetModules();
  return import('../src/util/surface');
};

describe('surface', () => {
  afterEach(() => {
    delete (process.versions as { electron?: string }).electron;
  });

  it('is the terminal until quail web says that browsers read this process', async () => {
    const { servesBrowsers, surface } = await fresh();
    expect(surface()).toBe('terminal');
    servesBrowsers();
    expect(surface()).toBe('web');
  });

  it('is the app inside Electron', async () => {
    const { surface } = await fresh();
    Object.defineProperty(process.versions, 'electron', { value: '41.0.0', configurable: true });
    expect(surface()).toBe('app');
  });
});
