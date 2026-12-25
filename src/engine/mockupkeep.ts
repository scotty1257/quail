import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { relative, sep } from 'node:path';
import type { Mockups } from '../mockup/mockups';
import type { Letter } from '../mockup/store';
import { realRoot, realTarget, resolvePath, within } from '../pathutil';
import { decide, type Rules } from '../settings';
import { SavedMeanwhile, writeOwnerFile } from '../tools/edit';
import { writeAskReason } from '../tools/fs';
import { displayPath, foldCase } from '../tools/sensitive';

/** What Keep did: saved the file, found one there already (the owner confirms before overwrite), or refused. */
export type KeepOutcome =
  | { kept: true; path: string }
  | { exists: true; path: string }
  /** Words for the owner; nothing was written. */
  | { refused: string };

/** The parts of a Session Keep reads; a Session is one. */
export interface KeepPlace {
  /** The session's working folder: Keep saves only inside it, in chat mode as in code mode. */
  cwd: string;
  settings: { rules: Rules };
  /** /undo in this conversation reverts the keep. */
  history: { conversation: string };
  mockups?: Mockups;
}

/** The longest path Keep takes, as the protocol's schema says. */
const MAX_KEEP_PATH = 500;

const AGAIN = 'Choose another path.';

/**
 * Why Keep won't write `real` when the session's folder is the home folder (a chat with no project), or undefined.
 * There, a dot folder holds tools' settings and scripts (`.local/bin`, `.config`, `.zshrc`), `Library` holds what
 * macOS and apps load, and `bin` is often on PATH: places where a page saved by mistake could run later. A mockup
 * has no business in any of them.
 */
function homeFolderReason(root: string, real: string): string | undefined {
  if (root !== realRoot(homedir())) return undefined;
  const first = relative(root, real).split(sep)[0] ?? '';
  const folded = foldCase(first);
  if (first.startsWith('.') || folded === 'library' || folded === 'bin')
    return `in the home folder, ${first} holds settings and programs, not pages`;
}

/**
 * Saves a version of a mockup as an HTML file, by write_file's rules, for the owner's Keep button. Fails closed, and
 * each refusal writes nothing: the path must be non-empty, NUL-free and short; writeAskReason must have nothing to say
 * about it (outside the folder, through a symlink out, git hooks and config, launch agents, `.envrc`, `.husky/`,
 * `.quail/`, a secret location, or a path it can't resolve); in the home folder it must not go into a dot folder,
 * `Library` or `bin` (homeFolderReason); no deny rule on write_file may cover it. An ask rule does not stop it: the
 * owner's click is the human answer an ask rule waits for. An existing file is reported, not replaced, unless the
 * owner confirmed (`overwrite`) and it is still the file they were asked about: `asked` holds what each reported file
 * was, by its real path. The write is recorded for /undo, and the model is told in the next <context>.
 *
 * The real target is worked out once; every check is made on it and the write goes to it (writeOwnerFile, which also
 * refuses a folder on the way that changed since).
 *
 * The version must exist: callers check it first (MockupBridge answers notFound); one missing here is refused.
 */
export async function keepMockup(o: {
  place: KeepPlace;
  set: string;
  letter: Letter;
  path: string;
  overwrite: boolean;
  asked: Map<string, string>;
}): Promise<KeepOutcome> {
  const { place, set, letter, path, asked } = o;
  const page = place.mockups?.html(set, letter);
  if (!page) return { refused: `There is no ${set} ${letter} to keep.` };
  if (path.trim() === '') return { refused: `Type a file name. ${AGAIN}` };
  if (path.includes('\0')) return { refused: `A file name can't contain a NUL character. ${AGAIN}` };
  if (path.length > MAX_KEEP_PATH) return { refused: `That path is longer than ${MAX_KEEP_PATH} characters. ${AGAIN}` };

  const { cwd } = place;
  const abs = resolvePath(cwd, path);
  const shown = displayPath(cwd, abs);
  const real = realTarget(abs);
  const root = realRoot(cwd);
  const unsafe = writeAskReason(cwd, abs);
  if (real === undefined || !within(root, real))
    return { refused: `Keep saves only inside this conversation's folder: ${unsafe ?? shown}. ${AGAIN}` };
  const reason = unsafe ?? homeFolderReason(root, real);
  if (reason) return { refused: `Keep won't save there: ${reason}. ${AGAIN}` };
  if (decide(place.settings.rules, 'write_file', { path: abs }, cwd) === 'deny')
    return { refused: `A deny rule in your permissions covers ${shown}. ${AGAIN}` };

  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(real);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      return { refused: `quail couldn't look at ${shown} (${(e as Error).message}). ${AGAIN}` };
  }
  if (existing?.isDirectory()) return { refused: `${shown} is a folder. Choose a file name.` };
  if (existing && !existing.isFile()) return { refused: `${shown} isn't a regular file. ${AGAIN}` };

  const replaces = o.overwrite ? asked.get(real) : undefined;
  asked.delete(real);
  let written: Awaited<ReturnType<typeof writeOwnerFile>>;
  try {
    written = await writeOwnerFile(place.history.conversation, real, Buffer.from(page.html, 'utf8'), { replaces });
  } catch (e) {
    if (e instanceof SavedMeanwhile) return { refused: `${e.message}. Press Save to try again.` };
    return { refused: `quail couldn't save ${shown} (${(e as Error).message}). ${AGAIN}` };
  }
  if ('exists' in written) {
    if (written.exists) asked.set(real, written.exists);
    return { exists: true, path: shown };
  }
  place.mockups?.ownerKept(set, letter, shown);
  return { kept: true, path: shown };
}
