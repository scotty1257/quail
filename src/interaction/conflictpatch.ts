import { createTwoFilesPatch } from 'diff';
import { type Conflict, type FileSide, isBinary, MAX_DIFF_BYTES } from '../git/fileside';

/** A side as diffable text: '' for a missing file, undefined when it isn't text. */
function textOf(side: FileSide): string | undefined {
  if (side.kind === 'missing') return '';
  if (side.kind === 'file' && !tooLarge(side) && !isBinary(side.bytes)) return side.bytes.toString('utf8');
  return undefined;
}

/** A side over the diff limit: one never read (`large`), or a file /undo holds in memory anyway. */
const tooLarge = (side: FileSide) =>
  side.kind === 'large' || (side.kind === 'file' && side.bytes.length > MAX_DIFF_BYTES);

/** A side's size in MB for the "too large" note. */
const megabytes = (side: FileSide) =>
  Math.round((side.kind === 'large' ? side.size : side.kind === 'file' ? side.bytes.length : 0) / 1024 / 1024);

/** What happened to a path, in words, when a diff of its lines doesn't say it. */
function conflictNotes({ now, restored }: Conflict): string[] {
  const notes: string[] = [];
  if (now.kind === 'missing') notes.push('deleted since; this puts it back');
  else if (now.kind === 'directory') notes.push('a directory now; this replaces it');
  else if (now.kind === 'symlink') notes.push(`a symlink now (→ ${now.target}); this replaces the link`);
  else if (now.kind === 'other') notes.push('no longer a regular file; this replaces it');
  if (restored.kind === 'missing' && now.kind !== 'missing') notes.push('would be deleted');
  else if (restored.kind === 'directory') notes.push('would become a directory');
  else if (restored.kind === 'symlink') notes.push(`would become a symlink (→ ${restored.target})`);
  const large = [now, restored].find(tooLarge);
  if (large) notes.push(`too large to diff (${megabytes(large)} MB)`);
  else if ([now, restored].some((s) => s.kind === 'file' && isBinary(s.bytes))) notes.push('binary file changed');
  return notes;
}

/**
 * One conflict as a git-style patch from what is on disk now to what would be written: removed lines are the ones
 * the user would lose. Binary files, links and folders get a line saying what changed instead of a diff.
 */
export function conflictPatch(c: Conflict): string {
  const head = `diff --git a/${c.path} b/${c.path}`;
  const notes = conflictNotes(c).map((n) => `  ${n}`);
  const before = textOf(c.now);
  const after = textOf(c.restored);
  if (before === undefined || after === undefined) return [head, ...notes].join('\n');
  const patch = createTwoFilesPatch(`a/${c.path}`, `b/${c.path}`, before, after, '', '', { context: 3 });
  const body = patch.split('\n').filter((l) => !l.startsWith('====='));
  return [head, ...notes, ...body].join('\n').trimEnd();
}
