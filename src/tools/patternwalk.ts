import { type Dirent, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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

/** One thing in a folder. `made` is set for a link of the line. */
interface Entry {
  name: string;
  isLink: boolean;
  isFile: boolean;
  made?: MadeLink;
}

/**
 * How much one look at a line may do, counted in names compared with a part of a pattern: about 0.2 s. Opening a folder
 * or following a link counts as FOLDER_COST of them, each thing in a folder as ENTRY_COST when it is opened, and coming
 * to a place or looking for one name as PLACE_COST. It is enough for a `**` in a project of some 4,000 folders,
 * node_modules included.
 */
const MAX_WORK = 1_000_000;
const FOLDER_COST = 100;
const PLACE_COST = 20;
const ENTRY_COST = 5;
const TOO_MUCH = 'has a wildcard that matches more files and folders than quail looks through';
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
  /** What is left of MAX_WORK, for all lines judged in the same look. */
  private work = oncePerLook('walk', () => ({ left: MAX_WORK }));

  constructor(private o: WalkOptions) {}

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
      if (target !== undefined && join(from, target) === join(at.folder, at.name)) continue; // it opens nothing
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

  /** The real folders a path leads to, or where it will be when the line still has to make it. */
  private foldersOf(path: string): string[] {
    const { ends } = this.walk(path);
    if (ends.length) return ends;
    const at = path.startsWith('/') ? path : join(this.o.cwd, path);
    return [realTarget(at) ?? at];
  }

  /** Where `pattern` leads from `from`, or why the line asks: the walk comes to a secret, or can't go on. */
  walk(pattern: string, from = this.o.cwd): Walked {
    if (this.depth >= MAX_DEPTH) return { ends: [], why: "goes through links that quail can't follow" };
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
    const next = [{ at: start, i: 0 }];
    for (let place = next.pop(); place; place = next.pop()) {
      const { at, i } = place;
      if (i === parts.length) {
        ends.add(at);
        continue;
      }
      if (seen[i].has(at)) continue;
      seen[i].add(at);
      this.work.left -= PLACE_COST;
      if (this.work.left <= 0) return { ends: [], why: TOO_MUCH };
      const part = parts[i];
      if (part === '..') {
        next.push({ at: dirname(at), i: i + 1 });
        continue;
      }
      const isDeep = part === '**';
      if (isDeep) next.push({ at, i: i + 1 });
      const entries = this.entriesFor(at, part);
      if (typeof entries === 'string') return { ends: [], why: entries };
      const isLast = i === parts.length - 1;
      const isNear = this.o.isNear(at);
      for (const entry of entries) {
        if (entry.isFile && !isLast) continue;
        const led = this.follow(at, entry, isLast, isNear);
        if (led.why) return led;
        for (const end of led.ends) {
          next.push({ at: end, i: i + 1 });
          if (isDeep && !entry.isFile) next.push({ at: end, i });
        }
      }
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
    if (this.work.left <= 0) return TOO_MUCH;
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
  private follow(folder: string, { name, isLink, made }: Entry, isLast: boolean, isNear: boolean): Walked {
    const path = join(folder, name);
    if (made) {
      const led = made.target();
      // Alone, a link quail can't tell says no more of a secret than a variable does.
      if (!led) return isLast ? { ends: [] } : { ends: [], why: `goes through ${name}, a link that can lead anywhere` };
      return led;
    }
    if (!isLink) {
      const why = isNear || name.toLowerCase().startsWith('.env') ? this.o.reasonFor(path, path) : undefined;
      return { ends: [path], why };
    }
    this.work.left -= FOLDER_COST;
    const real = realTarget(path);
    return { ends: [real ?? path], why: this.o.reasonFor(path, real) };
  }
}
