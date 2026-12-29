import { describe, expect, it, vi } from 'vitest';
import { AssistiveWatch, readsWholePage } from '../electron/assistive';

const BASIC = ['nativeAPIs', 'webContents'];
const COMPLETE = ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties'];

describe('readsWholePage', () => {
  it('is off for no feature and for the basic mode, which macOS turns on by itself', () => {
    for (const features of [[], ['nativeAPIs'], ['webContents'], BASIC]) expect(readsWholePage(features)).toBe(false);
  });

  it("is on for VoiceOver's complete mode, and for a tool that sets the app's accessibility attribute", () => {
    expect(readsWholePage([...COMPLETE, 'screenReader'])).toBe(true);
    expect(readsWholePage(COMPLETE)).toBe(true);
  });

  it('is on for any one feature beyond the basic mode, and for a name it does not know', () => {
    for (const more of ['inlineTextBoxes', 'extendedProperties', 'screenReader', 'html', 'labelImages', 'pdfPrinting'])
      expect(readsWholePage([...BASIC, more]), more).toBe(true);
    for (const odd of ['somethingNew', 'NativeAPIs', undefined, 1]) expect(readsWholePage([...BASIC, odd])).toBe(true);
  });

  it('is on for anything it cannot read', () => {
    for (const odd of [undefined, null, false, '', 0, {}]) expect(readsWholePage(odd), String(odd)).toBe(true);
  });
});

describe('AssistiveWatch', () => {
  it('tells the pages when a tool turns on or off, and nothing while nothing changes', () => {
    let features: string[] = [];
    const tell = vi.fn();
    const watch = new AssistiveWatch(() => features, tell);
    watch.look();
    watch.look();
    features = BASIC;
    watch.look();
    features = COMPLETE;
    watch.look();
    features = [...COMPLETE, 'screenReader'];
    watch.look();
    features = [];
    watch.look();
    expect(tell.mock.calls).toEqual([[false], [true], [false]]);
  });

  it('answers a page with the mode as it is now, and tells it when a tool comes back before the next look', () => {
    let features = COMPLETE;
    const tell = vi.fn();
    const watch = new AssistiveWatch(() => features, tell);
    watch.look();
    features = BASIC;
    expect(watch.answer()).toBe(false);
    features = COMPLETE;
    watch.look();
    expect(tell.mock.calls).toEqual([[true], [false], [true]]);
  });

  it('counts a mode that cannot be read as on', () => {
    const tell = vi.fn();
    const watch = new AssistiveWatch(() => {
      throw new Error('not ready');
    }, tell);
    watch.look();
    expect(watch.answer()).toBe(true);
    expect(tell.mock.calls).toEqual([[true]]);
  });
});
