/** US-style units when the system locale's region uses them. */
export function imperial(locale = Intl.NumberFormat().resolvedOptions().locale): boolean {
  return /-(US|LR|MM)\b/i.test(locale);
}

/** A distance in the locale's units: feet or miles, metres or kilometres. */
export function fmtDistance(meters: number, imp = imperial()): string {
  if (imp) {
    const mi = meters / 1609.344;
    return mi < 0.1 ? `${Math.round(meters * 3.281)} ft` : `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

/** A travel time as "12 min" or "1 h 05 min". */
export function fmtDuration(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return `${Math.max(1, m)} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Great-circle distance in meters. */
export function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
