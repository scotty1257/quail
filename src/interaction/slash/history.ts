import { isAbsolute, relative } from 'node:path';
import { compactNotice } from '../../agent/compaction';
import { findTurn, planRevision, type Refusal, type Revision, type UserTurn, userTurns } from '../../agent/revise';
import { type Checkpoint, type Checkpoints, RestoreError, rewindReport } from '../../checkpoints';
import { isProjectMode } from '../../config';
import { type Conflict, sameConflicts } from '../../fileside';
import { runShell } from '../../settings';
import { type UndoConflict, undoLast, undoOverwrite } from '../../tools/edit';
import { ago, tildify } from '../../util/format';
import { conflictPatch } from '../conflictpatch';
import { cutConversation, reviseConversation } from '../revise';
import type { CommandContext } from './host';

export async function cmdCompact(ctx: CommandContext) {
  const { host } = ctx;
  // A summary keeps nothing until it is whole, so one stopped halfway changed nothing.
  const stopped = () => host.notice('Stopped the summary, so the conversation is unchanged.', 'info');
  await host.working('compacting', async (signal) => {
    try {
      const outcome = await host.session().compact(signal);
      if (signal.aborted && outcome !== 'compacted') return stopped();
      const { text, tone } = compactNotice(outcome);
      host.notice(text, tone);
    } catch (e) {
      if (signal.aborted) stopped();
      else host.notice((e as Error).message, 'error');
    }
  });
}

export async function cmdUndo(ctx: CommandContext) {
  const { notice } = ctx.host;
  try {
    const r = await undoLast(ctx.host.session().id);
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
  refused(ctx, await reviseConversation(ctx.host, { action: 'retry' }));
}

/** What /edit says in a front end with no prompt box to hand the message to: the page, which has a button for it. */
const EDIT_ON_PAGE =
  '/edit puts a message back in the terminal’s prompt box. On this page, press Edit under the message: it goes back in the message box to change and send again.';

/** `/edit [n]`: message n (default: the last) goes back to the prompt box; Enter sends it in place of the old one. */
export async function cmdEdit(ctx: CommandContext) {
  const { host } = ctx;
  const found = namedTurn(ctx, 'edit');
  if (!found) return;
  const n = found.turn.number;
  if (!host.compose) return host.notice(EDIT_ON_PAGE, 'info');
  const stillSame = sameConversation(ctx);
  const kept = found.turn.images?.length ?? 0;
  const title = `Editing message ${n}${kept ? ` (its image${kept === 1 ? ' stays' : 's stay'} attached)` : ''}`;
  let text = found.turn.text;
  for (;;) {
    const typed = await host.compose({ title, text });
    // Esc: the conversation was never touched.
    if (typed === undefined) return host.notice(`Left message ${n} as it was.`, 'info');
    if (!stillSame()) return;
    const outcome = await reviseConversation(host, { action: 'edit', turn: n, text: typed });
    refused(ctx, outcome);
    // A message that would not be sent goes back in the box as typed, to change or to give up on with esc.
    if (outcome.ok || (outcome.reason !== 'send' && outcome.reason !== 'empty')) return;
    text = typed;
  }
}

/** `/delete [n]`: after a yes, message n (default: the last) goes, with its answer and everything after it. */
export async function cmdDelete(ctx: CommandContext) {
  const { host } = ctx;
  const found = namedTurn(ctx, 'delete');
  if (!found) return;
  const plan = planRevision(host.session().conversation.view, { action: 'delete', turn: found.turn.number });
  if (!plan.ok) return refused(ctx, plan);
  const stillSame = sameConversation(ctx);
  const answer = await host.pick({
    title: deleteQuestion(plan),
    items: [
      { label: 'No — keep the conversation as it is', value: 'no' },
      { label: 'Yes — delete', value: 'yes' },
    ],
  });
  if (answer !== 'yes') return host.notice('Nothing was deleted.', 'info');
  if (!stillSame()) return;
  refused(ctx, await reviseConversation(host, { action: 'delete', turn: found.turn.number }));
}

/** What /delete asks: the message by number and its first words, and how much goes with it. */
function deleteQuestion(plan: Revision): string {
  const what = `message ${plan.turn.number}, “${oneLine(plan.turn.text, 60)}”`;
  if (!plan.later) return `Delete ${what}, and its answer?`;
  const after = plan.later === 1 ? 'the message after it' : `the ${plan.later} messages after it`;
  return `Delete ${what}, and ${after}, with their answers?`;
}

/** Say why a revision was refused; a revision that was made has said so itself. */
function refused(ctx: CommandContext, outcome: { ok: true } | Refusal) {
  if (!outcome.ok) ctx.host.notice(outcome.message, outcome.tone ?? 'warn');
}

/**
 * The message `/edit [n]` or `/delete [n]` names. A number that names none, or an argument that is no number, gets
 * the sentence and the last few messages with their numbers, and undefined comes back.
 */
function namedTurn(ctx: CommandContext, verb: 'edit' | 'delete') {
  const { host, arg } = ctx;
  const s = host.session();
  const number = arg === '' ? undefined : /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
  const found = findTurn(s.conversation.view, number, verb);
  if (found.ok) return found;
  const sentence = Number.isNaN(number)
    ? `“${arg}” is not a message number. Give the number of the message, as in ${ctx.cmd} 2.`
    : found.message;
  host.notice(sentence, found.tone ?? 'warn');
  const turns = userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns);
  if (turns.length && found.reason !== 'nothing') host.say(numberedMessages(turns.slice(-LISTED_MESSAGES)));
  return undefined;
}

/** How many of the newest messages a bad number lists. */
const LISTED_MESSAGES = 5;

/** The messages as a fenced list, each on one line under its number, so the text is shown as typed. */
function numberedMessages(turns: UserTurn[]): string {
  const width = String(turns.at(-1)?.number ?? 0).length;
  const rows = turns.map((t) => `${String(t.number).padStart(width)}  ${oneLine(t.text, 80).replaceAll('`', "'")}`);
  return ['```', ...rows, '```'].join('\n');
}

/** The first line of `text`, cut to `max` characters. */
function oneLine(text: string, max: number): string {
  const line = text.trim().split('\n')[0];
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A check, made before the owner is asked something, that the conversation is still the one they were asked about
 * when they answer. If it isn't, a number could name another message, so the command says so and stops.
 */
function sameConversation(ctx: CommandContext): () => boolean {
  const s = ctx.host.session();
  const { generation } = s.conversation.view;
  return () => {
    if (ctx.host.session() === s && s.conversation.view.generation === generation) return true;
    ctx.host.notice(
      `The conversation changed while quail was waiting, so nothing was changed. Run ${ctx.cmd} again.`,
      'warn',
    );
    return false;
  };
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
  // A reopened conversation reads its checkpoints back in the background: list them once they are all there.
  await cps.idle();
  if (!cps.list.length)
    return notice(cps.offReason ?? 'No checkpoints yet — one is taken at the start of every turn', 'info');
  // Its checkpoints' positions may name other turns than they were taken before (#211): refuse rather than guess.
  if (!s.conversation.view.numbering.known)
    return notice(
      "Rewind can't be used here: this conversation was summarised before quail kept track of where its turns begin, so it can't tell which turn a checkpoint belongs to. Nothing was changed.",
      'warn',
    );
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
    const at = s.conversation.view.indexAt(cp.messageCount);
    // The same cut /retry, /edit and /delete make; with nothing to cut, only the shorter checkpoint list is saved.
    if (at !== undefined) cutConversation(s, at);
    else s.save();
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
