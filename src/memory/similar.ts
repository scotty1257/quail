/**
 * Comparing two facts by their words, for when there is no embedding model (the default). It finds the memories a new
 * fact might repeat; except for a rewording that only adds or drops an article or "is", the fast model still judges
 * (src/memory/index.ts), because shared words alone can't tell "prefers tea to coffee" from its opposite.
 */

import { folded } from '../store/match';

/** Words whose presence changes nothing: "Is willing to travel" and "Willing to travel" say the same. */
const ARTICLES = new Set(['a', 'an', 'the', 'is', 'are', 'am']);

/** "dogs" and "dog", "uses" and "use" are one word; short words and "-ss" endings are left alone. */
const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

const stems = (list: string) => new Set(list.split(' ').map(stem));

/** Words that say nothing about the topic. They still count for sameWording: "from Leeds" is not "to Leeds". */
const FUNCTION_WORDS = stems(
  'to of in on at for with by from as and or but that this than then when while who which what ' +
    'their they them his her he she it its was were be been being do does did not no very really also',
);

/** Verbs that frame a fact rather than name its topic: "Likes jazz" and "Likes tea" share nothing that matters. */
const FRAME_WORDS = stems('has have had own use like love enjoy prefer want need work live named called');

/** Remove a leading "the user", "user" or the user's own name (taken literally, never as a pattern). */
export function dropSubject(s: string, name: string): string {
  const prefixes = ['the user', 'user', ...(name ? [folded(name)] : [])];
  for (const p of prefixes) {
    const m = s.startsWith(p) ? /^\s+/.exec(s.slice(p.length)) : null;
    if (m) return s.slice(p.length + m[0].length);
  }
  return s;
}

/**
 * A fact's words in order, lower-cased and stemmed, without its subject or articles. `#`, `+` and a `.` or `,` inside
 * a word are kept, so "C#" is not "C" and "7.5" is not "75".
 */
function words(text: string, name: string): string[] {
  const tokens = dropSubject(folded(text), name).match(/[\p{L}\p{N}#+]+(?:[.,'’][\p{L}\p{N}#+]+)*/gu) ?? [];
  return tokens.map((t) => stem(t.replace(/['’]s$/, ''))).filter((t) => !ARTICLES.has(t));
}

/** Whether two facts are the same words in the same order once articles and "is" are set aside. */
export function sameWording(a: string, b: string, name = ''): boolean {
  const x = words(a, name);
  const y = words(b, name);
  return x.length > 0 && x.length === y.length && x.every((w, i) => w === y[i]);
}

const topicWords = (text: string, name: string) =>
  new Set(words(text, name).filter((w) => !FUNCTION_WORDS.has(w) && !FRAME_WORDS.has(w)));

/** How two facts' topic words overlap. */
export interface TopicMatch {
  /** How many topic words both have. */
  shared: number;
  /** The share of the shorter fact's topic the longer one covers: "Has a cat." in "Owns a cat that needs feeding." is 1. */
  coverage: number;
  /** Shared words over all words (Jaccard): near 1 only when the two facts are about the same size and topic. */
  jaccard: number;
}

/**
 * Compare two facts' topic words. `coverage` alone is fooled by a one-word memory ("Lives in Leeds." is fully covered
 * by anything that mentions Leeds), so candidates pass on coverage and are ranked by `shared`, then `jaccard`.
 */
export function topicMatch(a: string, b: string, name = ''): TopicMatch {
  const x = topicWords(a, name);
  const y = topicWords(b, name);
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  if (!shared) return { shared: 0, coverage: 0, jaccard: 0 };
  return { shared, coverage: shared / Math.min(x.size, y.size), jaccard: shared / (x.size + y.size - shared) };
}
