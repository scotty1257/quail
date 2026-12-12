import { pixelRuns, SPRITE } from '../../../src/art/sprite';

/**
 * The app icon as SVG text: the quail centred on a 32 by 32 square, inside a maskable icon's safe zone. Pure, so the
 * committed web/icon.svg can be checked against the art module (`npm run icon` rewrites it).
 */
export function iconSvg(feathers: Record<string, string>, background: string): string {
  const bird = pixelRuns(SPRITE)
    .map((r) => `<rect x="${r.x + 6}" y="${r.y + 8}" width="${r.w}" height="1" fill="${feathers[r.ch]}"/>`)
    .join('');
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges"><title>quail</title>' +
    `<rect width="32" height="32" fill="${background}"/>${bird}</svg>\n`
  );
}
