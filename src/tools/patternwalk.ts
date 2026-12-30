import { type Dirent, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { oncePerLook, realTarget } from '../pathutil';
import { matchesName, nameMatcher, WILDCARD } from './namedfiles';
import { foldCase } from './sensitive';

/**
 * Where a path pattern of a shell line leads on the disk, walked part by part as the shell and the kernel do. Comparing
 * the pattern's text with a path can't tell: `link/*` says nothing of the folder behind the link, and `a?/../x` starts
 * from wherever the folder it matches really is.
 */

/** What the walk asks about the places it comes to. */
export interface WalkOptions {
  /** The folder the line runs in. */
  cwd: string;
  /** Whether a wildcard at the start of a name matches hidden ones too. */
  hidden: boolean;
  /** Why the walk may not come to `path`, which really is `real` (undefined when that can't be told), or undefined. */
  reasonFor: (path: string, real: string | undefined) => string | undefined;
  /** Whether that can hold for something right in this folder that is no link. */
  isNear: (folder: string) => boolean;
}

/** The real paths a pattern leads to, or why the line has to ask. */
export interface Walked {
  ends: string[];
  why?: string;
}

/** A link that `ln` makes on the line, so it isn't on the disk yet. */
interface MadeLink {
  /** The real folder it is in, which the line may still have to make. */
  folder: string;
  /** The same as the disk compares it, whatever the case, with a `/` at its end. */
  key: string;
  /** Its name, with a `*` for what can't be told. */
  name: string;
  /** Where it leads, worked out once: undefined when that can't be told. */
  target: () => Walked | undefined;
}

const folderKey = (folder: string): string => foldCase(folder === '/' ? folder : `${folder}/`);

/** A place the walk comes to: the real path, and how it was reached when that is a link (`isLost`: one leading nowhere). */
interface Reached {
  at: string;
  shown?: string;
  isLost?: boolean;
}

/** A place, and which part of the pattern comes next there. */
interface Place extends Reached {
  i: number;
}

interface Followed {
  places: Reached[];
  why?: string;
}

/** One thing in a folder. `made` is set for a link of the line. */
interface Entry {
  name: string;
  isLink: boolean;
  isFile: boolean;
  made?: MadeLink;
}

/**
 * How much one look at a line may do, counted in names compared with a part of a pattern: about 0.15 s. Opening a folder
 * or following a link counts as FOLDER_COST of them, each thing in a folder as ENTRY_COST when it is opened, and coming
 * to a place or looking for one name as PLACE_COST. It is enough for a `**` in a project of some 3,000 folders,
 * node_modules included.
 */
const MAX_WORK = 750_000;
const FOLDER_COST = 100;
const PLACE_COST = 20;
const ENTRY_COST = 5;
/** What each line has at least, so that one before it doesn't leave it without. */
const LEAST_WORK = MAX_WORK / 10;
/**
 * What a line has besides, for patterns that find the limit used up by one before them. Each takes SHARE of what is
 * still there, so a line of hundreds stays within it.
 */
const SPARE_WORK = MAX_WORK / 5;
const SHARE = 1 / 75;
/** What each place that comes first may take of that past the limit: about what a small folder needs. */
const FIRST_WORK = 200;
const TOO_MUCH = 'has a wildcard that matches more files and folders than quail looks through';
const IN_CIRCLES = "goes through links that quail can't follow";
/** How many links made on the line may lead to each other. */
const MAX_DEPTH = 40;

const partsOf = (pattern: string): string[] => pattern.split('/').filter((part) => part && part !== '.');
const isMissing = (e: unknown) =>
  ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'].includes((e as { code?: string }).code ?? '');

/** What is in a folder: nothing when it isn't there, undefined when it can't be read. */
const listed = (folder: string, work: { left: number }): Dirent[] | undefined =>
  oncePerLook(`listed ${folder}`, () => {
    work.left -= FOLDER_COST;
    try {
      const found = readdirSync(folder, { withFileTypes: true });
      work.left -= ENTRY_COST * found.length;
      return found;
    } catch (e) {
      return isMissing(e) ? [] : undefined;
    }
  });

/** Walks the patterns of one line. Links the line makes are added first, in their order. */
export class PatternWalk {
  private links: MadeLink[] = [];
  private depth = 0;
  /** What is left of MAX_WORK, for all lines judged in the same look: a saved conversation can have hundreds. */
  private work = oncePerLook('walk', () => ({ left: MAX_WORK }));
  private spare = SPARE_WORK;

  constructor(private o: WalkOptions) {
    this.work.left = Math.max(this.work.left, LEAST_WORK);
  }

  get hasLinks(): boolean {
    return this.links.length > 0;
  }

  /** `ln TARGET PLACE`: the link is `place`, or in the folder of that name. A target of undefined can't be told. */
  addLink(target: string | undefined, place: string, isSymbolic: boolean): void {
    const name = basename(target ?? '*');
    const folders = this.foldersOf(dirname(place));
    const inside = this.walk(place).ends.map((folder) => ({ folder, name }));
    const itself = folders.map((folder) => ({ folder, name: basename(place) }));
    // A folder that the line makes first isn't there yet, so without one either can be meant.
    const unseen = inside.length ? [] : folders.map((folder) => ({ folder: join(folder, basename(place)), name }));
    for (const at of [...inside, ...itself, ...unseen]) {
      let walked: Walked | undefined;
      const from = isSymbolic ? at.folder : this.o.cwd;
      if (target !== undefined && resolve(from, target) === join(at.folder, at.name)) continue; // it opens nothing
      this.links.push({
        ...at,
        key: folderKey(at.folder),
        target: () => {
          walked ??= target === undefined ? undefined : this.walk(target, from);
          return walked;
        },
      });
    }
  }

  /** Where each link made on the line leads, but for those that can't be told: only reading through one of them asks. */
  madeTargets(): Walked[] {
    return this.links.flatMap((link) => link.target() ?? []).filter(({ why }) => why !== IN_CIRCLES);
  }

  /** The real folders a path leads to, or where it will be when the line still has to make it. */
  private foldersOf(path: string): string[] {
    const { ends } = this.walk(path);
    if (ends.length) return ends;
    const at = path.startsWith('/') ? path : join(this.o.cwd, path);
    return [realTarget(at) ?? at];
  }

  /**
   * What `pattern` matches from `from`, or why the line asks: a match is a secret, or the walk can't go on. Folders on
   * the way don't count, since only what is matched is read.
   */
  walk(pattern: string, from = this.o.cwd): Walked {
    if (this.depth >= MAX_DEPTH) return { ends: [], why: IN_CIRCLES };
    const share = this.spare * SHARE;
    // A line that makes links needs none: past the limit it asks.
    if (this.work.left < share && !this.hasLinks) {
      this.work.left = share;
      this.spare -= share;
    }
    this.depth++;
    try {
      return this.walkParts(partsOf(pattern), pattern.startsWith('/') ? '/' : (realTarget(from) ?? from));
    } finally {
      this.depth--;
    }
  }

  private walkParts(parts: string[], start: string): Walked {
    const ends = new Set<string>();
    const seen = parts.map(() => new Set<string>());
    // Level by level, but first what can come to a secret soon, so that the limit doesn't end the walk before it: links,
    // what is in a folder near a secret, ways up and matches.
    const next: Place[] = [{ at: start, i: 0 }];
    const first: Place[] = [];
    const firstWild = parts.findIndex((part) => WILDCARD.test(part));
    let startsNear: boolean | undefined; // whether the folder that the wildcards start from is near a secret
    for (let n = 0; first.length || n < next.length; ) {
      const comesFirst = first.length > 0;
      const { at, i, shown, isLost } = first.pop() ?? next[n++];
      if (i === parts.length) {
        const why = ends.has(at) ? undefined : this.o.reasonFor(shown ?? at, isLost ? undefined : at);
        if (why) return { ends: [], why };
        ends.add(at);
        continue;
      }
      if (seen[i].has(at)) continue;
      seen[i].add(at);
      const isNear = this.o.isNear(at);
      if (i === firstWild) startsNear ??= isNear;
      this.work.left -= PLACE_COST;
      // The folder the wildcards start from is always looked for: whether this asks depends on it.
      if (this.work.left <= 0 && i >= firstWild) {
        if (startsNear || this.hasLinks) return { ends: [], why: TOO_MUCH };
        if (!comesFirst || this.spare < FIRST_WORK) return { ends: [...ends] };
        this.spare -= FIRST_WORK;
        this.work.left = FIRST_WORK;
      }
      const part = parts[i];
      if (part === '..') {
        first.push({ at: dirname(at), i: i + 1 });
        continue;
      }
      const isDeep = part === '**';
      const isLast = i === parts.length - 1;
      const entries = this.entriesFor(at, part);
      if (typeof entries === 'string') return { ends: [], why: entries };
      for (const entry of entries) {
        if (entry.isFile && !isLast) continue;
        const led = this.follow(at, entry, isLast);
        if (led.why) return { ends: [], why: led.why };
        // Of thousands of plain files in a folder away from every secret, none needs a look of its own.
        const isPlain = isLast && !entry.isLink && !isNear && !entry.name.toLowerCase().startsWith('.env');
        for (const place of led.places) {
          const isSoon = entry.isLink || isNear;
          if (isPlain) ends.add(place.at);
          else (isSoon || isLast || parts[i + 1] === '..' ? first : next).push({ ...place, i: i + 1 });
          if (isDeep && !entry.isFile) (isSoon ? first : next).push({ ...place, i });
        }
      }
      if (isDeep) first.push({ at, i: i + 1 }); // in the same folder, which is listed by now
    }
    return { ends: [...ends] };
  }

  /** The entries of a folder that a part of the pattern names, or why that can't be told. */
  private entriesFor(folder: string, part: string): Entry[] | string {
    this.work.left -= 3 * this.links.length;
    const made = this.madeIn(folder);
    if (!WILDCARD.test(part))
      return [...made.filter(({ name }) => matchesName(name, part)), ...this.named(folder, part)];
    const found = listed(folder, this.work);
    if (!found) return `goes through ${folder}, which quail can't read`;
    this.work.left -= found.length * part.length;
    const matches = nameMatcher(part);
    const isOpen = this.o.hidden || !WILDCARD.test(part[0]);
    // `q[1]` is also the name itself, when its brackets are quoted.
    const isNamed = (name: string) => name === part || ((isOpen || !name.startsWith('.')) && matches(name));
    return [
      ...made.filter(({ name }) => isNamed(name) || matchesName(name, part)),
      ...found
        .filter(({ name }) => isNamed(name))
        .map((e) => ({ name: e.name, isLink: e.isSymbolicLink(), isFile: e.isFile() })),
    ];
  }

  /** The entry of exactly this name. */
  private named(folder: string, name: string): Entry[] {
    this.work.left -= PLACE_COST;
    try {
      const found = lstatSync(join(folder, name));
      return [{ name, isLink: found.isSymbolicLink(), isFile: found.isFile() }];
    } catch (e) {
      // One that can't be looked at may be anything, so it is followed, and realTarget says what that comes to.
      return isMissing(e) ? [] : [{ name, isLink: true, isFile: false }];
    }
  }

  /** The links the line makes in a folder, and the folders on the way to those further down. */
  private madeIn(folder: string): Entry[] {
    const here = folderKey(folder);
    const below = this.links.filter(({ key }) => key.startsWith(here));
    return below.map((made) => {
      if (made.key === here) return { name: made.name, isLink: true, isFile: false, made };
      return { name: made.folder.split('/')[here.split('/').length - 1], isLink: false, isFile: false };
    });
  }

  /** Where an entry really is, or why the line asks. */
  private follow(folder: string, { name, isLink, made }: Entry, isLast: boolean): Followed {
    const path = join(folder, name);
    if (made) {
      const led = made.target();
      if (led) return { places: led.ends.map((at) => ({ at })), why: led.why };
      // Alone, a link quail can't tell says no more of a secret than a variable does.
      return { places: [], why: isLast ? undefined : `goes through ${name}, a link that can lead anywhere` };
    }
    if (!isLink) return { places: [{ at: path }] };
    this.work.left -= FOLDER_COST;
    const real = realTarget(path);
    return { places: [{ at: real ?? path, shown: path, isLost: real === undefined }] };
  }
}
