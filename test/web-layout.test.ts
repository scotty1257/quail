import { describe, expect, it } from 'vitest';
import { inView } from './page-view';

/* What the page's rules do once they are laid out. */

describe.runIf(process.platform === 'darwin')('the image viewer', { timeout: 60_000 }, () => {
  const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  /** Whether Done shows inside the dialog once a wheel or a finger has scrolled whatever scrolls there. */
  const doneInReach = (size: { width: number; height: number }) =>
    inView(
      `
      const image = { name: 'shot.png', mime: 'image/png', data: '${PIXEL}' };
      T.draw('ImageViewer', { image, onClose: () => {}, onSave: () => {} });
      // The image is decoded, then drawn, and the dialog slides in: measured before that, everything is still moving.
      while (document.querySelector('.viewer-canvas').hidden) await wait();
      await settled();
      const dialog = document.querySelector('dialog');
      // Only a box the owner can scroll counts: a script can move a clipped one as well.
      const scrolls = [dialog, ...dialog.querySelectorAll('*')].filter((e) => getComputedStyle(e).overflowY === 'auto');
      for (const box of scrolls) box.scrollTop = box.scrollHeight;
      const done = button('Done').getBoundingClientRect();
      const frame = dialog.getBoundingClientRect();
      return done.height > 0 && done.bottom <= Math.min(frame.bottom, innerHeight) && done.top >= frame.top;`,
      size,
    );

  it('has Done in reach on a phone on its side, and in a window too short for its rows', async () => {
    expect(await doneInReach({ width: 667, height: 375 })).toBe(true);
    expect(await doneInReach({ width: 667, height: 230 })).toBe(true);
  });
});
