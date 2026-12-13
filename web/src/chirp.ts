import { pickOther } from './pick';

/**
 * What home's bird says in its bubble when it is pointed at, focused or tapped: a few words each, in the plain voice
 * of the greetings. "Chi-ca-go" is how a California quail's call is usually written down.
 */
export const CHIRPS: readonly string[] = [
  'Chirp.',
  'Peep.',
  'Chi-ca-go.',
  'Pip pip.',
  'Hello, you.',
  'Mind the plume.',
  'Seeds, please.',
  'Dust bath later?',
  'Keeping the egg warm.',
  'Scratch, peck, repeat.',
  'Just fluffing up.',
  'I was nearly asleep.',
  'Quail, not partridge.',
  "Covey's all here.",
];

/** The bird's next chirp for a seed (the moment it was asked), never the one at index `last`. Pure. */
export function chirp(seed: number, last?: number): { index: number; text: string } {
  const index = pickOther(
    CHIRPS.map((_, i) => i),
    seed,
    last,
  );
  return { index, text: CHIRPS[index] };
}
