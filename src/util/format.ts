import { homedir } from 'node:os';

export { duration } from './duration';

/** Milliseconds since the epoch → "just now", "5m ago", "2d ago". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
}

/** A path under the home directory with a leading `~`. Only a whole-folder prefix counts: `/Users/scottyx` is left alone. */
export function tildify(p: string, home = homedir()): string {
  const h = home.length > 1 ? home.replace(/[/\\]+$/, '') : home;
  if (!h || h === '/') return p;
  if (p === h) return '~';
  const next = p[h.length];
  return p.startsWith(h) && (next === '/' || next === '\\') ? `~${p.slice(h.length)}` : p;
}

/** Bytes as "1.2 GB" / "340 MB" (one decimal, MB floor). */
export function bytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`;
}
