/**
 * Quail's logo: the letter Q drawn as a quail, with a curled topknot on its crown, an eye in its bowl and a wing at
 * its side. The owner drew it in Affinity on Literata's Q, the face quail sets its name in; the letter is the glyph's
 * outline, so the logo draws the same where the font is missing (the favicon, the Mac app's icon). Every part is in one
 * frame, LOGO_WIDTH by LOGO_HEIGHT units, y downwards.
 *
 * The sidebar draws it with views/Logo.tsx, web/icon.svg is logoIconSvg's text, and scripts/mac-app-icon.swift reads
 * the paths back out of web/icon.svg for the Mac app's icon, so the three never drift apart.
 */
export const LOGO = {
  /** The topknot, curling forward from the crown. Its own path, so a working conversation can make it nod. */
  plume:
    'M386 237.3C375.2 247 366.2 269 366.2 269C366.2 269 235.6 43.4 41.9 179.7C28.4 157.2 12.7 143.1 0.4 111.3C24.8 34 64 -16.8 126.7 6.4C311.6 74.8 386 237.3 386 237.3',
  /** The letter, with its tail. */
  letter:
    'M702.2 962.2Q666.4 962.2 636 946.4Q605.6 930.5 577.2 895.5Q548.9 860.5 519.7 804.7Q501.4 809.7 482.2 812.2Q463.1 814.7 443.1 814.7Q361.4 814.7 299.7 778Q238.1 741.4 203.9 675.9Q169.7 610.5 169.7 523Q169.7 425.5 204.3 355.1Q238.9 284.7 301.8 245.9Q364.7 207.2 450.6 207.2Q531.4 207.2 591.8 243Q652.2 278.9 686 343.9Q719.7 408.9 719.7 496.4Q719.7 589.7 686.4 661.4Q653.1 733 591.4 773Q618.9 812.2 641.4 835.9Q663.9 859.7 684.3 870.5Q704.7 881.4 725.6 881.4Q757.2 881.4 784.3 871.8Q811.4 862.2 842.2 840.5L858.9 864.7Q831.4 899.7 806.4 921.4Q781.4 943 756.4 952.6Q731.4 962.2 702.2 962.2ZM453.1 759.7Q468.1 759.7 478.5 758.9Q488.9 758 494.7 756.4Q478.9 725.5 463.9 703Q448.9 680.5 434.7 666.4Q420.6 652.2 406 645.5Q391.4 638.9 375.6 638.9Q352.2 638.9 334.7 648.9Q317.2 658.9 300.6 678.9Q317.2 704.7 339.7 722.6Q362.2 740.5 391 750.1Q419.7 759.7 453.1 759.7ZM558.9 725.5Q593.1 696.4 611 641.8Q628.9 587.2 628.9 512.2Q628.9 452.2 616 405.5Q603.1 358.9 578.9 326.4Q554.7 293.9 519.7 276.8Q484.7 259.7 439.7 259.7Q396.4 259.7 362.7 275.9Q328.9 292.2 305.6 323.4Q282.2 354.7 270.2 400.5Q258.1 446.4 258.1 504.7Q258.1 544.7 263.9 579.7Q269.7 614.7 282.2 643.9Q307.2 617.2 330.6 604.7Q353.9 592.2 386.4 592.2Q413.9 592.2 441 605.9Q468.1 619.7 496.8 649.3Q525.6 678.9 558.9 725.5Z',
  /** The wing, two overlapping strokes against the letter's left side. */
  wing: [
    'M147 747C147 747 201.8 694.4 247 705C309.9 719.8 213 650 213 650C213 650 147.5 658 147 747',
    'M152.2 738.1C191.9 742.4 246.6 724.9 258.4 720.9C260.1 720.3 247 705 247 705C247 705 187 672.4 152.2 738.1Z',
  ],
  /** The eye, in the bowl. */
  eye: 'M522.1 410.9C509.8 463 488.5 479 461.4 492.1C433.7 505.5 407.5 495.5 376.6 489.2L376.6 489.2C385.9 454.7 373.9 450.4 393.9 425.6C396.8 422 413 401.9 446.1 397.9C476.2 394.2 516.3 408.8 522.1 410.9Z',
};

/** The logo's frame, in its own units. */
export const LOGO_WIDTH = 859;
export const LOGO_HEIGHT = 963;

/**
 * The letter's baseline, from the top of the frame: the tail hangs below it. At 48px tall the logo's baseline is
 * 40px down, so in the sidebar heading (8px under the window's top) the letter stands on the title line, beside the
 * name.
 */
export const LOGO_BASELINE = 803;

/** The path data of the logo's parts, in drawing order. */
export function logoPaths(): string[] {
  return [LOGO.plume, LOGO.letter, ...LOGO.wing, LOGO.eye];
}

/** The favicon's square, in its own units, and the corner radius of the tile it draws on. */
const ICON_SIZE = 1000;
const ICON_RADIUS = 220;

/** The logo's height on the favicon's tile, as a share of the tile: large enough to read at 16px in a tab. */
const ICON_LOGO_SHARE = 0.8;

/**
 * The favicon and the web app's icon as SVG text: the logo in `ink`, centred on a rounded `tile`. A tile, not the bare
 * logo, so it reads on a light or a dark tab strip alike. Pure, so the committed web/icon.svg can be checked against
 * it (`npm run icon` rewrites it).
 */
export function logoIconSvg(ink: string, tile: string): string {
  const scale = (ICON_SIZE * ICON_LOGO_SHARE) / LOGO_HEIGHT;
  const x = (ICON_SIZE - LOGO_WIDTH * scale) / 2;
  const y = (ICON_SIZE - LOGO_HEIGHT * scale) / 2;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const paths = logoPaths()
    .map((d) => `<path d="${d}"/>`)
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}"><title>quail</title>` +
    `<rect width="${ICON_SIZE}" height="${ICON_SIZE}" rx="${ICON_RADIUS}" fill="${tile}"/>` +
    `<g fill="${ink}" transform="translate(${round(x)} ${round(y)}) scale(${round(scale)})">${paths}</g></svg>\n`
  );
}
