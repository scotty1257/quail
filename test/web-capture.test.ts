import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATTACH_ITEMS,
  attachItems,
  canCapture,
  imageFiles,
  pastedText,
  pasteSource,
  sourceGroups,
} from '../web/src/capture';
import type { CaptureSource } from '../web/src/desktop';
import { Composer } from '../web/src/views/Composer';
import { ShotGrid } from '../web/src/views/ScreenshotPicker';

const file = (type: string) => ({ type });

describe('pasteSource', () => {
  it("attaches the paste's own images, in the app and in a browser", () => {
    for (const bridge of [true, false])
      expect(pasteSource({ files: [file('image/png')], types: ['Files'], bridge })).toBe('event');
  });

  it('asks the app when files were copied but none is an image the page can read', () => {
    expect(pasteSource({ files: [], types: ['Files', 'text/plain'], bridge: true })).toBe('app');
    expect(pasteSource({ files: [file('')], types: ['Files'], bridge: true })).toBe('app');
  });

  it('asks the app when the paste carries nothing the page can read at all', () => {
    expect(pasteSource({ files: [], types: [], bridge: true })).toBe('app');
  });

  it('leaves a paste of text to the box, and everything to the box in a browser', () => {
    expect(pasteSource({ files: [], types: ['text/plain', 'text/html'], bridge: true })).toBe('default');
    expect(pasteSource({ files: [], types: ['Files'], bridge: false })).toBe('default');
    expect(pasteSource({ files: [], types: [], bridge: false })).toBe('default');
  });
});

describe('imageFiles', () => {
  it("turns the app's images into files with their names and types", async () => {
    const [made] = imageFiles([{ name: 'a.png', type: 'image/png', bytes: new Uint8Array([1, 2, 3]) }]);
    expect(made).toBeInstanceOf(File);
    expect(made.name).toBe('a.png');
    expect(made.type).toBe('image/png');
    expect([...new Uint8Array(await made.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it('reads them by shape, keeping only images', () => {
    expect(
      imageFiles([
        { name: 'a.png', type: 'image/png', bytes: [1] },
        { name: 'b.txt', type: 'text/plain', bytes: new Uint8Array() },
        { name: 7, type: 'image/png', bytes: new Uint8Array() },
        null,
      ]),
    ).toEqual([]);
    expect(imageFiles('nope')).toEqual([]);
    expect(imageFiles(undefined)).toEqual([]);
  });
});

describe('pastedText', () => {
  it('puts the text over the selection, the caret after it, as a paste would', () => {
    expect(pastedText('hello world', { start: 6, end: 11 }, 'there')).toEqual({ value: 'hello there', caret: 11 });
    expect(pastedText('ab', { start: 1, end: 1 }, 'X')).toEqual({ value: 'aXb', caret: 2 });
  });
});

describe('the attach menu', () => {
  it('offers Screenshot… only in the app, with the calls it needs', () => {
    expect(canCapture(undefined)).toBe(false);
    expect(canCapture({})).toBe(false);
    expect(canCapture({ captureSources: async () => ({ ok: true, sources: [] }) })).toBe(false);
    expect(
      canCapture({
        captureSources: async () => ({ ok: true, sources: [] }),
        capture: async () => ({ ok: false, error: '' }),
      }),
    ).toBe(true);
    expect(attachItems(false)).toEqual([]);
    expect(attachItems(true).map((i) => i.label)).toEqual(['Choose an image…', 'Screenshot…']);
    expect(ATTACH_ITEMS.map((i) => i.id)).toEqual(['choose', 'screenshot']);
  });
});

describe('sourceGroups', () => {
  const s = (id: string, kind: CaptureSource['kind']): CaptureSource => ({ id, name: id, kind, thumbnail: '' });

  it('groups screens before windows, under headings, leaving out an empty group', () => {
    expect(sourceGroups([s('w1', 'window'), s('s1', 'screen'), s('w2', 'window')])).toEqual([
      { heading: 'Screens', sources: [s('s1', 'screen')] },
      { heading: 'Windows', sources: [s('w1', 'window'), s('w2', 'window')] },
    ]);
    expect(sourceGroups([s('w1', 'window')]).map((g) => g.heading)).toEqual(['Windows']);
    expect(sourceGroups([])).toEqual([]);
  });
});

describe('ShotGrid', () => {
  const sources: CaptureSource[] = [
    { id: 'screen:1:0', name: 'Entire screen', kind: 'screen', thumbnail: 'data:image/png;base64,AAAA' },
    { id: 'window:2:0', name: 'Notes "todo"', kind: 'window', thumbnail: '' },
  ];
  const render = (capturing?: string) =>
    renderToStaticMarkup(createElement(ShotGrid, { sources, capturing, onPick: () => {} }));

  it('is a button per source, its name as its label, its thumbnail beside it, grouped under headings', () => {
    const html = render();
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toContain('type="button"');
    expect(html).toContain('Entire screen');
    expect(html).toContain('Notes &quot;todo&quot;');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toMatch(/<h3[^>]*>Screens<\/h3>[\s\S]*<h3[^>]*>Windows<\/h3>/);
    // A source macOS gave no picture of is a blank tile, not a broken image.
    expect(html.match(/<img\b/g)).toHaveLength(1);
  });

  it('turns every button off while one is captured, and marks that one busy', () => {
    const buttons = render('window:2:0').match(/<button\b[^>]*>/g) ?? [];
    for (const b of buttons) expect(b).toContain('disabled=""');
    expect(buttons[1]).toContain('aria-busy="true"');
    expect(buttons[0]).not.toContain('aria-busy="true"');
  });
});

describe("the composer's attach button in the app", () => {
  afterEach(() => vi.unstubAllGlobals());
  const render = () =>
    renderToStaticMarkup(
      createElement(Composer, {
        connection: { request: (() => new Promise(() => {})) as never },
        onError: () => {},
      }),
    );
  const attachButton = (html: string) => html.match(/<button\b[^>]*aria-label="Attach an image"[^>]*>/g) ?? [];

  it('opens a menu when the app can take screenshots', () => {
    vi.stubGlobal('quailDesktop', {
      captureSources: async () => ({ ok: true, sources: [] }),
      capture: async () => ({ ok: false, error: '' }),
    });
    const [button] = attachButton(render());
    expect(button).toMatch(/aria-haspopup="(menu|true)"/);
  });

  it('is the plain picker button in a browser', () => {
    const [button] = attachButton(render());
    expect(button).toBeDefined();
    expect(button).not.toContain('aria-haspopup');
  });
});
