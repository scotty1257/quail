import { describe, expect, it, vi } from 'vitest';
import { AssistiveWatch, usesAssistive } from '../electron/assistive';

const COMPLETE = ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties'];

describe('usesAssistive', () => {
  it('is off only for an empty list of features', () => {
    expect(usesAssistive([])).toBe(false);
  });

  it("is on for VoiceOver's complete mode and for the basic mode of a tool that only asks for the app's role", () => {
    expect(usesAssistive([...COMPLETE, 'screenReader'])).toBe(true);
    expect(usesAssistive(['nativeAPIs', 'webContents'])).toBe(true);
    expect(usesAssistive(['nativeAPIs'])).toBe(true);
  });

  it('is on for anything it cannot read', () => {
    for (const odd of [undefined, null, false, '', 0, {}]) expect(usesAssistive(odd), String(odd)).toBe(true);
  });
});

describe('AssistiveWatch', () => {
  it('tells the pages when a tool turns on or off, and nothing while nothing changes', () => {
    let features: string[] = [];
    const tell = vi.fn();
    const watch = new AssistiveWatch(() => features, tell);
    watch.look();
    watch.look();
    features = ['nativeAPIs', 'webContents'];
    watch.look();
    features = COMPLETE;
    watch.look();
    features = [];
    watch.look();
    expect(tell.mock.calls).toEqual([[false], [true], [false]]);
  });

  it('answers a page that asks with the mode as it is now, not as last told', () => {
    let features: string[] = [];
    const watch = new AssistiveWatch(() => features, vi.fn());
    watch.look();
    features = COMPLETE;
    expect(watch.isOn()).toBe(true);
  });

  it('counts a mode that cannot be read as on', () => {
    const tell = vi.fn();
    const watch = new AssistiveWatch(() => {
      throw new Error('not ready');
    }, tell);
    watch.look();
    expect(watch.isOn()).toBe(true);
    expect(tell.mock.calls).toEqual([[true]]);
  });
});
