import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayWidth } from '../src/ui/graphemes';
import { type Queued, QueuedRows } from '../src/ui/queuedrows';

afterEach(() => vi.unstubAllEnvs());

/** The rows over the prompt box, in a box of `width` columns with room for `shown` messages. */
const rows = (queued: Queued, width = 100, shown = queued.labels.length) =>
  renderToString(createElement(QueuedRows, { ...queued, shown, width }), { columns: width })
    .split('\n')
    .map((l) => l.trimEnd());

describe('the rows of what waits while a turn runs', () => {
  it('say how to send the oldest into the turn, and then that it goes in', () => {
    const labels = ['use tabs, not spaces', 'and run the tests'];
    expect(rows({ labels })).toEqual(['⧗ queued: use tabs, not spaces', '⧗ queued: and run the tests · ↑ to edit']);
    expect(rows({ labels, goesIn: 'can' })).toEqual([
      '⧗ queued: use tabs, not spaces · enter to send it now',
      '⧗ queued: and run the tests · ↑ to edit',
    ]);
    expect(rows({ labels, goesIn: 'asked' })).toEqual([
      '⧗ goes in after this step: use tabs, not spaces',
      '⧗ queued: and run the tests · ↑ to edit',
    ]);
  });

  it('have both keys for one that waits alone, and still say how to take it back once it goes in', () => {
    const labels = ['use tabs, not spaces'];
    expect(rows({ labels, goesIn: 'can' })).toEqual([
      '⧗ queued: use tabs, not spaces · enter to send it now · ↑ to edit',
    ]);
    expect(rows({ labels, goesIn: 'asked' })).toEqual(['⧗ goes in after this step: use tabs, not spaces · ↑ to edit']);
  });

  it('say it shorter in a narrow window, before they leave too little of the message', () => {
    const labels = ['use tabs, not spaces, in every file'];
    expect(rows({ labels, goesIn: 'can' }, 52)).toEqual(['⧗ queued: use tabs, not… · enter to send · ↑ to edit']);
    expect(rows({ labels, goesIn: 'can' }, 40)).toEqual(['⧗ queued: use tabs, not spa… · ↑ to edit']);
    expect(rows({ labels, goesIn: 'asked' }, 40)).toEqual(['⧗ goes in next: use tabs, n… · ↑ to edit']);
    for (const goesIn of ['can', 'asked'] as const)
      for (let width = 30; width <= 100; width++) {
        const [row, ...more] = rows({ labels, goesIn }, width);
        expect(more, `${goesIn} at ${width}`).toEqual([]);
        expect(displayWidth(row), `${goesIn} at ${width}`).toBeLessThanOrEqual(width);
        if (goesIn === 'asked') expect(row, `at ${width}`).toContain('goes in');
      }
  });

  it('say to pause first where quail can’t tell a second press from a held key', () => {
    const labels = ['use tabs, not spaces'];
    const can = { labels, goesIn: 'can', pause: true } as const;
    expect(rows(can)).toEqual(['⧗ queued: use tabs, not spaces · pause, then enter to send it now · ↑ to edit']);
    expect(rows(can, 60)).toEqual(['⧗ queued: use tabs, not spa… · pause, then enter · ↑ to edit']);
    expect(rows({ ...can, labels: ['one', 'two'] }, 100, 1)[0]).toBe(
      '⧗ 2 queued · pause, then enter to send the first now',
    );
    expect(rows({ ...can, goesIn: 'asked' })).toEqual(rows({ labels, goesIn: 'asked' }));
  });

  it('say it in the line that counts them when the oldest is not on screen', () => {
    const labels = ['one', 'two', 'three'];
    expect(rows({ labels, goesIn: 'can' }, 100, 1)[0]).toBe('⧗ 3 queued · enter to send the first now');
    expect(rows({ labels, goesIn: 'asked' }, 100, 1)[0]).toBe('⧗ 3 queued · the first goes in after this step');
    expect(rows({ labels }, 100, 1)[0]).toBe('⧗ 3 queued');
  });

  it('say the same to a screen reader', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    expect(rows({ labels: ['use tabs'], goesIn: 'can' })[0]).toContain('enter to send it now');
    expect(rows({ labels: ['use tabs'], goesIn: 'asked' })[0]).toContain('goes in after this step');
  });
});
