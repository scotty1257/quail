type Fields = Record<string, unknown>;

/** An object made of its own fields alone (a literal), so equal fields make it equal. */
const isPlain = (v: unknown): v is Fields =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/**
 * `next`, with every part of it that equals the same part of `prev` replaced by that part of `prev`: `prev` itself when
 * nothing changed. What is worked out afresh on every render (the transcript's rows) keeps its identity this way, so
 * a memoised view can tell a row that changed from one that was only made again.
 *
 * Arrays are matched by index and plain objects by key; anything else (a Map, a class) is taken as changed unless it is
 * the same one. The parts are shared, so neither value may be changed afterwards.
 */
export function keepSame<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (Array.isArray(prev) && Array.isArray(next)) {
    const kept = next.map((v, i) => keepSame(prev[i], v));
    return (kept.length === prev.length && kept.every((v, i) => Object.is(v, prev[i])) ? prev : kept) as T;
  }
  if (!isPlain(prev) || !isPlain(next)) return next;
  const keys = Object.keys(next);
  const kept: Fields = {};
  let same = keys.length === Object.keys(prev).length;
  for (const key of keys) {
    kept[key] = keepSame(prev[key], next[key]);
    same &&= key in prev && Object.is(kept[key], prev[key]);
  }
  return (same ? prev : kept) as T;
}

/**
 * Whether two objects hold the same values, one level down. A field only one of them has counts as the difference it
 * is: looking at the fields of the first alone missed the first question a conversation asked. One that is there but
 * undefined is as good as absent.
 */
export function sameFields(a: object, b: object): boolean {
  const holds = (whole: object, part: object) =>
    Object.entries(part).every(([key, value]) => Object.is((whole as Fields)[key], value));
  return holds(a, b) && holds(b, a);
}
