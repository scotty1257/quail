import { describe, expect, it } from 'vitest';
import { MAX_PNG_BASE64, pngBase64, SMALLER_SCALE, snapshotAnswer } from '../web/src/viewer/snapshot';

const capture = (png: string, visible = [{ name: 'f1', share: 0.4 }]) => ({ png, visible, hiddenFlags: [] });

describe('the snapshot answer', () => {
  it('sends the first capture when it fits', () => {
    const scales: number[] = [];
    const answer = snapshotAnswer('s', (scale) => {
      scales.push(scale);
      return capture('AAAA');
    });
    expect(scales).toEqual([1]);
    expect(answer).toEqual({ snapshotId: 's', png: 'AAAA', visible: [{ name: 'f1', share: 0.4 }], hiddenFlags: [] });
  });

  it('retries once at a smaller scale, then answers too large', () => {
    const big = 'A'.repeat(MAX_PNG_BASE64 + 4);
    const scales: number[] = [];
    const answer = snapshotAnswer('s', (scale) => {
      scales.push(scale);
      return capture(big);
    });
    expect(scales).toEqual([1, SMALLER_SCALE]);
    expect(answer).toEqual({ snapshotId: 's', visible: [], hiddenFlags: [], error: 'too large' });
  });

  it('takes the smaller capture when that one fits', () => {
    const answer = snapshotAnswer('s', (scale) => capture(scale === 1 ? 'A'.repeat(MAX_PNG_BASE64 + 4) : 'BBBB'));
    expect(answer.png).toBe('BBBB');
  });

  it('keeps at most 400 visible pieces, the largest', () => {
    const visible = Array.from({ length: 450 }, (_, i) => ({ name: `f${i + 1}`, share: 1 / (i + 2) }));
    const answer = snapshotAnswer('s', () => capture('AAAA', visible));
    expect(answer.visible).toHaveLength(400);
    expect(answer.visible[0].name).toBe('f1');
  });

  it('answers a drawing failure as an error of at most 300 characters', () => {
    const answer = snapshotAnswer('s', () => {
      throw new Error('x'.repeat(500));
    });
    expect(answer.error?.length).toBeLessThanOrEqual(300);
    expect(answer.png).toBeUndefined();
    expect(answer.visible).toEqual([]);
  });

  it('pngBase64 strips the data URL prefix and refuses anything but a PNG', () => {
    expect(pngBase64('data:image/png;base64,iVBORw0KGgo=')).toBe('iVBORw0KGgo=');
    expect(() => pngBase64('data:,')).toThrow();
  });
});
