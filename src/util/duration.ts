/**
 * 75 → "1m 15s"; 9.4 → "9.4s". Rounding happens once, before splitting into units, so 59.96 is "1m 00s" rather
 * than "60.0s" and 119.6 is "2m 00s" rather than "1m 60s". Negative or non-finite input shows as zero.
 */
export function duration(s: number): string {
  const secs = Number.isFinite(s) && s > 0 ? s : 0;
  if (Math.round(secs * 10) < 600) return `${secs.toFixed(1)}s`;
  const whole = Math.round(secs);
  const m = Math.floor(whole / 60);
  return m < 60
    ? `${m}m ${String(whole % 60).padStart(2, '0')}s`
    : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
