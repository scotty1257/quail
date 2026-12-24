import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type MapDisplay, placeLink } from '../src/interaction/map';
import { type Step, turnMap } from '../web/src/activity';
import { estimateWidth, fittedView, furniture, mapTitle, tilesFor } from '../web/src/map';
import {
  LEGEND_FIRST,
  MAP_KEYS,
  MapView,
  OSM_COPYRIGHT,
  OSM_CREDIT,
  STREET_MAP_FAILED,
} from '../web/src/views/MapView';
import { Transcript } from '../web/src/views/Transcript';

const YOU = { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon', you: true };
const CAFES: MapDisplay = {
  kind: 'map',
  origin: YOU,
  points: [
    { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee' },
    { lat: 45.5194, lon: -122.6815, label: 'Case Study Coffee' },
    { lat: 45.5221, lon: -122.6822, label: 'Courier Coffee' },
    { lat: 45.5229, lon: -122.6836, label: 'Heart Coffee' },
    { lat: 45.5262, lon: -122.6843, label: 'Barista <b>& Sons</b>' },
  ],
};
const ROUTE: MapDisplay = {
  kind: 'map',
  points: [
    { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon' },
    { lat: 45.523062, lon: -122.681329, label: "Powell's City of Books, 1005, West Burnside Street" },
  ],
  route: [
    [45.520247, -122.674194],
    [45.5231, -122.6742],
    [45.5231, -122.6779],
    [45.523062, -122.681329],
  ],
  travel: 'car',
};
const PLACE: MapDisplay = { kind: 'map', points: [ROUTE.points[1]] };

const draw = (map: MapDisplay, props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(MapView, { map, locale: 'en-GB', ...props }));
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const order = (out: string, names: string[]) => names.map((name) => out.indexOf(`class="${name}"`));

/** Every name written on the drawing, with the box the estimate gives it (the page measures; a test cannot). */
const labelsOf = (out: string) =>
  [
    ...out.matchAll(/<text class="map-label" x="([\d.-]+)" y="([\d.-]+)" text-anchor="(start|end|middle)">([^<]*)</g),
  ].map(([, x, y, anchor, markup]) => {
    const text = markup
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&#x27;', "'")
      .replaceAll('&amp;', '&');
    const width = estimateWidth(text) + 2;
    const left = anchor === 'start' ? Number(x) : anchor === 'end' ? Number(x) - width : Number(x) - width / 2;
    return { text, left, right: left + width, top: Number(y) - 10.5, bottom: Number(y) + 3.5 };
  });

describe('the map of five cafés near the owner', () => {
  const out = draw(CAFES);

  it('draws a numbered marker for each place and a dot for the owner, none of them a tab stop', () => {
    expect(count(out, 'class="map-marker"')).toBe(5);
    for (const i of [0, 1, 2, 3, 4]) expect(out).toContain(`class="map-marker" data-key="p${i}"`);
    // The drawing is the one tab stop: the legend's links name and open the same places.
    expect(count(out, 'tabindex="0"')).toBe(1);
    // Its Escape hands the keyboard back, so a waiting approval leaves that Escape alone.
    expect(out).toMatch(/<svg class="map-view"[^>]*data-keeps-escape=""/);
    expect(out).not.toContain('role="button"');
    expect(out).not.toContain('aria-pressed');
    expect(count(out, 'class="map-origin"')).toBe(1);
    expect(out).toContain('>You</text>');
  });

  it('lists every place in a real list, with its number, distance and direction from the owner', () => {
    const list = out.slice(out.indexOf('<ul class="map-legend"'), out.indexOf('</ul>'));
    expect(count(list, '<li')).toBe(6);
    expect(list).toContain('You: Portland, Oregon');
    expect(list).toMatch(/Stumptown Coffee<\/a><span class="map-legend-detail">237 m N<\/span>/);
    expect(list).toMatch(/Case Study Coffee<\/a><span class="map-legend-detail">577 m W<\/span>/);
    // The numbers are read out; the dot that stands for the owner is decoration beside "You".
    expect(count(list, 'aria-hidden="true"')).toBe(1);
    expect(list).not.toContain('aria-hidden="false"');
    expect(out).toContain('Distances are straight lines from you.');
    // Six rows is short enough to show whole.
    expect(out).not.toContain('Show all');
  });

  it('opens each place in Maps from its name, with no second link for the first of them', () => {
    for (const point of CAFES.points) expect(out).toContain(`href="${placeLink(point).replaceAll('&', '&amp;')}"`);
    expect(out).toMatch(/aria-label="Open Stumptown Coffee in Maps"[^>]*>Stumptown Coffee<\/a>/);
    expect(out).not.toContain('>Open in Maps<');
    // Six places, and the street map's credit.
    expect(count(out, 'target="_blank" rel="noreferrer noopener"')).toBe(7);
  });

  it("draws the street map's tiles from the engine, under everything else and hidden from a screen reader", () => {
    const tiles = tilesFor(fittedView(CAFES, { width: 640, height: 360 }), { width: 640, height: 360 });
    expect(tiles.length).toBeGreaterThan(0);
    expect(count(out, '<image ')).toBe(tiles.length);
    for (const tile of tiles) expect(out).toContain(`href="${tile.href}"`);
    // Every tile is asked of the engine by a relative path: no tile server is named in the page.
    expect(out).not.toMatch(/href="https?:\/\/[^"]*tile/);
    expect(out).toMatch(/<g class="map-tiles" aria-hidden="true"><image /);
    expect(out).not.toContain(STREET_MAP_FAILED);
  });

  it("credits OpenStreetMap's contributors with a link to their copyright page", () => {
    expect(OSM_CREDIT).toBe('© OpenStreetMap contributors');
    expect(OSM_COPYRIGHT).toBe('https://www.openstreetmap.org/copyright');
    expect(out).toContain(
      `<a class="page-link" href="${OSM_COPYRIGHT}" target="_blank" rel="noreferrer noopener">${OSM_CREDIT}</a>`,
    );
    expect(out).not.toContain('No street map yet');
  });

  it('says in one line when the street map could not load, and still draws every place on the grid', () => {
    const failed = draw(CAFES, { tilesFailed: true });
    expect(STREET_MAP_FAILED).toBe('The street map could not load, so the places are shown on a grid.');
    expect(count(failed, STREET_MAP_FAILED)).toBe(1);
    expect(failed).toContain(`<span class="map-note">${STREET_MAP_FAILED}</span>`);
    expect(count(failed, 'class="map-marker"')).toBe(5);
    expect(count(failed, 'class="map-grid-line"')).toBeGreaterThanOrEqual(4);
    expect(failed).toMatch(/<svg class="map-view"[^>]*data-street-map="failed"/);
    expect(failed).toContain(OSM_CREDIT);
  });

  it('layers the drawing: ground, tiles, grid, route, markers, labels, then the scale bar and north mark', () => {
    const at = order(out, [
      'map-ground',
      'map-tiles',
      'map-grid',
      'map-route-layer',
      'map-markers',
      'map-labels',
      'map-furniture',
    ]);
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('rules a faint grid with no coordinates, a scale bar and a north mark, all hidden from a screen reader', () => {
    expect(count(out, 'class="map-grid-line"')).toBeGreaterThanOrEqual(4);
    expect(out).not.toContain('map-grid-label');
    expect(out).not.toMatch(/°[NSEW]?</);
    expect(out).toMatch(/class="map-scale-label"[^>]*>\d+ m</);
    expect(out).toMatch(/class="map-north-label"[^>]*>N</);
    for (const layer of ['map-tiles', 'map-grid', 'map-route-layer', 'map-markers', 'map-labels', 'map-furniture']) {
      expect(out).toMatch(new RegExp(`<g class="${layer}" aria-hidden="true"`));
    }
  });

  it('names the drawing as a group the keys move, describes the keys, and gives it buttons to zoom and reset', () => {
    expect(out).toMatch(/<figure class="map" aria-label="Map: 5 places near you"/);
    const described = out.match(
      /<svg class="map-view" role="group" aria-label="Map drawing" aria-describedby="([^"]+)"/,
    );
    expect(described).not.toBeNull();
    expect(out).toContain(`<span id="${described?.[1]}" hidden="">${MAP_KEYS}</span>`);
    expect(MAP_KEYS).toContain('Escape');
    expect(out).toMatch(/<svg[^>]*tabindex="0"/);
    for (const name of ['Zoom in', 'Zoom out', 'Reset view']) expect(out).toContain(`aria-label="${name}"`);
  });

  it('writes a name as text, never as markup, and loads nothing but its own tiles from the engine', () => {
    expect(out).toContain('Barista &lt;b&gt;&amp; Sons&lt;/b&gt;');
    expect(out).not.toContain('<b>');
    // An icon's xmlns is a name, not an address anything is loaded from; the others are links a click opens.
    const addresses = (out.match(/https?:\/\/[^"\s<]+/g) ?? []).filter((a) => a !== 'http://www.w3.org/2000/svg');
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) {
      expect(address.startsWith('https://maps.apple.com/?') || address === OSM_COPYRIGHT, address).toBe(true);
    }
    // The only thing loaded is a tile, from the engine's own /tiles/.
    for (const [, href] of out.matchAll(/<image [^>]*href="([^"]*)"/g))
      expect(href).toMatch(/^\/tiles\/\d+\/\d+\/\d+\.png$/);
    expect(out).not.toMatch(/<img|<use|<foreignObject|xlink:href|\ssrc=/);
    // The page's style-src 'self' refuses a style attribute, so the drawing is placed with SVG attributes.
    expect(out).not.toMatch(/\sstyle="/);
  });

  it('lights a picked marker with its legend row, and draws it over its neighbours with its name on a plate', () => {
    expect(out).not.toContain('data-active');
    expect(out).not.toContain('class="map-marker-lit"');
    const picked = draw(CAFES, { picked: 'p2' });
    expect(picked).toMatch(/class="map-marker" data-key="p2" data-active=""/);
    expect(picked).toMatch(/<li class="map-legend-row" data-active=""[^>]*>.*?Courier Coffee<\/a>/);
    expect(count(picked, 'data-active=""')).toBe(2);
    const lit = picked.slice(picked.indexOf('class="map-marker-lit"'));
    expect(lit).toMatch(/^class="map-marker-lit" transform="translate\([\d. ]+\)">/);
    expect(picked.indexOf('class="map-marker-lit"')).toBeGreaterThan(picked.lastIndexOf('class="map-marker"'));
    expect(picked).toMatch(/<rect class="map-label-back"[^>]*><\/rect><text class="map-label"[^>]*>Courier Coffee</);
    expect(count(picked, '>Courier Coffee</text>')).toBe(1);
  });

  it('writes no name under the zoom buttons, the scale bar or the north mark, nor past the edge, on a phone', () => {
    for (const size of [
      { width: 358, height: 224 },
      { width: 768, height: 384 },
    ]) {
      for (const map of [CAFES, ROUTE, PLACE]) {
        const drawn = draw(map, { size });
        const labels = labelsOf(drawn);
        expect(labels.length).toBeGreaterThan(0);
        for (const label of labels) {
          expect(label.left, label.text).toBeGreaterThanOrEqual(0);
          expect(label.right, label.text).toBeLessThanOrEqual(size.width);
          for (const area of furniture(size)) {
            const crosses =
              label.left < area.right && area.left < label.right && label.top < area.bottom && area.top < label.bottom;
            expect(crosses, `${label.text} at ${size.width}`).toBe(false);
          }
        }
      }
    }
  });

  it('keeps every marker inside a phone-sized drawing', () => {
    const phone = draw(CAFES, { size: { width: 358, height: 220 } });
    expect(phone).toContain('viewBox="0 0 358 220"');
    const markers = [...phone.matchAll(/class="map-marker"[^>]*transform="translate\(([\d.]+) ([\d.]+)\)"/g)];
    expect(markers).toHaveLength(5);
    for (const [, x, y] of markers) {
      expect(Number(x)).toBeGreaterThanOrEqual(12);
      expect(Number(x)).toBeLessThanOrEqual(346);
      expect(Number(y)).toBeGreaterThanOrEqual(12);
      expect(Number(y)).toBeLessThanOrEqual(208);
    }
  });

  it('measures in feet and miles for a reader who uses them', () => {
    const us = draw(CAFES, { locale: 'en-US' });
    expect(us).toMatch(/Stumptown Coffee<\/a><span class="map-legend-detail">0\.1 mi N<\/span>/);
    expect(us).toMatch(/class="map-scale-label"[^>]*>\d+ (ft|mi)</);
  });
});

describe('what a search knows about each place', () => {
  const [first, second, ...rest] = CAFES.points;
  const KNOWN: MapDisplay = {
    ...CAFES,
    points: [
      {
        ...first,
        details: {
          kind: 'cafe',
          address: '128 Southwest 3rd Avenue',
          hours: 'Mo-Fr 07:00-18:00',
          phone: '(503) 555-0142',
          website: 'https://www.stumptown.example/portland',
        },
      },
      { ...second, details: { phone: '+1 503 555 0143 x2', hours: 'by appointment <b>' } },
      ...rest,
    ],
  };
  const now = new Date(2026, 11, 21, 12);
  const out = draw(KNOWN, { now });
  const row = (key: string, from = out) => from.slice(from.indexOf(`data-row="${key}"`)).split('</li>')[0];

  it('says its kind, address and hours, and links its phone and website, in its own row', () => {
    const facts = row('p0');
    expect(facts).toContain('Cafe · 128 Southwest 3rd Avenue');
    expect(facts).toContain('<summary>Today 07:00 – 18:00</summary>');
    expect(facts).toContain('<dt>Sat – Sun</dt><dd>Closed</dd>');
    expect(facts).toContain('href="tel:5035550142" aria-label="Call Stumptown Coffee, (503) 555-0142"');
    expect(facts).toMatch(/href="https:\/\/www.stumptown.example\/portland" target="_blank" rel="noreferrer noopener"/);
    expect(facts).toContain('>stumptown.example</a>');
  });

  it('shows a number it cannot dial and hours it cannot read as text', () => {
    const facts = row('p1');
    expect(facts).toContain('<span>+1 503 555 0143 x2</span>');
    expect(facts).toContain('by appointment &lt;b&gt;');
    expect(facts).not.toContain('tel:');
    expect(facts).not.toContain('<details');
  });

  it('adds nothing to a place it knows nothing about', () => {
    expect(row('p2')).not.toContain('place-facts');
    expect(draw(CAFES)).not.toContain('place-facts');
  });

  it("names the weekday round a named place, whose day may not be the reader's", () => {
    const there = draw({ ...KNOWN, origin: { ...YOU, you: false } }, { now });
    expect(row('p0', there)).toContain('<summary>Mon 07:00 – 18:00</summary>');
  });

  it('is not lost to a later map with the same places and less about them', () => {
    const known = tool('places', { map: KNOWN });
    expect(turnMap([known, tool('location', { map: CAFES })] as Step[])?.id).toBe(known.id);
  });
});

describe('a map of many places', () => {
  const FIFTY: MapDisplay = {
    kind: 'map',
    origin: YOU,
    points: Array.from({ length: 50 }, (_, i) => ({
      lat: 45.5 + (i % 7) * 0.004,
      lon: -122.69 + Math.floor(i / 7) * 0.005,
      label: `Café ${i + 1}`,
    })),
  };

  it('draws every marker, and lists the first rows with a button that shows the rest', () => {
    const out = draw(FIFTY);
    expect(count(out, 'class="map-marker"')).toBe(50);
    const list = out.slice(out.indexOf('<ul class="map-legend"'), out.indexOf('</ul>'));
    expect(count(list, '<li')).toBe(LEGEND_FIRST);
    const id = out.match(/<ul class="map-legend" id="([^"]+)"/)?.[1];
    expect(id).toBeDefined();
    expect(out).toMatch(new RegExp(`aria-expanded="false" aria-controls="${id}"[^>]*>.*?Show all 50 places`));
    // Still one tab stop in the drawing however many places it has.
    expect(count(out, 'tabindex="0"')).toBe(1);
  });

  it('lists every place once the list is open, and the button then shows fewer', () => {
    const out = draw(FIFTY, { open: true });
    const list = out.slice(out.indexOf('<ul class="map-legend"'), out.indexOf('</ul>'));
    expect(count(list, '<li')).toBe(51);
    expect(out).toMatch(/aria-expanded="true"[^>]*>.*?Show fewer places/);
  });

  it('shows a legend one row past the first ones whole, with no button for a single row', () => {
    const seven = draw({ ...FIFTY, points: FIFTY.points.slice(0, LEGEND_FIRST) });
    const list = seven.slice(seven.indexOf('<ul class="map-legend"'), seven.indexOf('</ul>'));
    expect(count(list, '<li')).toBe(LEGEND_FIRST + 1);
    expect(seven).not.toContain('aria-expanded');
  });
});

describe('a map round the world', () => {
  const WORLD: MapDisplay = {
    kind: 'map',
    points: [
      { lat: 45.5152, lon: -122.6784, label: 'Portland' },
      { lat: 35.6762, lon: 139.6503, label: 'Tokyo' },
      { lat: 51.5074, lon: -0.1278, label: 'London' },
      { lat: -33.8688, lon: 151.2093, label: 'Sydney' },
      { lat: -18.1416, lon: 178.4419, label: 'Suva' },
      { lat: -13.8333, lon: -171.7667, label: 'Apia' },
      { lat: 89.9, lon: 0, label: 'North Pole' },
    ],
  };

  it('keeps every marker on a phone and on a laptop, with no grid line drawn twice', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const size of [
        { width: 358, height: 224 },
        { width: 1280, height: 720 },
      ]) {
        const out = draw(WORLD, { size });
        const markers = [...out.matchAll(/class="map-marker"[^>]*transform="translate\((-?[\d.]+) (-?[\d.]+)\)"/g)];
        expect(markers).toHaveLength(7);
        for (const [, x, y] of markers) {
          expect(Number(x)).toBeGreaterThanOrEqual(0);
          expect(Number(x)).toBeLessThanOrEqual(size.width);
          expect(Number(y)).toBeGreaterThanOrEqual(0);
          expect(Number(y)).toBeLessThanOrEqual(size.height);
        }
        expect(out).toMatch(/class="map-scale-label"[^>]*>\d+ k?m</);
        // Zoomed all the way out on a wide drawing, every line still has its own key.
        draw(WORLD, { size: { width: 1280, height: 720 } });
      }
      expect(errors.mock.calls.filter((call) => String(call[0]).includes('same key'))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('the map of a route', () => {
  const out = draw(ROUTE);

  it('draws the route as a line under its two numbered stops', () => {
    expect(out).toMatch(/<path class="map-route" d="M[\d.]+,[\d.]+( L[\d.]+,[\d.]+){3}"/);
    expect(out).toMatch(/<path class="map-route-casing" d="M/);
    expect(count(out, 'class="map-marker"')).toBe(2);
    expect(out.indexOf('class="map-route"')).toBeLessThan(out.indexOf('class="map-marker"'));
  });

  it('opens the directions in Maps, and measures the legend from the first stop', () => {
    expect(out).toContain(
      'href="https://maps.apple.com/?saddr=45.52025,-122.67419&amp;daddr=45.52306,-122.68133&amp;dirflg=d"',
    );
    expect(out).toMatch(/>Open the route to Powell&#x27;s City of Books in Maps<\/a>/);
    expect(out).toContain('Distances are straight lines from Portland.');
    expect(out).toMatch(/<figure class="map" aria-label="Map: route from Portland to Powell&#x27;s City of Books"/);
  });
});

describe('the map of a route with its own length and time', () => {
  const out = draw({ ...ROUTE, distance: 2140, duration: 420 });

  it('says how far and how long by road, and no straight-line distance beside it', () => {
    expect(out).toContain('<p class="map-caption">2.1 km by car, about 7 min</p>');
    expect(out).not.toContain('Distances are straight lines');
    expect(out).not.toContain('map-legend-detail');
  });
});

describe('the steps and climb of a route', () => {
  const ride: MapDisplay = {
    ...ROUTE,
    travel: 'bike',
    distance: 2140,
    steps: [
      { text: 'Head north on Broadway <b>', distance: 300, turn: 'depart' },
      { text: 'Turn left onto Burnside Street', distance: 1840, turn: 'left' },
      { text: 'Arrive', distance: 0, turn: 'arrive' },
    ],
    profile: [10, 20, 40, 60, 50, 45, 40, 35, 32, 31, 30, 30],
    climb: 50,
    descent: 30,
  };
  const out = draw(ride);

  it('puts the climb under the drawing and the steps under the legend, above the links', () => {
    const at = [
      'class="map-frame"',
      'class="route-climb"',
      'class="map-legend"',
      'class="route-steps"',
      'class="map-foot"',
    ];
    const places = at.map((name) => out.indexOf(name));
    expect(places.every((place) => place > 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('draws the climb as a picture whose words a screen reader gets instead', () => {
    const climb = out.slice(out.indexOf('<div class="route-climb"'), out.indexOf('class="map-caption"'));
    expect(climb).toContain('<span aria-hidden="true">↑ 50 m\u2002↓ 30 m</span>');
    expect(climb).toMatch(
      /<span class="sr-only">Climbs 50 metres and drops 30 metres\. [^<]*10 metres[^<]*60 metres\.</,
    );
    expect(climb).toMatch(/<div class="route-climb-plot" aria-hidden="true">/);
  });

  it('says "at least" before a long ride\'s climb, and labels a flat one with one height', () => {
    const far = draw({ ...ride, distance: 80_000 });
    expect(far).toContain('<span aria-hidden="true">At least ↑ 50 m\u2002↓ 30 m</span>');
    expect(far).toContain('Climbs at least 50 metres and drops at least 30 metres.');
    expect(out).toMatch(/class="route-climb-high"[^>]*>60 m</);
    const flat = draw({ ...ride, profile: [12, 12], distance: 150 });
    expect(flat).not.toContain('route-climb-high');
    expect(flat).toContain('<span class="route-climb-low">12 m</span>');
  });

  it('folds the steps into a real ordered list, each with its turn drawn and hidden from a screen reader', () => {
    const steps = out.slice(out.indexOf('<details class="route-steps"'), out.indexOf('</details>'));
    expect(steps).toMatch(/^<details class="route-steps"><summary/);
    expect(steps).toContain('Show 3 steps');
    expect(steps).toContain('Hide steps');
    expect(steps).toMatch(/<ol [^>]*role="list">/);
    expect(count(steps, '<li')).toBe(3);
    expect(steps).toContain('Head north on Broadway &lt;b&gt;');
    expect(steps).toMatch(/Turn left onto Burnside Street<\/span><span class="route-step-distance">1\.8 km</);
    expect(count(steps, 'class="route-step-distance"')).toBe(2);
    const drawings = steps.match(/<svg[^>]*>/g) ?? [];
    expect(drawings).toHaveLength(4);
    for (const svg of drawings) expect(svg).toContain('aria-hidden="true"');
    for (const turn of ['depart', 'left', 'arrive']) expect(steps).toContain(`iconoir-turn-${turn}`);
  });

  it('says so when the steps stop before the end', () => {
    const cut = draw({ ...ride, steps: ride.steps?.slice(0, 2), distance: 9140 });
    expect(cut).toContain('Show the first 2 steps');
    expect(cut).toContain('The last 7.0 km are not listed here.');
  });

  it('adds nothing to a route that has neither', () => {
    expect(draw(ROUTE)).not.toContain('route-climb');
    expect(draw(ROUTE)).not.toContain('route-steps');
  });
});

describe('the map of one place', () => {
  const out = draw(PLACE);

  it('centres the place, with one marker, one legend row and no distances', () => {
    expect(out).toMatch(/class="map-marker"[^>]*transform="translate\(320 180\)"/);
    const list = out.slice(out.indexOf('<ul class="map-legend"'), out.indexOf('</ul>'));
    expect(count(list, '<li')).toBe(1);
    expect(out).not.toContain('Distances are');
    expect(out).not.toContain('class="map-route"');
    expect(out).toMatch(/<figure class="map" aria-label="Map: Powell&#x27;s City of Books"/);
  });
});

describe('the names of the links', () => {
  /** Each link's accessible name and the words it shows. */
  const links = (out: string) =>
    [...out.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attributes, shown]) => ({
      name: /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? shown,
      shown,
    }));

  it('hold the words each link shows, so a speech user can say what they see', () => {
    const named = { ...CAFES, origin: { ...YOU, label: 'Union Station, Portland', you: false } };
    for (const map of [CAFES, named, ROUTE, PLACE, { ...ROUTE, distance: 2140, duration: 420 }]) {
      const all = links(draw(map));
      expect(all.length).toBeGreaterThan(0);
      for (const link of all) expect(link.name, link.shown).toContain(link.shown);
    }
    expect(draw(CAFES)).toMatch(/aria-label="Open You: Portland, Oregon in Maps"[^>]*>You: Portland, Oregon<\/a>/);
  });
});

describe('two places at one spot', () => {
  const spot = { lat: 45.5223, lon: -122.6734 };
  const SAME: MapDisplay = {
    kind: 'map',
    points: [
      { ...spot, label: 'Stumptown Coffee Roasters' },
      { ...spot, label: 'Stumptown Coffee (upstairs)' },
    ],
  };

  it('draws both markers, the second beside the first, and says they are the same place', () => {
    for (const map of [SAME, { ...SAME, origin: YOU }]) {
      const out = draw(map);
      const at = [...out.matchAll(/class="map-marker" data-key="p\d" transform="translate\(([\d.]+) ([\d.]+)\)"/g)].map(
        ([, x, y]) => ({ x: Number(x), y: Number(y) }),
      );
      expect(at).toHaveLength(2);
      expect(Math.hypot(at[1].x - at[0].x, at[1].y - at[0].y)).toBeGreaterThanOrEqual(24);
      expect(out).not.toMatch(/map-legend-detail">0 (m|ft)/);
    }
    // Measured from the first of them, the second is the same place, in no direction.
    expect(draw(SAME)).toContain('<span class="map-legend-detail">same place</span>');
  });
});

describe('the name of a lit marker in a crowd', () => {
  // Ten cafés a few metres apart and one across the river: the ten crowd into a few pixels, and most of their names
  // have no free side, so a lit one's name is written over where its neighbours' would be.
  const CROWD: MapDisplay = {
    kind: 'map',
    points: [
      ...Array.from({ length: 10 }, (_, i) => ({
        lat: 45.5223 + (i % 5) * 0.0004,
        lon: -122.6734 + Math.floor(i / 5) * 0.0009,
        label: `Coffee number ${i + 1}`,
      })),
      { lat: 45.53, lon: -122.64, label: 'Across the river' },
    ],
  };

  it('hides every other name its plate would cross', () => {
    for (let i = 0; i < CROWD.points.length; i++) {
      const out = draw(CROWD, { picked: `p${i}` });
      const plate = /<rect class="map-label-back" x="([\d.-]+)" y="([\d.-]+)" width="([\d.]+)" height="([\d.]+)"/.exec(
        out,
      );
      expect(plate, `p${i}`).not.toBeNull();
      const [x, y, width, height] = (plate as RegExpExecArray).slice(1).map(Number);
      const names = labelsOf(out);
      const lit = names.pop();
      expect(lit?.text).toBe(CROWD.points[i].label);
      for (const name of names) {
        const crosses = name.left < x + width && x < name.right && name.top < y + height && y < name.bottom;
        expect(crosses, `${name.text} under ${lit?.text}`).toBe(false);
      }
    }
  });
});

describe('what a map is called', () => {
  it('says what it shows in a few words', () => {
    expect(mapTitle(CAFES)).toBe('Map: 5 places near you');
    expect(mapTitle({ ...CAFES, origin: { ...YOU, you: false } })).toBe('Map: 5 places near Portland');
    expect(mapTitle({ kind: 'map', points: CAFES.points.slice(0, 1), origin: YOU })).toBe('Map: 1 place near you');
    expect(mapTitle({ kind: 'map', points: CAFES.points })).toBe('Map: 5 places');
    expect(mapTitle({ kind: 'map', points: [], origin: YOU })).toBe('Map: where you are');
    expect(mapTitle(ROUTE)).toBe("Map: route from Portland to Powell's City of Books");
    expect(mapTitle(PLACE)).toBe("Map: Powell's City of Books");
  });
});

let n = 0;
const id = () => `m${++n}`;
type Tool = Extract<Block, { kind: 'tool' }>;
const tool = (name: string, over: Partial<Tool> = {}): Tool => ({
  id: id(),
  kind: 'tool',
  turnId: 't1',
  callId: id(),
  name,
  label: '',
  state: 'done',
  summary: 'done',
  ...over,
});
const user: Block = { id: 'u', kind: 'user', turnId: 't1', text: 'coffee near me?' };
const answer: Block = {
  id: 'a',
  kind: 'assistant',
  turnId: 't1',
  text: 'Stumptown is the closest.',
  streaming: false,
  toolCalls: [],
};
const transcript = (blocks: Block[], fold: boolean) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, mode: fold ? 'chat' : 'code', onAnswer: async () => true }));

describe('which map a turn shows', () => {
  const HERE: MapDisplay = { kind: 'map', points: [], origin: YOU };
  const PARIS: MapDisplay = { kind: 'map', points: [{ lat: 48.8584, lon: 2.2945, label: 'Tour Eiffel' }] };
  const here = tool('location', { map: HERE });
  const places = tool('places', { map: CAFES });
  const route = tool('route', { map: ROUTE });
  const shown = (...steps: unknown[]) => turnMap(steps as Step[])?.id;

  it('is none for a turn that found no place', () => {
    expect(shown(tool('web_search'), tool('places', { summary: 'none found' }))).toBeUndefined();
  });

  it('is the newest of several results, since a later search or route is what the answer is about', () => {
    expect(shown(places, tool('now'), route)).toBe(route.id);
    const elsewhere = tool('places', { map: PARIS });
    expect(shown(places, elsewhere)).toBe(elsewhere.id);
    const again = tool('places', { map: CAFES });
    expect(shown(places, again)).toBe(again.id);
  });

  it('is never only where the owner is when places were found, whichever came first', () => {
    expect(shown(here)).toBe(here.id);
    expect(shown(here, places)).toBe(places.id);
    expect(shown(places, here)).toBe(places.id);
    // A second fix of the owner's position is a few metres off the first.
    const drifted = tool('location', { map: { ...HERE, origin: { ...YOU, lat: YOU.lat + 0.001 } } });
    expect(shown(places, drifted)).toBe(places.id);
  });

  it('is the route when its stops are looked up afterwards, also with their hours', () => {
    expect(shown(route, tool('location', { map: PLACE }))).toBe(route.id);
    const open = { ...ROUTE.points[1], details: { hours: '24/7' } };
    expect(shown(route, tool('places', { map: { kind: 'map', points: [open] } }))).toBe(route.id);
  });
});

describe('the map in the transcript', () => {
  it('is drawn under its tool row where every step is shown (code and work)', () => {
    const out = transcript([user, tool('places', { label: 'coffee', map: CAFES, summary: '5 found' }), answer], false);
    expect(count(out, '<figure class="map"')).toBe(1);
    const tools = out.slice(out.indexOf('<li class="tools"'), out.indexOf('Stumptown is the closest.'));
    expect(tools).toContain('5 found');
    expect(tools.indexOf('5 found')).toBeLessThan(tools.indexOf('<figure class="map"'));
  });

  it('is a row of its own in chat, after the activity line and above the answer, never hidden in the fold', () => {
    const out = transcript([user, tool('places', { label: 'coffee', map: CAFES, summary: '5 found' }), answer], true);
    expect(count(out, '<figure class="map"')).toBe(1);
    const activity = out.indexOf('data-kind="activity"');
    const map = out.indexOf('<li class="row-map" data-kind="map"');
    const reply = out.indexOf('data-kind="assistant"');
    expect(activity).toBeGreaterThanOrEqual(0);
    expect(map).toBeGreaterThan(activity);
    expect(reply).toBeGreaterThan(map);
    // It is outside the closed disclosure, whose steps are not in the markup at all.
    expect(out.slice(activity, map)).not.toContain('<figure class="map"');
  });
});
