import { describe, expect, it, vi } from 'vitest';
import { ImageNotFound, readToolImage } from '../web/src/toolimages';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('reading a tool image from the engine', () => {
  it('asks image.read for the session and path, and returns the bytes with their type', async () => {
    const requestBinary = vi.fn().mockResolvedValue({ result: { mime: 'image/png' }, bytes: PNG.buffer });
    const got = await readToolImage({ requestBinary }, 's1', '/work/.quail/images/a.png');
    expect(requestBinary).toHaveBeenCalledWith('image.read', { sessionId: 's1', path: '/work/.quail/images/a.png' });
    expect(got.mime).toBe('image/png');
    expect([...new Uint8Array(got.bytes)]).toEqual([...PNG]);
  });

  it('turns any refusal into one ImageNotFound, so the tile reads the same for a missing file', async () => {
    const requestBinary = vi.fn().mockRejectedValue(new Error('Image not found'));
    await expect(readToolImage({ requestBinary }, 's1', '/x')).rejects.toBeInstanceOf(ImageNotFound);
  });
});
