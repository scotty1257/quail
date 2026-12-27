import { folded } from '../store/match';

/**
 * The action search's matching (⌘P in the page and the app, ctrl+p in the terminal), in one place so the same words
 * find the same action, and the same conversation by its title, on every surface.
 */

/** What an action is searched by: its name, and everything else said of it (its `/command`, its description). */
export interface ActionText {
  name: string;
  about: string;
}

/** The words of what is typed, as they are compared. */
const wordsOf = (query: string): string[] => folded(query).split(/\s+/).filter(Boolean);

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
  const words = wordsOf(query);
  if (words.length === 0) return [...items];
  return items
    .map((item) => ({ item, name: folded(read(item).name), about: folded(read(item).about) }))
    .filter(({ name, about }) => words.every((word) => name.includes(word) || about.includes(word)))
    .map(({ item, name }) => ({ item, rank: rankOf(name, words) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

/** The most conversations the search lists: with more, the actions under them would be out of sight. */
export const TITLES_SHOWN = 6;

/** Whether what is typed looks for conversations too: anything but nothing, and a `/`, which is a command's. */
export const looksForTitles = (query: string): boolean => /^\s*[^\s/]/.test(query);

/** The conversations of `newestFirst` that the search lists for `query`: by title, ranked as the actions are. */
export function rankTitles<T extends { title: string | null }>(newestFirst: readonly T[], query: string): T[] {
  if (!looksForTitles(query)) return [];
  return rankActions(newestFirst, query, ({ title }) => ({ name: title ?? '', about: '' })).slice(0, TITLES_SHOWN);
}

/**
 * Whether what is typed is the whole of one of an action's `names`: the name itself, or its `/command` with or without
 * the slash. The dots after a name that opens a dialog (`Open folder…`) are nobody's to type.
 */
export function isNamed(query: string, names: readonly string[]): boolean {
  const typed = wordsOf(query).join(' ');
  if (!typed) return false;
  return names.map((name) => folded(name).replace(/…$/, '')).some((name) => name === typed || name === `/${typed}`);
}

/** Some of what a search found, under a heading or under none. */
export interface FoundSection<T> {
  heading?: string;
  rows: T[];
}

/**
 * What a search found, as every surface lists it: the conversations over the actions, each under a heading. The actions
 * go first when one `isNamed` by what is typed, so "settings" and Enter still opens Settings. Without a conversation
 * they are all there is, and need no heading.
 */
export function foundSections<T>(conversations: T[], actions: T[], isActionNamed: boolean): FoundSection<T>[] {
  if (conversations.length === 0) return actions.length ? [{ rows: actions }] : [];
  const titled = { heading: 'Conversations', rows: conversations };
  if (actions.length === 0) return [titled];
  const others = { heading: 'Actions', rows: actions };
  return isActionNamed ? [others, titled] : [titled, others];
}
