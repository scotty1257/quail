import { folded } from '../store/match';

/**
 * The action search's matching (⌘P in the page and the app, ctrl+p in the terminal), in one place so the same words
 * find the same action on every surface.
 */

/** What an action is searched by: its name, and everything else said of it (its `/command`, its description). */
export interface ActionText {
  name: string;
  about: string;
}

/** How well a name fits the words, lower being better; a name that lacks one of them comes after all that don't. */
function rankOf(name: string, words: string[]): number {
  if (name.startsWith(words.join(' '))) return 0;
  const starts = name.split(/[^\p{L}\p{N}]+/u);
  if (words.every((word) => starts.some((start) => start.startsWith(word)))) return 1;
  return words.every((word) => name.includes(word)) ? 2 : 3;
}

/**
 * The items whose name or description holds every word of `query`, in any order and any case, those named so first.
 * Items that fit equally well keep their order, and an empty query keeps them all.
 */
export function rankActions<T>(items: readonly T[], query: string, read: (item: T) => ActionText): T[] {
  const words = folded(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items
    .map((item) => ({ item, name: folded(read(item).name), about: folded(read(item).about) }))
    .filter(({ name, about }) => words.every((word) => name.includes(word) || about.includes(word)))
    .map(({ item, name }) => ({ item, rank: rankOf(name, words) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}
