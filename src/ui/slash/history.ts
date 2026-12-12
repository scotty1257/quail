import { isAbsolute, relative } from 'node:path';
import { compactNotice } from '../../agent/compaction';
import { isHarnessMessage, stripContext } from '../../attachments';
import { type Checkpoint, type Checkpoints, RestoreError, rewindReport } from '../../checkpoints';
import { type Conflict, sameConflicts } from '../../fileside';
import { runShell } from '../../settings';
import { type UndoConflict, undoLast, undoOverwrite } from '../../tools/edit';
import { ago, tildify } from '../../util/format';
import { conflictOptions, renderConflicts } from '../conflict';
import { renderDiff } from '../diffview';

import type { SlashContext } from './context';

export async function cmdCompact(ctx: SlashContext) {
  const { s, notice, setBusy, setPhase, drainQueue } = ctx;
  setBusy(true);
  setPhase('compacting');
  try {
    const { text, tone } = compactNotice(await s.compact());
    notice(text, tone);
  } catch (e) {
    notice((e as Error).message, 'error');
  } finally {
    setBusy(false);
    drainQueue();
  }
}

export async function cmdUndo(ctx: SlashContext) {
  const { notice } = ctx;
  try {
    const r = await undoLast();
    if (!r) notice('Nothing to undo', 'info');
    else if (r.ok) await undone(ctx, r.path);
    else if (r.conflict) askUndoOverwrite(ctx, r.conflict);
    else notice(`Didn't undo ${tildify(r.path)}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

/**
 * Report a revert. That one file changed on quail's say-so, so a later /rewind needn't ask about it; only its path
 * is settled, so edits made elsewhere since the turn still get asked about.
 */
async function undone(ctx: SlashContext, path: string) {
  await ctx.s.checkpoints?.settlePath(path);
  ctx.notice(`Reverted last change to ${tildify(path)}`, 'ok');
}

/** The file changed after quail's edit: show what undoing would lose, and undo only if the user says overwrite. */
function askUndoOverwrite(ctx: SlashContext, conflict: UndoConflict) {
  const { s, notice, setConflict } = ctx;
  const shown = relative(s.cwd, conflict.path);
  const path = shown.startsWith('..') || isAbsolute(shown) ? tildify(conflict.path) : shown;
  setConflict({
    title: `${path} changed after quail's edit, so /undo would overwrite those changes`,
    preview: renderConflicts([{ ...conflict, path }], s.cwd),
    options: conflictOptions({
      cancel: 'Cancel — leave the file as it is',
      overwrite: 'Overwrite — undo anyway, losing the changes shown',
    }),
    onChoose: async (choice) => {
      if (choice !== 'overwrite')
        return notice(`Left ${path} as it is. /undo again goes on to the change before it, if there is one.`, 'info');
      try {
        const r = await undoOverwrite(conflict);
        if (r.ok) await undone(ctx, r.path);
        else notice(`Didn't undo ${path}: ${r.reason}`, 'warn');
      } catch (e) {
        notice(`Undo failed: ${(e as Error).message}`, 'error');
      }
    },
  });
}

export async function cmdDiff(ctx: SlashContext) {
  const { s, arg, notice, push } = ctx;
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
  push({ kind: 'md', first: true, rendered: renderDiff(patch, 400, s.cwd) });
}

export async function cmdRetry(ctx: SlashContext) {
  const { s, notice, reset, clearScreen, replay, runTurn, submitMessage } = ctx;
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
  if (cp) {
    try {
      // /retry has no dialog: changes made outside quail since are never overwritten here; /rewind asks about them.
      const { conflicts } = await s.checkpoints!.planRestore(cp);
      if (conflicts.length)
        return notice(
          `Didn't retry: ${plural(conflicts.length, 'file')} changed outside quail during or since the turn (${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? ', …' : ''}), and retrying would overwrite them. /rewind shows what would be lost and can keep them.`,
          'warn',
        );
      changed = await s.checkpoints!.restore(cp);
    } catch (e) {
      return notice(`Retry failed: couldn't restore files — ${(e as Error).message}`, 'error');
    }
  }
  s.truncate(at);
  s.lastPromptTokens = 0;
  s.save();
  clearScreen();
  reset();
  setTimeout(() => {
    replay(s);
    notice(
      `Retrying${changed.length ? ` — restored ${changed.length} file${changed.length === 1 ? '' : 's'} first` : ''}`,
      'info',
    );
    // Through the normal path, so @file mentions are attached again; pasted images ride along as they were.
    if (images?.length) void runTurn(text, { images });
    else void submitMessage(text);
  }, 0);
}

export async function cmdRewind(ctx: SlashContext) {
  const { s, notice, setPicker, setConflict } = ctx;
  const cps = s.checkpoints;
  if (!cps)
    return notice(
      s.mode === 'code' ? 'Checkpoints are off (config: checkpoints = true)' : 'Rewind is for code mode',
      'info',
    );
  if (!cps.list.length) return notice('No checkpoints yet — one is taken at the start of every turn', 'info');
  setPicker({
    title: 'Rewind to before…',
    items: [...cps.list].reverse().map((cp) => ({ label: cp.label, value: cp.sha, hint: ago(cp.time) })),
    onSelect: async (sha) => {
      const cp = cps.list.find((c) => c.sha === sha)!;
      let shown: Conflict[];
      try {
        const { conflicts } = await cps.planRestore(cp);
        if (!conflicts.length) return rewindTo(ctx, cps, cp);
        shown = await cps.conflicts(cp, conflicts);
      } catch (e) {
        return notice(`Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`, 'error');
      }
      const n = shown.length;
      setConflict({
        title: `${plural(n, 'file')} changed outside quail during or since that turn, and rewinding to before “${cp.label}” would overwrite ${n === 1 ? 'it' : 'them'}`,
        preview: renderConflicts(shown, s.cwd),
        options: conflictOptions({
          cancel: 'Cancel — leave the files and the conversation as they are',
          skip: `Rewind, but keep ${n === 1 ? 'that file as it is' : `those ${n} files as they are`}`,
          overwrite: 'Overwrite — rewind everything, losing the changes shown',
        }),
        onChoose: async (choice) => {
          if (choice === 'cancel') return notice('Rewind cancelled — nothing changed', 'info');
          try {
            // Fail closed: what is on disk must still be what the dialog showed.
            const again = await cps.conflicts(cp, (await cps.planRestore(cp)).conflicts);
            if (!sameConflicts(shown, again))
              return notice(
                'Files changed again while you were deciding, so nothing was rewound. Run /rewind again to see them.',
                'warn',
              );
          } catch (e) {
            return notice(
              `Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`,
              'error',
            );
          }
          await rewindTo(ctx, cps, cp, choice === 'skip' ? shown.map((c) => c.path) : []);
        },
      });
    },
  });
}

/** `n thing` or `n things`. */
const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`;

/**
 * Restore the files to `cp`, leaving the paths in `keep` as they are, and trim the conversation to match. The
 * conversation is only touched once the files are back, so a failed restore leaves both as they were.
 */
async function rewindTo(ctx: SlashContext, cps: Checkpoints, cp: Checkpoint, keep: string[] = []) {
  const { s, notice, md, reset, clearScreen, replay } = ctx;
  try {
    const kept = new Set(keep);
    const changed = (await cps.restore(cp, { keep })).filter((c) => !kept.has(c.split('\t').at(-1) ?? ''));
    // A turn compaction summarised away has no index any more: the files go back, the conversation stays.
    const at = s.indexAt(cp.messageCount);
    if (at !== undefined) {
      s.truncate(at);
      s.lastPromptTokens = 0;
    }
    s.save();
    clearScreen();
    reset();
    setTimeout(() => {
      replay(s);
      const report = rewindReport(changed);
      const left = keep.length
        ? `, kept ${plural(keep.length, 'file')} as ${keep.length === 1 ? 'it was' : 'they were'}`
        : '';
      const conversation =
        at === undefined
          ? 'the conversation from before that turn was already summarised, so it was left as it is'
          : 'conversation trimmed';
      notice(`Rewound to before “${cp.label}” — ${report.summary}${left}, ${conversation}`, 'ok');
      if (report.lines.length) md(report.lines.join('\n'));
    }, 0);
  } catch (e) {
    // A RestoreError says itself what was and wasn't restored and where the pre-rewind files are.
    notice(e instanceof RestoreError ? e.message : `Rewind failed: ${(e as Error).message}`, 'error');
  }
}
