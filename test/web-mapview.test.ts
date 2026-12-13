import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { type MapDisplay, mapsTarget, placeLink } from '../src/interaction/map';
import { type Step, turnMaps } from '../web/src/activity';
import { mapTitle } from '../web/src/map';
import { MapView, TILES_OFF } from '../web/src/views/MapView';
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

describe('the map of five cafés near the owner', () => {
  const out = draw(CAFES);

  it('draws a numbered marker for each place, focusable and named, and a dot for the owner', () => {
    expect(count(out, 'class="map-marker"')).toBe(5);
    for (const [i, name] of ['Stumptown Coffee', 'Case Study Coffee', 'Courier Coffee', 'Heart Coffee'].entries()) {
      expect(out).toContain(`aria-label="${i + 1}: ${name}"`);
    }
    expect(count(out, 'role="button" tabindex="0"')).toBe(5);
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
  });

  it('opens each place, and the map as a whole, in Maps', () => {
    for (const point of CAFES.points) expect(out).toContain(`href="${placeLink(point).replaceAll('&', '&amp;')}"`);
    expect(out).toContain(`href="${mapsTarget(CAFES).url.replaceAll('&', '&amp;')}"`);
    expect(out).toMatch(/aria-label="Open Stumptown Coffee in Maps"[^>]*>Open in Maps<\/a>/);
    expect(count(out, 'target="_blank" rel="noreferrer noopener"')).toBe(7);
  });

  it('says plainly that tiles are off', () => {
    expect(TILES_OFF).toBe('Map tiles are off, so this shows positions only.');
    expect(out).toContain(`<span class="map-note">${TILES_OFF}</span>`);
  });

  it('layers the drawing: ground, grid, the place for tiles, route, markers, labels', () => {
    const at = order(out, ['map-ground', 'map-grid', 'map-tiles', 'map-route-layer', 'map-markers', 'map-labels']);
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The tile layer is empty: nothing is fetched until the owner chooses where tiles come from.
    expect(out).toMatch(/<g class="map-tiles"[^>]*><\/g>/);
  });

  it('rules a grid with a scale bar and a north mark, hidden from a screen reader with the rest of the drawing', () => {
    expect(count(out, 'class="map-grid-line"')).toBeGreaterThanOrEqual(4);
    expect(out).toMatch(/class="map-grid-label"[^>]*>122\.\d+°W</);
    expect(out).toMatch(/class="map-scale-label"[^>]*>\d+ m</);
    expect(out).toMatch(/class="map-north-label"[^>]*>N</);
    for (const layer of ['map-grid', 'map-tiles', 'map-route-layer', 'map-labels', 'map-furniture']) {
      expect(out).toMatch(new RegExp(`<g class="${layer}" aria-hidden="true"`));
    }
    expect(out).not.toMatch(/<g class="map-markers"[^>]*aria-hidden/);
  });

  it('names the drawing as a group a keyboard can move, and gives it buttons to zoom and reset', () => {
    expect(out).toMatch(/<figure class="map" aria-label="Map: 5 places near you"/);
    expect(out).toMatch(
      /<svg class="map-view" role="group" aria-label="Map drawing\. Arrow keys move it, plus and minus zoom, 0 resets\."/,
    );
    expect(out).toMatch(/<svg[^>]*tabindex="0"/);
    for (const name of ['Zoom in', 'Zoom out', 'Reset view']) expect(out).toContain(`aria-label="${name}"`);
  });

  it('writes a name as text, never as markup, and loads nothing from anywhere', () => {
    expect(out).toContain('Barista &lt;b&gt;&amp; Sons&lt;/b&gt;');
    expect(out).not.toContain('<b>');
    // An icon's xmlns is a name, not an address anything is loaded from.
    const addresses = (out.match(/https?:\/\/[^"\s<]+/g) ?? []).filter((a) => a !== 'http://www.w3.org/2000/svg');
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(address.startsWith('https://maps.apple.com/?')).toBe(true);
    expect(out).not.toMatch(/<image|<img|<use|<foreignObject|xlink:href|\ssrc=/);
    // The page's style-src 'self' refuses a style attribute, so the drawing is placed with SVG attributes.
    expect(out).not.toMatch(/\sstyle="/);
  });

  it('lights a picked marker with its legend row, and draws it over its neighbours with its name on a plate', () => {
    expect(out).not.toContain('data-active');
    expect(out).not.toContain('class="map-marker-lit"');
    expect(count(out, 'aria-pressed="false"')).toBe(5);
    const picked = draw(CAFES, { picked: 'p2' });
    expect(picked).toMatch(
      /class="map-marker" role="button" tabindex="0" aria-label="3: Courier Coffee" aria-pressed="true" data-active=""/,
    );
    expect(picked).toMatch(/<li class="map-legend-row" data-active="">.*?Courier Coffee<\/a>/);
    expect(count(picked, 'data-active=""')).toBe(2);
    // The copy drawn on top is decoration: the marker under it is the one with the name and the keys.
    const lit = picked.slice(picked.indexOf('class="map-marker-lit"'));
    expect(lit).toMatch(/^class="map-marker-lit" aria-hidden="true" transform="translate\([\d. ]+\)">/);
    expect(picked.indexOf('class="map-marker-lit"')).toBeGreaterThan(picked.lastIndexOf('class="map-marker"'));
    expect(picked).toMatch(/<rect class="map-label-back"[^>]*><\/rect><text class="map-label"[^>]*>Courier Coffee</);
    expect(count(picked, '>Courier Coffee</text>')).toBe(1);
  });

  it('writes no grid label under the zoom buttons or over the scale bar', () => {
    const phone = draw(PLACE, { size: { width: 358, height: 224 } });
    const labels = [...phone.matchAll(/class="map-grid-label" x="([\d.]+)" y="([\d.]+)"/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    expect(labels.length).toBeGreaterThan(0);
    for (const [x, y] of labels) {
      // A longitude along the top ends before the buttons start (they take the last 104px); a latitude down the
      // side stays above the scale bar.
      if (y === 12) expect(x + 56).toBeLessThanOrEqual(358 - 104);
      else expect(y).toBeLessThan(224 - 40);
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
    expect(out).toMatch(/aria-label="Open the route to Powell&#x27;s City of Books in Maps"/);
    expect(out).toContain('Distances are straight lines from Portland.');
    expect(out).toMatch(/<figure class="map" aria-label="Map: route from Portland to Powell&#x27;s City of Books"/);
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
  renderToStaticMarkup(createElement(Transcript, { blocks, fold, onAnswer: () => {} }));

describe('which maps a folded turn shows', () => {
  const HERE: MapDisplay = { kind: 'map', points: [], origin: YOU };

  it('shows none for a turn that found no place', () => {
    expect(turnMaps([tool('web_search'), tool('places', { summary: 'none found' })])).toEqual([]);
  });

  it('shows each place result as its own map, in order', () => {
    const places = tool('places', { map: CAFES });
    const route = tool('route', { map: ROUTE });
    expect(turnMaps([places, tool('now'), route] as Step[])).toEqual([
      { id: places.id, map: CAFES },
      { id: route.id, map: ROUTE },
    ]);
  });

  it('leaves out a map whose every place is on another map of the turn: where the owner is, and what is near', () => {
    const here = tool('location', { map: HERE });
    const places = tool('places', { map: CAFES });
    expect(turnMaps([here, places] as Step[])).toEqual([{ id: places.id, map: CAFES }]);
    const route = tool('route', { map: ROUTE });
    expect(turnMaps([here, route] as Step[]).map((m) => m.id)).toEqual([route.id]);
    // The same search made twice is one map, the later one.
    const again = tool('places', { map: CAFES });
    expect(turnMaps([places, again] as Step[]).map((m) => m.id)).toEqual([again.id]);
  });

  it('leaves it out whichever came first, and keeps a route and any map with a place the others lack', () => {
    const places = tool('places', { map: CAFES });
    expect(turnMaps([places, tool('location', { map: HERE })] as Step[]).map((m) => m.id)).toEqual([places.id]);
    // The route's far end, looked up afterwards, is already a stop on the route's map.
    const route = tool('route', { map: ROUTE });
    expect(turnMaps([route, tool('location', { map: PLACE })] as Step[]).map((m) => m.id)).toEqual([route.id]);
    // A route is never left out: its line is on no other map.
    const stops: MapDisplay = { kind: 'map', points: ROUTE.points };
    const listed = tool('places', { map: stops });
    expect(turnMaps([route, listed] as Step[]).map((m) => m.id)).toEqual([route.id]);
    expect(turnMaps([tool('route', { map: ROUTE }), route] as Step[])).toHaveLength(2);
    const elsewhere = tool('location', {
      map: { kind: 'map', points: [{ lat: 48.8584, lon: 2.2945, label: 'Tour Eiffel' }] },
    });
    expect(turnMaps([places, elsewhere, route] as Step[]).map((m) => m.id)).toEqual([
      places.id,
      elsewhere.id,
      route.id,
    ]);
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

  it('shows the map while the turn still runs, and stacks two results of one turn', () => {
    const out = transcript(
      [user, tool('places', { map: CAFES }), tool('route', { map: ROUTE }), tool('now', { state: 'running' })],
      true,
    );
    expect(count(out, '<figure class="map"')).toBe(2);
    expect(out.indexOf('Map: 5 places near you')).toBeLessThan(out.indexOf('Map: route from Portland'));
  });

  it('draws where the owner is once, on the map that has more, whether the steps are folded or not', () => {
    const here: MapDisplay = { kind: 'map', points: [], origin: YOU };
    const steps = [tool('location', { map: here }), tool('places', { map: CAFES })];
    for (const fold of [true, false]) {
      const out = transcript([user, ...steps, answer], fold);
      expect(count(out, '<figure class="map"'), String(fold)).toBe(1);
      expect(out).toContain('Map: 5 places near you');
    }
    // Alone, it is drawn: it is the only thing that shows where quail thinks the owner is.
    expect(transcript([user, steps[0], answer], false)).toContain('Map: where you are');
  });

  it('draws no map for a result with no coordinates, a failed call or a call still running', () => {
    const rows = [
      tool('places', { summary: 'none found' }),
      tool('route', { state: 'error', summary: 'no route' }),
      tool('places', { state: 'running' }),
    ];
    for (const fold of [true, false]) {
      const out = transcript([user, ...rows, answer], fold);
      expect(out).not.toContain('<figure class="map"');
      expect(out).not.toContain('data-kind="map"');
    }
  });
});
