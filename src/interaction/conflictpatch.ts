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
function conflictNotes({ now, restored, gone }: Conflict): string[] {
  const notes: string[] = [];
  if (gone) {
    const older = restored.kind === 'missing' ? '' : ', and an older one would come back';
    notes.push(`deleted since; this is the only copy left${older}`);
  } else if (now.kind === 'missing') notes.push('deleted since; this puts it back');
  else if (now.kind === 'directory') notes.push('a directory now; this replaces it');
  else if (now.kind === 'symlink') notes.push(`a symlink now (→ ${now.target}); this replaces the link`);
  else if (now.kind === 'other') notes.push('no longer a regular file; this replaces it');
  if (restored.kind === 'missing' && now.kind !== 'missing' && !gone) notes.push('would be deleted');
  else if (restored.kind === 'directory') notes.push('would become a directory');
  else if (restored.kind === 'symlink') notes.push(`would become a symlink (→ ${restored.target})`);
  const large = [now, restored].find(tooLarge);
  if (large) notes.push(`too large to diff (${megabytes(large)} MB)`);
  else if ([now, restored].some((s) => s.kind === 'file' && isBinary(s.bytes))) notes.push('binary file changed');
  return notes;
}

/**
 * What going back would do to these files, for the question's title: "overwrite 2 files that may hold changes of
 * yours and delete 1 file that may be yours". "May", since quail also asks where it can't tell whose a file is.
 */
export function conflictEffects(conflicts: Conflict[]): string {
  const files = (cs: Conflict[], kind = '') => `${cs.length} ${kind}${cs.length === 1 ? 'file' : 'files'}`;
  const lost = conflicts.filter((c) => c.gone);
  const back = conflicts.filter((c) => c.now.kind === 'missing');
  const standing = conflicts.filter((c) => !c.gone && c.now.kind !== 'missing');
  const deleted = standing.filter((c) => c.restored.kind === 'missing');
  const overwritten = standing.filter((c) => c.restored.kind !== 'missing');
  const effects: string[] = [];
  if (overwritten.length) effects.push(`overwrite ${files(overwritten)} that may hold changes of yours`);
  if (deleted.length) effects.push(`delete ${files(deleted)} that may be yours`);
  if (lost.length) effects.push(`lose ${files(lost, 'deleted ')} that may be yours`);
  if (back.length) effects.push(`put back ${files(back)} deleted since`);
  return effects.length < 2 ? effects.join('') : `${effects.slice(0, -1).join(', ')} and ${effects.at(-1)}`;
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
