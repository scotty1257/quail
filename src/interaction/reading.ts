/** How far a model has read its prompt, in tokens; both numbers count what came from its cache. */
export interface Reading {
  processed: number;
  total: number;
}

/** What the busy line says while the model reads, in place of the turn's bird word. */
export const READING_LABEL = 'Reading the conversation';

/** "11.3k of 18.4k tokens", each count as the surface writes one (`tokens`). */
export const readingCount = ({ processed, total }: Reading, tokens: (n: number) => string): string =>
  `${tokens(processed)} of ${tokens(total)} tokens`;
