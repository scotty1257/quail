import { EventEmitter } from 'node:events';
import { render, Static, Text } from 'ink';
import { createElement as h } from 'react';
import { describe, expect, it } from 'vitest';
import { transcriptKey } from '../src/ui/viewport';

/** A stand-in for the terminal that records everything Ink writes. */
class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 24;
  isTTY = false;
  out = '';
  write(s: string) {
    this.out += s;
    return true;
  }
}

type Row = { id: number; text: string };

/** The transcript as app.tsx draws it inline: an Ink <Static> keyed by `transcriptKey`. */
const row = (it: Row) => h(Text, { key: it.id }, it.text);
const view = (items: Row[], epoch = 0) =>
  // biome-ignore lint/correctness/noChildrenProp: Static's child is a render function, which createElement can't type
  h(Static<Row>, { key: transcriptKey(epoch, items), items, children: row });

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('transcript reset', () => {
  it('prints the banner again after the transcript is replaced (/clear)', async () => {
    const stdout = new FakeStdout();
    const app = render(view([{ id: 1, text: 'BANNER-1' }]), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      patchConsole: false,
    });
    app.rerender(
      view([
        { id: 1, text: 'BANNER-1' },
        { id: 2, text: 'hello' },
      ]),
    );
    await settle();
    stdout.out = '';
    app.rerender(view([{ id: 3, text: 'BANNER-3' }]));
    await settle();
    app.unmount();
    expect(stdout.out).toContain('BANNER-3');
  });
  it('changes when the first item changes or the epoch moves on, and not when items are added', () => {
    expect(transcriptKey(0, [{ id: 1 }])).not.toBe(transcriptKey(0, [{ id: 3 }]));
    expect(transcriptKey(0, [{ id: 1 }])).not.toBe(transcriptKey(1, [{ id: 1 }]));
    expect(transcriptKey(0, [{ id: 1 }])).toBe(transcriptKey(0, [{ id: 1 }, { id: 2 }]));
    expect(transcriptKey(0, [])).toBe(transcriptKey(0, []));
  });
});
