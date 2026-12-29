/**
 * The Projects page's own logic, kept out of React so tests can call it: the cards made of what the list and the
 * engine say, their order, and which of them a search and a mode leave.
 */
import type { EggLook } from '../../src/art/egglook';
import type { ProjectGlance, ProjectRow, SessionRow } from '../../src/engine/protocol/results';
import { folded } from '../../src/store/match';
import { nameInOneLine } from '../../src/util/text';
import type { RecentFolder } from './desktop';
import type { Mode } from './pickers';
import { isUnread, type SavedView } from './saved';
import { searchWords, sessionName, shortDay, timeOfDay } from './sessions';
import { homeOf, tildePath } from './terminal/attach';
import { folderName, type Request } from './views/page';

/** One card of the page: a folder opened in the app, or a repository cloned on the server. */
export interface Project {
  /** What it is known by, and what its automatic egg is drawn from: the folder's path in the app, the clone's name on the web. */
  key: string;
  name: string;
  path: string;
  /** What New conversation starts in it: the tag on the card. */
  mode: Mode;
  /** When it was last used, in ms since the epoch; 0 when nothing says. */
  used: number;
  pinnedAt?: number;
  /** The egg its owner chose. */
  egg?: EggLook;
  /** Absent outside a repository, and while git has not said or could not. */
  git?: ProjectGlance['git'];
  /** How many conversations it has; its newest three are `conversations`, or those a search found in it. */
  total: number;
  conversations: SessionRow[];
  /** The engine has said what is in it; until then the card stands with room for that. */
  loaded: boolean;
}

/** How many conversations a card shows. */
export const CARD_CONVERSATIONS = 3;

/** What the engine's glance says of a project, on its card. */
const glanced = (glance: ProjectGlance | undefined): Pick<Project, 'git' | 'total' | 'conversations' | 'loaded'> => ({
  git: glance?.git,
  total: glance?.total ?? 0,
  conversations: (glance?.conversations ?? []).slice(0, CARD_CONVERSATIONS),
  loaded: glance !== undefined,
});

/** The card of a folder in the app's recent list, in the mode it was last opened in. */
export function folderProject(folder: RecentFolder, glance?: ProjectGlance): Project {
  const { path, mode, openedAt: used, pinnedAt, egg } = folder;
  return { key: path, name: folderName(path), path, mode, used, pinnedAt, egg, ...glanced(glance) };
}

/** The card of a clone on the server: the list says when it was last used, and in which mode. */
export function clonedProject(row: ProjectRow, glance?: ProjectGlance): Project {
  const { name, path, pinnedAt, egg, used = 0, mode = 'code' } = row;
  return { key: name, name, path, mode, used, pinnedAt, egg, ...glanced(glance) };
}

const newestFirst = (a: SessionRow, b: SessionRow) => b.updated - a.updated;

/** The cards in the page's order: the pinned ones, latest pin first, then the last used first. */
export function orderedProjects(list: readonly Project[]): Project[] {
  return [...list].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.used - a.used);
}

/** What a search of the projects finds one by, besides its conversations: what its card says of it. */
function ownWords({ key, name, git }: Project): string {
  return folded([name, tildePath(key, homeOf(key)), git?.branch ?? ''].join('\n'));
}

/** Whether `text` holds every one of the words. */
const holds = (text: string, words: readonly string[]) => words.every((word) => text.includes(word));

/**
 * The cards a search and a mode leave, in the order they came. The query's words find a project by its name, its path
 * or its branch, and then its card shows what it always does; or by the title of a conversation in it, and then it
 * shows the ones that match. The titles come from the cards themselves at once, and from every saved conversation once
 * the engine has searched them (`titles`), however old. A path pasted whole is looked for as the cards write it.
 */
export function foundProjects(
  list: readonly Project[],
  o: { query: string; mode?: Mode; titles?: readonly SessionRow[] },
): Project[] {
  const inMode = o.mode ? list.filter((p) => p.mode === o.mode) : [...list];
  const words = searchWords(tildePath(o.query.trim(), homeOf(o.query.trim())));
  if (words.length === 0) return inMode;
  return inMode.flatMap((project) => {
    if (holds(ownWords(project), words)) return [project];
    const conversations = foundIn(project, words, o.titles ?? []);
    return conversations.length > 0 ? [{ ...project, conversations }] : [];
  });
}

/** The latest conversations in the project whose titles hold the words, the engine's finds among them. */
function foundIn(project: Project, words: readonly string[], titles: readonly SessionRow[]): SessionRow[] {
  const shown = project.conversations.filter((s) => holds(folded(sessionName(s)), words));
  // A folder reached through a link: the engine finds its conversations by the folder it really is, which they carry.
  const paths = new Set([project.path, ...project.conversations.map((s) => s.cwd)]);
  const found = titles.filter((s) => paths.has(s.cwd));
  const each = new Map([...shown, ...found].map((s) => [s.id, s]));
  return [...each.values()].sort(newestFirst).slice(0, CARD_CONVERSATIONS);
}

/** The rows whose titles hold every word of `query`. */
export const titlesHolding = (rows: readonly SessionRow[], query: string): SessionRow[] => {
  const words = searchWords(query);
  return rows.filter((s) => holds(folded(sessionName(s)), words));
};

/** The saved conversations as they were read once. */
type Reading = Pick<SavedView, 'rows' | 'edits'>;

/**
 * Whether the saved conversations as they are read `now` say what they did not `before`: one was saved, renamed, pinned
 * or deleted. A save makes a conversation the newest; its title may come later, when another is. A list that was only
 * read again is no news, nor is one that reaches further back.
 */
export function isSavedNews(before: Reading, now: Reading): boolean {
  if (!before.rows || !now.rows) return false;
  if (before.edits !== now.edits) return true;
  const [was, is] = [before.rows, now.rows].map((rows) => [...rows].sort(newestFirst)[0]);
  if (was?.id !== is?.id || was?.updated !== is?.updated) return true;
  const titles = new Map(before.rows.map((s) => [s.id, s.title]));
  return now.rows.some((s) => titles.has(s.id) && titles.get(s.id) !== s.title);
}

/** A conversation's title as a card writes it: on one line, as it was typed, since others' words may be in it. */
export const cardTitle = (session: SessionRow): string => nameInOneLine(sessionName(session));

/** When a conversation was last active, as briefly as a card has room for: the time today, else the day. */
export const cardWhen = (updated: number, now: number): string => shortDay(updated, now) || timeOfDay(updated);

/** What the engine says of the projects on the page. */
export interface Glances {
  /** By the folder's path; a project that is not in it has not been looked at yet. */
  of: ReadonlyMap<string, ProjectGlance>;
  /** An engine older than this page: it says nothing of a project and keeps no pin of one. */
  isOlder: boolean;
}

/** The most folders one projects.glance may ask about. */
const GLANCED_AT_ONCE = 100;

/** The connections whose engine could not read a glance: it closes one that keeps sending what it can't read. */
const OLDER = new WeakSet<Request>();

/** Asks the engine what is in each of these folders. An engine from before protocol 1.32 is asked once. */
export async function readGlances(request: Request, paths: readonly string[]): Promise<Glances> {
  const of = new Map<string, ProjectGlance>();
  try {
    for (let from = 0; from < paths.length && !OLDER.has(request); from += GLANCED_AT_ONCE) {
      const asked = paths.slice(from, from + GLANCED_AT_ONCE);
      const { projects } = await request('projects.glance', { paths: asked });
      for (const [i, glance] of projects.entries()) of.set(asked[i], glance);
    }
  } catch (e) {
    if (!isUnread(e)) throw e;
    OLDER.add(request);
  }
  return { of, isOlder: OLDER.has(request) };
}
