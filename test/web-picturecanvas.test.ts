import { afterEach, expect, it, vi } from 'vitest';
import { VECTOR_MIME } from '../web/src/attachment';
import { decodePicture } from '../web/src/picturecanvas';

afterEach(() => vi.unstubAllGlobals());

/** The addresses an <img> is given to decode what createImageBitmap won't. */
function images() {
  const shown: string[] = [];
  vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('The source image could not be decoded.')));
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 640;
      naturalHeight = 480;
      set src(address: string) {
        shown.push(address);
      }
      async decode() {}
    },
  );
  return shown;
}

it('an SVG is decoded from its own text, since a canvas drawn from a blob: address can’t be read when it holds HTML', async () => {
  const shown = images();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>';
  await decodePicture(new Blob([svg], { type: VECTOR_MIME }));
  expect(shown).toEqual([`data:${VECTOR_MIME};base64,${btoa(svg)}`]);
});

it('any other picture is decoded from a blob: address, which is let go', async () => {
  const shown = images();
  const revoked = vi.spyOn(URL, 'revokeObjectURL');
  await decodePicture(new Blob(['x'], { type: 'image/heic' }));
  expect(shown).toEqual([expect.stringMatching(/^blob:/)]);
  expect(revoked).toHaveBeenCalledWith(shown[0]);
});
