import { isAbsolute, relative } from 'node:path';
import { compactNotice } from '../../agent/compaction';
import { isHarnessMessage, stripContext } from '../../attachments';
import { type Checkpoint, type Checkpoints, RestoreError, rewindReport, untouchedLines } from '../../checkpoints';
import { isProjectMode } from '../../config';
import { type Conflict, sameConflicts } from '../../fileside';
import { runShell } from '../../settings';
import { type UndoConflict, undoLast, undoOverwrite } from '../../tools/edit';
import { ago, tildify } from '../../util/format';
import { displayText } from '../../util/text';
import { conflictPatch } from '../conflictpatch';
import type { CommandContext } from './host';

export async function cmdCompact(ctx: CommandContext) {
  const { host } = ctx;
  await host.working('compacting', async () => {
    try {
      const { text, tone } = compactNotice(await host.session().compact());
      host.notice(text, tone);
    } catch (e) {
      host.notice((e as Error).message, 'error');
    }
  });
}

export async function cmdUndo(ctx: CommandContext) {
  const { notice } = ctx.host;
  try {
    const r = await undoLast();
    if (!r) notice('Nothing to undo', 'info');
    else if (r.ok) await undone(ctx, r.path);
    else if (r.conflict) await askUndoOverwrite(ctx, r.conflict);
    else notice(`Didn't undo ${tildify(r.path)}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

/**
 * Report a revert. That one file changed on quail's say-so, so a later /rewind needn't ask about it; only its path
 * is settled, so edits made elsewhere since the turn still get asked about.
 */
async function undone(ctx: CommandContext, path: string) {
  await ctx.host.session().checkpoints?.settlePath(path);
  ctx.host.notice(`Reverted last change to ${tildify(path)}`, 'ok');
}

/** The file changed after quail's edit: show what undoing would lose, and undo only if the user says overwrite. */
async function askUndoOverwrite(ctx: CommandContext, conflict: UndoConflict) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  const shown = relative(s.cwd, conflict.path);
  const path = shown.startsWith('..') || isAbsolute(shown) ? tildify(conflict.path) : shown;
  const choice = await host.confirm({
    title: `${path} changed after quail's edit, so /undo would overwrite those changes`,
    patch: conflictPatch({ ...conflict, path }),
    choices: [
      { label: 'Cancel — leave the file as it is', value: 'cancel' },
      { label: 'Overwrite — undo anyway, losing the changes shown', value: 'overwrite' },
    ],
  });
  if (choice !== 'overwrite')
    return notice(`Left ${path} as it is. /undo again goes on to the change before it, if there is one.`, 'info');
  try {
    const r = await undoOverwrite(conflict);
    if (r.ok) await undone(ctx, r.path);
    else notice(`Didn't undo ${path}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

export async function cmdDiff(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const cps = s.checkpoints;
  const which = arg === 'turn' || arg === 'git' ? arg : 'session';
  const cp = which === 'turn' ? cps?.list.at(-1) : cps?.list[0];
  let patch: string;
  let what: string;
  try {
    if (which !== 'git' && cps && cp) {
      patch = await cps.diffSince(cp);
      what = which === 'turn' ? `since the start of “${cp.label}”` : 'this session';
    } else {
      const r = await runShell('git diff --no-color --no-ext-diff --find-renames HEAD', {
        cwd: s.cwd,
        timeoutSec: 20,
      });
      if (r.code !== 0)
        return notice(
          which === 'git'
            ? 'Not a git repository (or no commits yet)'
            : 'Nothing to compare against: no checkpoints yet and this is not a git repository',
          'info',
        );
      patch = r.stdout;
      what = 'in the working tree (vs. HEAD; new untracked files are not shown)';
    }
  } catch (e) {
    return notice(`Couldn't get the diff: ${(e as Error).message}`, 'error');
  }
  if (!patch.trim()) return notice(`No changes ${what}`, 'info');
  notice(`Changes ${what}`, 'info');
  host.diff(patch);
}

export async function cmdRetry(ctx: CommandContext) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  // The last message you typed (not a !shell run), and the turn it started.
  const at = s.messages.findLastIndex(
    (m) => m.role === 'user' && !m.content.startsWith('<user_shell') && !isHarnessMessage(m.content),
  );
  if (at < 0) return notice('Nothing to retry yet', 'info');
  const last = s.messages[at];
  const text = stripContext(last.content);
  const images = (last as { images?: string[] }).images;
  const cp = s.checkpoints?.list.findLast((c) => c.messageCount === s.position(at));
  let changed: string[] = [];
  let left: string[] = [];
  if (cp) {
    try {
      // /retry has no dialog: changes made outside quail since are never overwritten here; /rewind asks about them.
      const { conflicts } = await s.checkpoints!.planRestore(cp);
      if (conflicts.length)
        return notice(
          `Didn't retry: ${plural(conflicts.length, 'file')} changed outside quail during or since the turn (${conflicts.slice(0, 5).map(displayText).join(', ')}${conflicts.length > 5 ? ', …' : ''}), and retrying would overwrite them. /rewind shows what would be lost and can keep them.`,
          'warn',
        );
      const done = await s.checkpoints!.restore(cp);
      changed = done.changed;
      left = untouchedLines(done.untouched, '/retry');
    } catch (e) {
      return notice(`Retry failed: couldn't restore files — ${(e as Error).message}`, 'error');
    }
  }
  s.truncate(at);
  s.lastPromptTokens = 0;
  s.save();
  await host.resetTranscript();
  notice(
    `Retrying${changed.length ? ` — restored ${changed.length} file${changed.length === 1 ? '' : 's'} first` : ''}`,
    'info',
  );
  // A nested repository's files were not restored: the retry starts from them as they are, and the owner should know.
  if (left.length) notice(left.join(' '), 'warn');
  // Through the normal path, so @file mentions are attached again; pasted images ride along as they were.
  void host.submit(text, images?.length ? { images } : undefined);
}

export async function cmdRewind(ctx: CommandContext) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  const cps = s.checkpoints;
  if (!cps)
    return notice(
      isProjectMode(s.mode) ? 'Checkpoints are off (config: checkpoints = true)' : 'Rewind is for code and work mode',
      'info',
    );
  if (!cps.list.length)
    return notice(cps.offReason ?? 'No checkpoints yet — one is taken at the start of every turn', 'info');
  const sha = await host.pick({
    title: 'Rewind to before…',
    items: [...cps.list].reverse().map((cp) => ({ label: cp.label, value: cp.sha, hint: ago(cp.time) })),
  });
  const cp = sha === undefined ? undefined : cps.list.find((c) => c.sha === sha);
  if (!cp) return;
  let shown: Conflict[];
  try {
    const { conflicts } = await cps.planRestore(cp);
    if (!conflicts.length) return rewindTo(ctx, cps, cp);
    shown = await cps.conflicts(cp, conflicts);
  } catch (e) {
    return notice(`Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`, 'error');
  }
  const n = shown.length;
  const choice = await host.confirm({
    title: `${plural(n, 'file')} changed outside quail during or since that turn, and rewinding to before “${cp.label}” would overwrite ${n === 1 ? 'it' : 'them'}`,
    patch: shown.map(conflictPatch).join('\n'),
    choices: [
      { label: 'Cancel — leave the files and the conversation as they are', value: 'cancel' },
      { label: `Rewind, but keep ${n === 1 ? 'that file as it is' : `those ${n} files as they are`}`, value: 'skip' },
      { label: 'Overwrite — rewind everything, losing the changes shown', value: 'overwrite' },
    ],
  });
  if (choice !== 'skip' && choice !== 'overwrite') return notice('Rewind cancelled — nothing changed', 'info');
  try {
    // Fail closed: what is on disk must still be what the dialog showed.
    const again = await cps.conflicts(cp, (await cps.planRestore(cp)).conflicts);
    if (!sameConflicts(shown, again))
      return notice(
        'Files changed again while you were deciding, so nothing was rewound. Run /rewind again to see them.',
        'warn',
      );
  } catch (e) {
    return notice(`Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`, 'error');
  }
  await rewindTo(ctx, cps, cp, choice === 'skip' ? shown.map((c) => c.path) : []);
}

/** `n thing` or `n things`. */
const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`;

/**
 * Restore the files to `cp`, leaving the paths in `keep` as they are, and trim the conversation to match. The
 * conversation is only touched once the files are back, so a failed restore leaves both as they were.
 */
async function rewindTo(ctx: CommandContext, cps: Checkpoints, cp: Checkpoint, keep: string[] = []) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  try {
    const kept = new Set(keep);
    const done = await cps.restore(cp, { keep });
    const changed = done.changed.filter((c) => !kept.has(c.split('\t').at(-1) ?? ''));
    // A turn compaction summarised away has no index any more: the files go back, the conversation stays.
    const at = s.indexAt(cp.messageCount);
    if (at !== undefined) {
      s.truncate(at);
      s.lastPromptTokens = 0;
    }
    s.save();
    await host.resetTranscript();
    const report = rewindReport(changed, done.untouched);
    const left = keep.length
      ? `, kept ${plural(keep.length, 'file')} as ${keep.length === 1 ? 'it was' : 'they were'}`
      : '';
    const conversation =
      at === undefined
        ? 'the conversation from before that turn was already summarised, so it was left as it is'
        : 'conversation trimmed';
    notice(`Rewound to before “${cp.label}” — ${report.summary}${left}, ${conversation}`, 'ok');
    if (report.lines.length) host.say(report.lines.join('\n'));
  } catch (e) {
    // A RestoreError says itself what was and wasn't restored and where the pre-rewind files are.
    notice(e instanceof RestoreError ? e.message : `Rewind failed: ${(e as Error).message}`, 'error');
  }
}
