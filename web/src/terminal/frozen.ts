/**
 * What a terminal shows once the library has failed: its last picture, on a canvas that keeps its size while the notice
 * above it takes some of the pane. So the box is scrolled until the newest rows are in view, and the picture itself has
 * to say where they end, since the library can't be asked any more.
 */

/** How many rows of a picture there are down to the last that isn't all of one colour, the one in its last corner. */
export function drawnRows(pixels: Uint32Array, width: number): number {
  const blank = pixels.at(-1);
  const last = pixels.findLastIndex((pixel) => pixel !== blank);
  return last < 0 ? 0 : Math.floor(last / width) + 1;
}

/** Reads the picture in `box`, and returns the function that brings its end into view, for each new size of the box. */
export function frozenPicture(box: HTMLElement): () => void {
  const canvas = box.querySelector('canvas');
  const picture = canvas?.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
  if (!canvas || !picture) return () => {};
  const share = drawnRows(new Uint32Array(picture.data.buffer), picture.width) / picture.height;
  return () => {
    const end = canvas.offsetTop + canvas.offsetHeight * share;
    const padding = Number.parseFloat(getComputedStyle(box).paddingBottom) || 0;
    box.scrollTop = Math.max(0, end + padding - box.clientHeight);
  };
}
