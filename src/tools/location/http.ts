import { USER_AGENT } from '../../util/http';

/** Every location service gets this long; the public OpenStreetMap servers can be slow but rarely take longer. */
const TIMEOUT = 20000;

/** GET (or `init`) a JSON endpoint with quail's User-Agent, which Nominatim's usage policy requires. */
export async function getJson<T>(url: string, signal: AbortSignal, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
  });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return (await r.json()) as T;
}
