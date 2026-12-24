import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { CONFIG_FIELDS, saveField } from '../src/config/fields';
import { locationTools } from '../src/tools/location';
import type { ToolResult } from '../src/tools/registry';
import type { Surface } from '../src/util/surface';
import { tempDir, toolCtx } from './helpers';

/**
 * Where the user is when `location` isn't set. On the Mac, its IP address says roughly where; on quail web it says
 * where the server is, and that town was given as the user's (#517).
 */

const at = vi.hoisted(() => ({ surface: 'terminal' as Surface }));
vi.mock('../src/util/surface', () => ({ surface: () => at.surface, servesBrowsers: () => {} }));

const PORTLAND = { lat: '45.52', lon: '-122.67', display_name: 'Portland, Oregon, United States', type: 'city' };
let asked: URL[] = [];

beforeEach(() => {
  asked = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    if (url.host === 'ipwho.is')
      return Response.json({ success: true, latitude: 39.04, longitude: -77.49, city: 'Ashburn', region: 'Virginia' });
    if (url.host === 'nominatim.openstreetmap.org')
      return Response.json(url.searchParams.get('bounded') === '1' ? [] : [PORTLAND]);
    if (url.host === 'overpass-api.de') return Response.json({ elements: [] });
    return Response.json({
      timezone: 'America/Los_Angeles',
      utc_offset_seconds: -28800,
      current: { temperature_2m: 50, weather_code: 3 },
      code: 'NoRoute',
    });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  at.surface = 'terminal';
});

const config = (location = ''): Config => ({ ...structuredClone(DEFAULTS), location });

async function run(name: string, args: Record<string, unknown>, location?: string): Promise<ToolResult> {
  const tool = locationTools.find((t) => t.name === name)!;
  return (await tool.run(args as never, toolCtx('/tmp', config(location)))) as ToolResult;
}

const HERE: [string, Record<string, unknown>][] = [
  ['location', {}],
  ['location', { place: 'my current location' }],
  ['weather', {}],
  ['places', { what: 'coffee' }],
  ['route', { from: 'here', to: 'Portland' }],
];

describe('quail web, with no location set', () => {
  beforeEach(() => {
    at.surface = 'web';
  });

  it.each(HERE)('%s %o does not take the server for the user, and says what to do', async (name, args) => {
    await expect(run(name, args)).rejects.toThrow(
      "quail runs on a server, so it can't tell where the user is. Ask the user which town they mean, then name that town in the call. They can also set Weather location in Settings.",
    );
    expect(asked.filter((u) => u.host === 'ipwho.is')).toEqual([]);
  });

  it('a named place still works, with no distance from a user nobody has located', async () => {
    const { output } = await run('location', { place: 'Portland' });
    expect(output).toMatch(/^Place: Portland, Oregon/);
    expect(output).not.toContain('distance from the user');
    expect((await run('weather', { place: 'Portland' })).output).toMatch(/^Weather for Portland/);
    expect(asked.filter((u) => u.host === 'ipwho.is')).toEqual([]);
  });

  it('uses a location saved in Settings from the next call on, as the refusal tells the user to do', async () => {
    const running = config();
    const field = CONFIG_FIELDS.find((f) => f.label === 'Weather location')!;
    saveField(join(tempDir('location-server'), 'config.toml'), running, field, 'Portland, OR');
    expect((await run('location', {}, running.location)).output).toMatch(/^User location: Portland, OR/);
  });

  it('uses the location that is set', async () => {
    expect((await run('location', {}, 'Portland, OR')).output).toMatch(
      /^User location: Portland, OR \(from the quail config\)/,
    );
  });
});

it.each(['terminal', 'app'] as const)(
  'on the Mac (%s) the IP address still gives the town, marked as such',
  async (on) => {
    at.surface = on;
    expect((await run('location', {})).output).toMatch(
      /^User location: Ashburn, Virginia \(approximate, from the IP address/,
    );
  },
);
