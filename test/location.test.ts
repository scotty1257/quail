import { describe, expect, it } from 'vitest';
import { placeFilter } from '../src/tools/location/places';
import { stepText } from '../src/tools/location/route';
import { fmtDistance, fmtDuration, haversine, imperial } from '../src/tools/location/units';
import { localTime, weatherText } from '../src/tools/location/weather';

describe('location tools', () => {
  it('maps everyday words to OpenStreetMap tags', () => {
    expect(placeFilter('coffee')).toEqual({ tag: ['amenity', 'cafe'], cuisine: undefined });
    expect(placeFilter('thai restaurant')).toEqual({ tag: ['amenity', 'restaurant'], cuisine: 'thai' });
    expect(placeFilter('sushi')).toEqual({ tag: ['amenity', 'restaurant'], cuisine: 'sushi' });
    expect(placeFilter('EV charging')).toMatchObject({ tag: ['amenity', 'charging_station'] });
    expect(placeFilter("Trader Joe's")).toEqual({ name: "Trader Joe's" });
  });

  it('searches fire and bus stations as such, and keeps the other station words', () => {
    expect(placeFilter('fire station')).toMatchObject({ tag: ['amenity', 'fire_station'] });
    expect(placeFilter('bus station')).toMatchObject({ tag: ['amenity', 'bus_station'] });
    expect(placeFilter('train station')).toMatchObject({ tag: ['railway', 'station'] });
    expect(placeFilter('station')).toMatchObject({ tag: ['railway', 'station'] });
    expect(placeFilter('gas station')).toMatchObject({ tag: ['amenity', 'fuel'] });
    expect(placeFilter('police station')).toMatchObject({ tag: ['amenity', 'police'] });
    expect(placeFilter('charging station')).toMatchObject({ tag: ['amenity', 'charging_station'] });
    expect(placeFilter('bus stop')).toMatchObject({ tag: ['highway', 'bus_stop'] });
  });

  it('searches a name that holds a category word by that name', () => {
    expect(placeFilter('Bank of America')).toEqual({ name: 'Bank of America' });
    expect(placeFilter('Museum of Modern Art')).toEqual({ name: 'Museum of Modern Art' });
    expect(placeFilter('Bar Louie')).toEqual({ name: 'Bar Louie' });
    expect(placeFilter('Thai Garden')).toEqual({ name: 'Thai Garden' });
  });

  it('still maps a category with filler words around it', () => {
    for (const q of ['pharmacy', 'gas station', 'coffee shops near me', 'best coffee near me', 'open 24 hour pharmacy'])
      expect(placeFilter(q).tag, q).toBeDefined();
    expect(placeFilter('coffee shops near me')).toEqual({ tag: ['amenity', 'cafe'], cuisine: undefined });
    expect(placeFilter('pharmacy')).toEqual({ tag: ['amenity', 'pharmacy'], cuisine: undefined });
    expect(placeFilter('gas station')).toEqual({ tag: ['amenity', 'fuel'], cuisine: undefined });
    expect(placeFilter('good thai food')).toEqual({ tag: ['amenity', 'restaurant'], cuisine: 'thai' });
  });

  it("formats distance and time in the locale's units", () => {
    expect(imperial('en-US')).toBe(true);
    expect(imperial('en-GB')).toBe(false);
    expect(fmtDistance(1609.344 * 3.2, true)).toBe('3.2 mi');
    expect(fmtDistance(350, false)).toBe('350 m');
    expect(fmtDistance(12500, false)).toBe('13 km');
    expect(fmtDuration(30)).toBe('1 min');
    expect(fmtDuration(5400)).toBe('1 h 30 min');
  });

  it('measures great-circle distance', () => {
    // Paris → London is about 344 km.
    expect(Math.round(haversine({ lat: 48.8566, lon: 2.3522 }, { lat: 51.5074, lon: -0.1278 }) / 1000)).toBe(344);
  });

  it('describes weather codes, local times and route steps', () => {
    expect(weatherText(63)).toBe('rain');
    expect(localTime(9 * 3600, Date.UTC(2026, 10, 27, 0, 30))).toMatch(/Friday.*9:30/);
    expect(stepText({ distance: 400, name: 'Main St', maneuver: { type: 'turn', modifier: 'left' } })).toMatch(
      /^Turn left onto Main St — /,
    );
    expect(stepText({ distance: 0, name: '', maneuver: { type: 'arrive' } })).toBe('Arrive');
  });
});
