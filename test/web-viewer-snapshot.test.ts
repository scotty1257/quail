import { describe, expect, it } from 'vitest';
import {
  canDraw,
  MAX_PNG_BASE64,
  NOT_DRAWN,
  pngBase64,
  SMALLER_SCALE,
  snapshotAnswer,
  snapshotError,
} from '../web/src/viewer/snapshot';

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
    expect(answer?.png).toBe('BBBB');
  });

  it('keeps at most 400 visible pieces, the largest', () => {
    const visible = Array.from({ length: 450 }, (_, i) => ({ name: `f${i + 1}`, share: 1 / (i + 2) }));
    const answer = snapshotAnswer('s', () => capture('AAAA', visible));
    expect(answer?.visible).toHaveLength(400);
    expect(answer?.visible[0].name).toBe('f1');
  });

  it('passes the hidden flags on, at most the 200 the engine takes', () => {
    const answer = snapshotAnswer('s', () => ({ ...capture('AAAA'), hiddenFlags: [2, 5] }));
    expect(answer?.hiddenFlags).toEqual([2, 5]);
    const many = Array.from({ length: 250 }, (_, i) => i + 1);
    expect(snapshotAnswer('s', () => ({ ...capture('AAAA'), hiddenFlags: many }))?.hiddenFlags).toHaveLength(200);
  });

  it('says so when drawing fails: the engine waits for the other viewers before it gives up', () => {
    const answer = snapshotAnswer('s', () => {
      throw new Error('the GPU went away');
    });
    expect(answer).toEqual({ snapshotId: 's', visible: [], hiddenFlags: [], error: NOT_DRAWN });
  });

  it('cuts a long reason to the 300 characters the engine takes', () => {
    expect(snapshotError('s', 'x'.repeat(400)).error).toHaveLength(300);
  });

  it('pngBase64 strips the data URL prefix and refuses anything but a PNG', () => {
    expect(pngBase64('data:image/png;base64,iVBORw0KGgo=')).toBe('iVBORw0KGgo=');
    expect(() => pngBase64('data:,')).toThrow();
  });
});

describe('whether the pane can draw a snapshot', () => {
  const ready = { sceneMeshId: 'm1', partMeshId: 'm1', contextLost: false };

  it('can when the drawn part is the scene’s and the context is live', () => {
    expect(canDraw(ready)).toBe(true);
  });

  it('cannot while the part on the GPU is an older mesh than the scene’s', () => {
    expect(canDraw({ ...ready, partMeshId: 'm0' })).toBe(false);
  });

  it('cannot with no part, no scene, or a lost WebGL context', () => {
    expect(canDraw({ ...ready, partMeshId: undefined })).toBe(false);
    expect(canDraw({ ...ready, sceneMeshId: undefined })).toBe(false);
    expect(canDraw({ ...ready, contextLost: true })).toBe(false);
  });
});
