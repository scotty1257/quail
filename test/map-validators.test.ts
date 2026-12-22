import { describe, expect, it } from 'vitest';
import { agentEventSchema } from '../src/engine/protocol/events';
import { readMapDisplay } from '../src/interaction/map';

/**
 * A map is read by two validators: the hub frame's zod schema (and the Swift decoder that restates it) and the
 * hand-written readMapDisplay the page and the saved conversation use. A value one takes and the other refuses is a
 * frame that decodes and then draws nothing, or one Swift drops whole. This holds the two to one corpus, generated
 * from a fixed seed: every case is JSON text, so numbers no JavaScript literal can write are tried as a frame would
 * carry them.
 */
let seed = 0x2f6e2b1;
const random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x100000000;
};
const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
const maybe = (chance: number, make: () => string): string[] => (random() < chance ? [make()] : []);

const LABELS = [
  '',
  'Stumptown Coffee',
  'x'.repeat(80),
  'x'.repeat(81),
  '😀'.repeat(40),
  '😀'.repeat(41),
  '😀'.repeat(80),
  `${'x'.repeat(79)}😀`,
  'a\nb',
  'a\tb',
  'a\u0000b',
  'a\u001b[31mb',
  'a\u007fb',
  'a\u0085b',
  'a\u2028b',
  'a\u2029b',
  'a\u00a0b',
  'a\u200bb',
  'a\u200eb',
  'a\u200fb',
  'a\u061cb',
  'a\u202ab',
  'a\u202eb',
  'a\u202cb',
  'a\u2066b\u2069',
  'a\u2065b',
  'a\u206ab',
  'a\ufeffb',
  'مقهى',
  '<script>alert(1)</script>',
  'Café Zoë 東京',
  '\ud800',
  'a\udc00b',
  '__proto__',
];
const NUMBERS = [
  '0',
  '-0',
  '45.5',
  '-45.5',
  '90',
  '-90',
  '90.000001',
  '-90.000001',
  '180',
  '-180',
  '180.000001',
  '-180.000001',
  '1e999',
  '-1e999',
  '1e-400',
  '89.99999999999999',
  '1e2',
  '5e-324',
  '1e8',
  '100000000.5',
  '-1',
  '16400',
];
const JUNK = [
  'null',
  'true',
  '"45"',
  '""',
  '[]',
  '{}',
  '[1,2]',
  '{"lat":1}',
  '"map"',
  '{"__proto__":{"x":1}}',
  '[null]',
];

const SITES = [
  'https://a.example/',
  'https://a.example',
  'http://u@a.example/',
  'javascript:alert(1)',
  '',
  'a.example',
];

const number = () => (random() < 0.85 ? pick(NUMBERS) : pick(JUNK));
const label = () => (random() < 0.92 ? JSON.stringify(pick(LABELS)) : pick(JUNK));
const extra = () =>
  maybe(0.04, () => `${JSON.stringify(pick(['tiles', 'url', 'bounds', '__proto__', 'kind']))}:${pick(JUNK)}`);
const object = (parts: string[]) => `{${parts.sort(() => random() - 0.5).join(',')}}`;
const list = (length: number, item: () => string) => `[${Array.from({ length }, item).join(',')}]`;
const details = () =>
  random() < 0.05
    ? pick(JUNK)
    : object([
        ...maybe(0.5, () => `"kind":${label()}`),
        ...maybe(0.5, () => `"hours":${label()}`),
        ...maybe(0.3, () => `"phone":${label()}`),
        ...maybe(0.3, () => `"website":${JSON.stringify(pick(SITES))}`),
        ...extra(),
      ]);
const goodPoint = () => `{"lat":${pick(['45.5', '-12', '90'])},"lon":${pick(['-122.6', '180', '0'])},"label":"ok"}`;
const anyPoint = () =>
  random() < 0.03
    ? pick(JUNK)
    : object([
        ...maybe(0.97, () => `"lat":${number()}`),
        ...maybe(0.97, () => `"lon":${number()}`),
        ...maybe(0.97, () => `"label":${label()}`),
        ...maybe(0.3, () => `"details":${details()}`),
        ...extra(),
      ]);
const anyVertex = () => (random() < 0.05 ? pick(JUNK) : `[${number()},${number()}${random() < 0.03 ? ',1' : ''}]`);

function randomMap(): string {
  const careful = random() < 0.6;
  const point = careful ? goodPoint : anyPoint;
  const vertex = careful ? () => '[45.5,-122.6]' : anyVertex;
  const origin = () =>
    object([
      `"lat":${random() < 0.8 ? '45.5' : number()}`,
      `"lon":${random() < 0.8 ? '-122' : number()}`,
      `"label":${random() < 0.7 ? '"here"' : label()}`,
      ...maybe(0.95, () => `"you":${random() < 0.9 ? pick(['true', 'false']) : pick(JUNK)}`),
      ...extra(),
    ]);
  return object([
    ...maybe(0.97, () => `"kind":${random() < 0.95 ? '"map"' : pick(['"Map"', 'null', '1'])}`),
    ...maybe(
      0.97,
      () =>
        `"points":${random() < 0.95 ? list(pick([0, 0, 1, 2, 5, 50, 51]), () => (random() < 0.08 ? anyPoint() : point())) : pick(JUNK)}`,
    ),
    ...maybe(0.5, () => `"origin":${random() < 0.9 ? origin() : pick(JUNK)}`),
    ...maybe(
      0.4,
      () =>
        `"route":${random() < 0.95 ? list(pick([0, 1, 2, 3, 500, 501]), () => (random() < 0.02 ? anyVertex() : vertex())) : pick(JUNK)}`,
    ),
    ...maybe(
      0.3,
      () =>
        `"travel":${random() < 0.8 ? pick(['"car"', '"bike"', '"foot"']) : pick(['"CAR"', '"train"', 'null', '1'])}`,
    ),
    ...maybe(0.25, () => `"distance":${number()}`),
    ...maybe(0.25, () => `"duration":${number()}`),
    ...extra(),
  ]);
}

const toolEnd = (map: unknown) => ({
  type: 'tool_end',
  id: 'c1',
  name: 'places',
  label: 'coffee',
  ms: 12,
  result: { output: 'text', summary: '1 found', map },
});
const frameTakes = (map: unknown) => agentEventSchema.safeParse(toolEnd(map)).success;
const pageTakes = (map: unknown) => readMapDisplay(map) !== undefined;

describe('the two readers of a map', () => {
  // About 1s alone; past the 5s default when other checks share the machine.
  it('agree on every value of a generated corpus, taking some and refusing more', { timeout: 20_000 }, () => {
    const disagreements: string[] = [];
    let taken = 0;
    const cases = 12000;
    for (let i = 0; i < cases; i++) {
      const text = randomMap();
      const value: unknown = JSON.parse(text);
      // A frame with no map at all is another matter; the corpus is of maps.
      if (value === undefined) continue;
      const frame = frameTakes(value);
      if (frame) taken++;
      if (frame !== pageTakes(value)) disagreements.push(`frame=${frame} page=${!frame} ${text.slice(0, 400)}`);
    }
    expect(disagreements.slice(0, 5)).toEqual([]);
    expect(disagreements).toHaveLength(0);
    expect(taken).toBeGreaterThan(cases / 50);
    expect(taken).toBeLessThan(cases / 2);
  });

  it.each(LABELS)('agree on the label %j alone', (text) => {
    const map = { kind: 'map', points: [{ lat: 1, lon: 2, label: text }] };
    expect(frameTakes(map)).toBe(pageTakes(map));
  });

  it('measure a label in UTF-16 units, as the Swift decoder does', () => {
    const point = (text: string) => ({ kind: 'map', points: [{ lat: 1, lon: 2, label: text }] });
    for (const [text, takes] of [
      ['😀'.repeat(40), true],
      ['😀'.repeat(41), false],
      [`${'x'.repeat(79)}😀`, false],
      ['x'.repeat(80), true],
    ] as const) {
      expect(frameTakes(point(text)), text).toBe(takes);
      expect(pageTakes(point(text)), text).toBe(takes);
    }
  });
});
