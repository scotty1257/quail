/**
 * How a duration's units are written: packed onto the number, as the terminal has always written them ("9.4s",
 * "1m 15s"), or after a space with the unit's symbol, as quail web writes every time ("9.4 s", "1 min 15 s").
 */
export type Units = 'packed' | 'spaced';

/**
 * 75 → "1m 15s"; 9.4 → "9.4s". Rounding happens once, before splitting into units, so 59.96 is "1m 00s" rather
 * than "60.0s" and 119.6 is "2m 00s" rather than "1m 60s". Negative or non-finite input shows as zero. Spaced, the
 * same rounding reads "9.4 s", "1 min 15 s" and "1 h 2 min".
 */
export function duration(s: number, units: Units = 'packed'): string {
  const secs = Number.isFinite(s) && s > 0 ? s : 0;
  const spaced = units === 'spaced';
  if (Math.round(secs * 10) < 600) return spaced ? `${secs.toFixed(1)} s` : `${secs.toFixed(1)}s`;
  const whole = Math.round(secs);
  const m = Math.floor(whole / 60);
  if (spaced) return m < 60 ? `${m} min ${whole % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
  return m < 60
    ? `${m}m ${String(whole % 60).padStart(2, '0')}s`
    : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
