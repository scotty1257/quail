const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** A session title from `/rename`'s arguments: inner spacing kept as typed, the ends trimmed, at most 120 characters. */
export function sessionTitle(args: string): string {
  return Array.from(segmenter.segment(args.trim()), (g) => g.segment)
    .slice(0, 120)
    .join('');
}
