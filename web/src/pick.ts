/**
 * A whole number that looks nothing like its neighbours': the 32-bit finaliser of MurmurHash3 over the seed's high and
 * low halves. Visits a millisecond apart would otherwise pick neighbouring lines.
 */
function scramble(seed: number): number {
  const whole = Math.floor(Math.abs(seed));
  let h = (Math.floor(whole / 0x100000000) ^ whole) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * One of `candidates`, chosen by `seed`, and never `last`: how the greeting and the bird's chirps avoid saying the
 * same line twice running. Pure, so the caller brings the moment (or a counter) as the seed. When `last` is the only
 * candidate it is returned, since a repeated line is better than none.
 */
export function pickOther(candidates: readonly number[], seed: number, last?: number): number {
  const others = candidates.filter((c) => c !== last);
  const pool = others.length > 0 ? others : candidates;
  return pool[scramble(seed) % pool.length];
}
