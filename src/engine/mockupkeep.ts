import { stat } from 'node:fs/promises';
import type { Mockups } from '../mockup/mockups';
import type { Letter } from '../mockup/store';
import { resolvePath } from '../pathutil';
import { decide, type Rules } from '../settings';
import { targetPath, writeOwnerFile } from '../tools/edit';
import { writeAskReason } from '../tools/fs';
import { displayPath } from '../tools/sensitive';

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
 * Saves a version of a mockup as an HTML file, by write_file's rules, for the owner's Keep button. Fails closed, and
 * each refusal writes nothing: the path must be non-empty, NUL-free and short; writeAskReason must have nothing to say
 * about it (outside the folder, through a symlink out, git hooks and config, `.envrc`, `.husky/`, `.quail/`, a secret
 * location, or a path it can't resolve); no deny rule on write_file may cover it. An ask rule does not stop it: the
 * owner's click is the human answer an ask rule waits for. An existing file is reported, not replaced, unless the
 * owner confirmed (`overwrite`). The write is recorded for /undo, and the model is told in the next <context>.
 *
 * The version must exist: callers check it first (MockupBridge answers notFound); one missing here is refused.
 */
export async function keepMockup(o: {
  place: KeepPlace;
  set: string;
  letter: Letter;
  path: string;
  overwrite: boolean;
}): Promise<KeepOutcome> {
  const { place, set, letter, path } = o;
  const page = place.mockups?.html(set, letter);
  if (!page) return { refused: `There is no ${set} ${letter} to keep.` };
  if (path.trim() === '') return { refused: `Type a file name. ${AGAIN}` };
  if (path.includes('\0')) return { refused: `A file name can't contain a NUL character. ${AGAIN}` };
  if (path.length > MAX_KEEP_PATH) return { refused: `That path is longer than ${MAX_KEEP_PATH} characters. ${AGAIN}` };

  const { cwd } = place;
  const abs = resolvePath(cwd, path);
  const shown = displayPath(cwd, abs);
  const unsafe = writeAskReason(cwd, abs);
  if (unsafe) return { refused: `Keep saves only inside this conversation's folder: ${unsafe}. ${AGAIN}` };
  if (decide(place.settings.rules, 'write_file', { path: abs }, cwd) === 'deny')
    return { refused: `A deny rule in your permissions covers ${shown}. ${AGAIN}` };

  const target = targetPath(cwd, path);
  let existing: Awaited<ReturnType<typeof stat>> | undefined;
  try {
    existing = await stat(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      return { refused: `quail couldn't look at ${shown} (${(e as Error).message}). ${AGAIN}` };
  }
  if (existing?.isDirectory()) return { refused: `${shown} is a folder. Choose a file name.` };
  if (existing && !existing.isFile()) return { refused: `${shown} isn't a regular file. ${AGAIN}` };
  if (existing && !o.overwrite) return { exists: true, path: shown };

  try {
    await writeOwnerFile(place.history.conversation, target, Buffer.from(page.html, 'utf8'));
  } catch (e) {
    return { refused: `quail couldn't save ${shown} (${(e as Error).message}). ${AGAIN}` };
  }
  place.mockups?.ownerKept(set, letter, shown);
  return { kept: true, path: shown };
}
