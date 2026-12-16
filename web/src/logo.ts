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
 * The rest of the name, "uail", beside the logo, so the logo's Q is the name's first letter. The owner set it in
 * Affinity in Literata Regular at 600 units (the letter is at 833); like the letter it is the glyphs' outlines, in the
 * logo's frame, so it needs no font. Its baseline is 777.4, about 26 units above the letter's, as drawn. The heading
 * draws it wherever it shows the name (views/Logo.tsx); the favicon and the Mac app's icon are the logo alone.
 */
export const LOGO_WORD =
  'M946.8 785.8Q899.4 785.8 875.1 759.7Q850.8 733.6 850.8 683.2L850.8 545.2Q850.8 523.6 847.2 517Q843.6 510.4 830.4 508L804 503.8L808.8 475.6L899.4 469L906.6 473.2L906.6 666.4Q906.6 695.2 912 712Q917.4 728.8 930 736Q942.6 743.2 964.2 743.2Q989.4 743.2 1007.4 733Q1025.4 722.8 1035.3 703.9Q1045.2 685 1045.2 659.8L1045.2 545.2Q1045.2 524.2 1041.9 517.3Q1038.6 510.4 1024.8 508L997.8 503.8L1002.6 475.6L1093.8 469L1101 473.2L1101 717.4Q1101 731.8 1104.9 736.9Q1108.8 742 1120.2 744.4L1150.2 749.8L1150.2 777.4L1056.6 781L1048.2 732.4L1047 732.4Q1031.4 751 1015.8 762.7Q1000.2 774.4 983.4 780.1Q966.6 785.8 946.8 785.8ZM1283.4 785.8Q1245.6 785.8 1222.5 763.6Q1199.4 741.4 1199.4 704.8Q1199.4 671.8 1215.9 651.4Q1232.4 631 1270.2 620.5Q1308 610 1371.6 607L1371.6 565.6Q1371.6 541 1364.7 525.4Q1357.8 509.8 1343.7 502.3Q1329.6 494.8 1306.8 494.8Q1290.6 494.8 1274.7 499.9Q1258.8 505 1251 512.8Q1257 521.8 1260.6 528.4Q1264.2 535 1265.7 539.5Q1267.2 544 1267.2 547Q1267.2 558.4 1257.9 566.2Q1248.6 574 1234.8 574Q1218.6 574 1209.6 565.9Q1200.6 557.8 1200.6 542.8Q1200.6 521.8 1216.5 504.1Q1232.4 486.4 1258.5 475.6Q1284.6 464.8 1315.2 464.8Q1353 464.8 1377.9 476.5Q1402.8 488.2 1415.1 512.2Q1427.4 536.2 1427.4 572.8L1427.4 718Q1427.4 731.2 1434.3 737.8Q1441.2 744.4 1454.4 744.4Q1461 744.4 1467.6 743.2Q1474.2 742 1482.6 739.6L1488.6 761.8Q1477.8 772 1462.2 778.9Q1446.6 785.8 1433.4 785.8Q1407.6 785.8 1393.5 772.3Q1379.4 758.8 1376.4 732.4Q1365 750.4 1351.2 762.1Q1337.4 773.8 1320.6 779.8Q1303.8 785.8 1283.4 785.8ZM1306.2 745Q1324.8 745 1339.5 736.6Q1354.2 728.2 1362.9 713.8Q1371.6 699.4 1371.6 681.4L1371.6 637.6Q1333.2 637.6 1307.7 644.2Q1282.2 650.8 1269.9 664.3Q1257.6 677.8 1257.6 698.2Q1257.6 719.8 1270.8 732.4Q1284 745 1306.2 745ZM1515.6 777.4L1515.6 748.6L1549.8 743.2Q1561.8 741.4 1565.1 735.4Q1568.4 729.4 1568.4 712.6L1568.4 547.6Q1568.4 526 1564.5 518.8Q1560.6 511.6 1546.8 509.8L1518 505.6L1522.2 476.2L1617 471.4L1624.2 474.4L1624.2 715Q1624.2 726.4 1627.2 733.6Q1630.2 740.8 1643.4 743.2L1677 749.2L1677 777.4ZM1587.6 405.4Q1570.2 405.4 1558.8 394.3Q1547.4 383.2 1547.4 365.8Q1547.4 348.4 1558.8 337Q1570.2 325.6 1587.6 325.6Q1605.6 325.6 1617 336.7Q1628.4 347.8 1628.4 365.2Q1628.4 382.6 1617 394Q1605.6 405.4 1587.6 405.4ZM1716.6 777.4L1716.6 748.6L1750.8 743.2Q1762.8 741.4 1766.1 735.4Q1769.4 729.4 1769.4 712.6L1769.4 391Q1769.4 370 1764.9 363.7Q1760.4 357.4 1743.6 355L1717.2 350.8L1720.8 320.8L1818.6 317.8L1825.2 324.4L1825.2 715Q1825.2 726.4 1828.2 733.6Q1831.2 740.8 1844.4 743.2L1877.4 749.2L1877.4 777.4Z';

/** The width of the logo with the word beside it: the frame runs on to the word's last letter, at the same height. */
export const WORDMARK_WIDTH = 1878;

/**
 * How much the Q shrinks in the word form, so it stands a little above "uail" and not twice its height. It is scaled
 * about its left edge on its baseline (the baseline of "uail" does not move), and "uail" moves left by what the Q gave
 * up. The letter alone (favicon, rail, Mac icon) is drawn at full size.
 */
export const WORDMARK_Q_SCALE = 0.85;

/** The word form's frame width: WORDMARK_WIDTH less what the smaller Q gave up. */
export const wordmarkWidth = (): number =>
  Math.round((WORDMARK_WIDTH - LOGO_WIDTH * (1 - WORDMARK_Q_SCALE)) * 1000) / 1000;

/**
 * The letter's baseline, from the top of the frame: the tail hangs below it. At 32px tall (the collapsed rail and the
 * phone bar) the baseline is 26.7px down, and the rail's margins stand it on the title line. The wide sidebar's 26px
 * logo stands 18px under the window's top in a 64px header, so its baseline is about 40px down.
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
