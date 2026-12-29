import { basename, dirname, join } from 'node:path';
import { realTarget } from '../pathutil';
import { matchesName, WILDCARD } from './namedfiles';

/**
 * Where a path of a shell line leads through the links that `ln` makes earlier on the same line, which aren't on the
 * disk yet when the line is judged. Links that are there already are followed by realTarget.
 */

/** A link a line makes: its path, and where it leads, undefined when that can't be told. Both can hold wildcards. */
export interface MadeLink {
  at: string;
  to: string | undefined;
}

/** How many links one path is followed through. A path that needs more, such as one in a circle, can't be told. */
const MAX_STEPS = 40;

const names = (path: string): string[] => path.split('/').filter((name) => name && name !== '.');

/** Whether two paths, given by their names, could be the same one. `**` stands for any number of folders. */
function couldBeSame([a, ...restA]: string[], [b, ...restB]: string[]): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a === '**') return couldBeSame(restA, [b, ...restB]) || couldBeSame([a, ...restA], restB);
  if (b === '**') return couldBeSame([b, ...restB], [a, ...restA]);
  const matches = WILDCARD.test(b) ? matchesName(b, a) || matchesName(a, b) : matchesName(a, b);
  return matches && couldBeSame(restA, restB);
}

/** A path with the links in its folder followed, as far as it is written out. */
const inRealFolder = (path: string): string => join(realTarget(dirname(path)) ?? dirname(path), basename(path));

/**
 * The paths that `path`, absolute and possibly with wildcards, can lead to: itself, with each `..` taken from where the
 * links before it lead as the kernel does, and what it is through each of `links`. Undefined when it goes on below a link
 * whose target can't be told.
 */
export function pathsThrough(path: string, links: MadeLink[]): string[] | undefined {
  let steps = MAX_STEPS;
  const follow = (parts: string[]): string[] | undefined => {
    const found: string[] = [];
    let at = '/';
    for (const [i, name] of parts.entries()) {
      if (name === '..') {
        at = dirname(WILDCARD.test(at) ? at : (realTarget(at) ?? at));
        continue;
      }
      at = join(at, name);
      const spellings = [...new Set([at, inRealFolder(at)])].map(names);
      for (const link of links) {
        if (!spellings.some((spelling) => couldBeSame(spelling, names(link.at)))) continue;
        const isFolder = i < parts.length - 1;
        if (link.to === undefined && !isFolder) continue; // like a variable alone, it says nothing of a secret
        if (link.to === undefined || steps-- <= 0) return;
        const beyond = follow([...names(link.to), ...parts.slice(i + 1)]);
        if (!beyond) return;
        found.push(...beyond);
      }
    }
    return [...found, at];
  };
  return follow(names(path));
}
