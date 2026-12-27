import { isAbsolute, relative } from 'node:path';
import { compactNotice } from '../../agent/compaction';
import { forkPoint } from '../../agent/fork';
import {
  findTurn,
  isTypedAsItStands,
  planRevision,
  type Refusal,
  type Revision,
  type UserTurn,
  userTurns,
} from '../../agent/revise';
import type { Session } from '../../agent/session';
import { isProjectMode } from '../../config';
import { type Checkpoint, FilesChanged, RestoreError, rewindReport } from '../../git/checkpoints';
import type { Conflict } from '../../git/fileside';
import { captureNotice, captureUnread, liveSource } from '../../memory/capture';
import type { UndoConflict } from '../../tools/edit';
import { ago, tildify } from '../../util/format';
import { nameInOneLine } from '../../util/text';
import { type Changes, readChanges } from '../changes';
import { conflictEffects, conflictPatch } from '../conflictpatch';
import { forkSession } from '../lifecycle';
import { caughtUp, cutConversation, reviseConversation } from '../revise';
import { type CommandContext, type CommandHost, overtaken, stillIdle, type Tone } from './host';

export async function cmdCompact(ctx: CommandContext) {
  const { host } = ctx;
  // A summary keeps nothing until it is whole, so one stopped halfway changed nothing.
  const stopped = () => host.notice('Stopped the summary, so the conversation is unchanged.', 'info');
  // Held before anything is waited for: a second /compact of the same moment, from another window, would run too.
  await host.working('compacting', async (signal) => {
    const news = await caughtUp(host);
    if (news) host.notice(news, 'info');
    try {
      const held = await host.session().secretHeldBack(signal);
      if (held) return host.notice(held, 'warn');
      const outcome = await host.session().compact(signal, { tell: (text) => host.notice(text, 'warn') });
      if (signal.aborted && outcome !== 'compacted') return stopped();
      const { text, tone } = compactNotice(outcome);
      host.notice(text, tone);
      if (outcome !== 'compacted') return;
      // Now, not with the next message: until then another window would go on from the long one, and the two would split.
      host.session().save();
      const unsaved = host.session().saveNotice();
      if (unsaved) host.notice(unsaved, 'warn');
    } catch (e) {
      if (signal.aborted) stopped();
      else host.notice((e as Error).message, 'error');
    }
  });
}

/** A file's path among quail's own words: a project chose its name, which may not start a line of its own. */
const shownPath = (path: string): string => nameInOneLine(tildify(path));

export async function cmdUndo(ctx: CommandContext) {
  const { notice } = ctx.host;
  const { history } = ctx.host.session();
  try {
    const r = await history.undo();
    if (!r) notice('Nothing to undo', 'info');
    else if ('asking' in r) notice(`/undo is still asking about ${shownPath(r.asking)}. Answer that first.`, 'warn');
    else if (r.ok) undone(ctx, r.path);
    else if (r.conflict) {
      const { conflict } = r;
      // However the question ended: one nobody answered is asked again by the next /undo.
      await askUndoOverwrite(ctx, conflict).finally(() => history.keepForUndo(conflict));
    } else notice(`Didn't undo ${shownPath(r.path)}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

/** Report a revert (the file history has settled that one path, so a later /rewind needn't ask about it). */
function undone(ctx: CommandContext, path: string) {
  ctx.host.notice(`Reverted last change to ${shownPath(path)}`, 'ok');
}

/** The file changed after quail's edit: show what undoing would lose, and undo only if the user says overwrite. */
async function askUndoOverwrite(ctx: CommandContext, conflict: UndoConflict) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  const shown = relative(s.cwd, conflict.path);
  const path = shown.startsWith('..') || isAbsolute(shown) ? shownPath(conflict.path) : nameInOneLine(shown);
  // Comparing the file took a moment. The change stays the next one to undo (cmdUndo).
  if (!stillIdle(ctx)) return;
  const stillSame = sameConversation(ctx);
  const choice = await host.confirm({
    title: `${path} changed after quail's edit, so /undo would overwrite those changes`,
    patch: conflictPatch({ ...conflict, path }),
    choices: [
      { label: 'Cancel — leave the file as it is', value: 'cancel' },
      { label: 'Overwrite — undo anyway, losing the changes shown', value: 'overwrite' },
    ],
  });
  // Closing the conversation withdraws the question, which is no answer. Nor is a choice that came too late to act on.
  if ((choice === 'overwrite' || host.closing?.()) && !stillSame()) return;
  if (choice !== 'overwrite') {
    s.history.leaveUndo(conflict);
    return notice(`Left ${path} as it is. /undo again goes on to the change before it, if there is one.`, 'info');
  }
  try {
    const r = await s.history.undoOverwrite(conflict);
    if (r.ok) undone(ctx, r.path);
    else notice(`Didn't undo ${path}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

/**
 * `/diff [turn|git]`: the changes this session (or since the last turn's start, or against HEAD) as a patch. Alone, it
 * opens the front end's own view of them when it has one.
 */
export async function cmdDiff(ctx: CommandContext) {
  const { host, arg } = ctx;
  if (!arg && host.showChanges) return host.showChanges();
  const scope = arg === 'turn' || arg === 'git' ? arg : 'session';
  if (arg && scope === 'session') return host.notice('Usage: /diff [turn|git]', 'warn');
  let changes: Changes;
  try {
    changes = await readChanges(host.session(), scope);
  } catch (e) {
    return host.notice(`Couldn't get the diff: ${(e as Error).message}`, 'error');
  }
  host.notice(changes.heading, 'info');
  if (changes.patch) host.diff(changes.patch);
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
    const isTyped = (edit: string) => isTypedAsItStands(found.turn, edit);
    const typed = await host.compose({ title, text, isTyped });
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

/**
 * `/fork [n]`: go on in a copy of the conversation, or of what there is up to message n and its answer. The original
 * stays as it is, for /resume or for whoever has it open.
 */
export async function cmdFork(ctx: CommandContext) {
  const { host, arg } = ctx;
  const { lineage } = host.session().conversation.view;
  const news = await caughtUp(host);
  const s = host.session();
  // Cut or summarized elsewhere: the number was read off messages that may have others by now.
  if (news && arg && s.conversation.view.lineage !== lineage)
    return refuse(host, `${news} Nothing was copied. Look it over, then try again.`);
  if (news) host.notice(news, 'info');
  const late = overtaken(ctx);
  if (late) return refuse(host, late);
  const count = forkedMessages(ctx);
  if (count === undefined) return;
  // What is only in memory would be in the copy alone, were quail to end before the next save.
  s.save();
  const deleted = s.savedId === undefined;
  const unsaved = deleted ? undefined : s.saveNotice();
  if (unsaved) host.notice(unsaved, 'warn');
  let copy: Session;
  try {
    copy = forkSession(s, count);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const kept = `quail couldn’t save the copy (${why}), so you are still in the original. Nothing was changed.`;
    return refuse(host, kept, 'error');
  }
  // Its cursor went with a deleted row: read again from the start, facts that were forgotten since would come back.
  if (!deleted) captureUnread(s.config, liveSource(s), (saved) => host.notice(captureNotice(saved), 'info'));
  const back = host.openBeside ? ', on the Conversations page.' : ': /resume goes back to it.';
  const said = deleted ? copyOfDeleted(s.title) : `${copyOf(s.title)}. The original is as it was${back}`;
  if (host.openBeside) {
    const unopened = await host.openBeside(copy, said);
    return unopened ? refuse(host, unopened) : undefined;
  }
  host.replaceSession(copy);
  await host.resetTranscript();
  host.notice(said, 'ok');
}

const copyOf = (title: string | null) => `This is a copy of ${title ? `“${title}”` : 'your conversation'}`;

/** What a fork says when another window deleted the original meanwhile: there is nothing to go back to. */
const copyOfDeleted = (title: string | null) =>
  `${copyOf(title)}, which was deleted in another window. The copy is what is left of it.`;

/** Says why a command did nothing: to who typed it alone where others read the transcript too, or as a notice. */
function refuse(host: CommandHost, why: string, tone: Tone = 'warn'): void {
  if (host.refuse) host.refuse(why);
  else host.notice(why, tone);
}

/** How many messages `/fork [n]` copies; undefined, once the owner is told why, when it can't. */
function forkedMessages(ctx: CommandContext): number | undefined {
  const s = ctx.host.session();
  if (!ctx.arg && !s.unsaid) return s.conversation.view.messages.length;
  const found = namedTurn(ctx, 'fork');
  if (!found) return undefined;
  const point = forkPoint(s.conversation.view, found.turn.number);
  if (point.ok) return point.count;
  refuse(ctx.host, point.message, point.tone);
  return undefined;
}

/** What /delete asks: the message by number and its first words, and how much goes with it. */
function deleteQuestion(plan: Revision): string {
  const what = `message ${plan.turn.number}, “${oneLine(asShown(plan.turn), 60)}”`;
  if (!plan.later) return `Delete ${what}, and its answer?`;
  const after = plan.later === 1 ? 'the message after it' : `the ${plan.later} messages after it`;
  return `Delete ${what}, and ${after}, with their answers?`;
}

/** Say why a revision was refused; a revision that was made has said so itself. */
function refused(ctx: CommandContext, outcome: { ok: true } | Refusal) {
  if (!outcome.ok) ctx.host.notice(outcome.message, outcome.tone ?? 'warn');
}

/**
 * The message `/edit [n]`, `/delete [n]` or `/fork n` names. A number that names none, or an argument that is no
 * number, gets the sentence and the last few messages with their numbers, and undefined comes back. /fork leaves the
 * conversation alone, so where others read it too only who typed it gets the sentence, and nobody the list.
 */
function namedTurn(ctx: CommandContext, verb: 'edit' | 'delete' | 'fork') {
  const { host, arg } = ctx;
  const s = host.session();
  const number = arg === '' ? undefined : /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
  const found = findTurn(s.conversation.view, number, verb);
  if (found.ok) return found;
  const sentence = Number.isNaN(number)
    ? `“${arg}” is not a message number. Give the number of the message, as in ${ctx.cmd} 2.`
    : found.message;
  if (verb === 'fork' && host.refuse) {
    host.refuse(sentence);
    return undefined;
  }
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
  const rows = turns.map((t) => `${String(t.number).padStart(width)}  ${oneLine(asShown(t), 80).replaceAll('`', "'")}`);
  return ['```', ...rows, '```'].join('\n');
}

/** A message's words as the transcript shows them: a command as it was typed, not what it stands for. */
const asShown = (turn: UserTurn) => turn.label ?? turn.command ?? turn.text;

/** The first line of `text`, cut to `max` characters. */
function oneLine(text: string, max: number): string {
  const line = text.trim().split('\n')[0];
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A check, made before the owner is asked something, that quail is idle and the conversation is still the one they
 * were asked about when they answer. If it isn't, a number or a checkpoint could name another message, so the command
 * says so and stops.
 */
function sameConversation(ctx: CommandContext): () => boolean {
  const s = ctx.host.session();
  const { generation } = s.conversation.view;
  return () => {
    if (!stillIdle(ctx)) return false;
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
  const cps = s.history;
  if (!cps.checkpointing)
    return notice(
      isProjectMode(s.mode) ? 'Checkpoints are off (config: checkpoints = true)' : 'Rewind is for code and work mode',
      'info',
    );
  const news = await caughtUp(host);
  if (news) notice(news, 'info');
  // A reopened conversation reads its checkpoints back in the background: list them once they are all there.
  const list = await cps.checkpoints();
  if (!list.length)
    return notice(cps.offReason ?? 'No checkpoints yet — one is taken at the start of every turn', 'info');
  // Its checkpoints' positions may name other turns than they were taken before (#211): refuse rather than guess.
  if (!s.conversation.view.numbering.known)
    return notice(
      "Rewind can't be used here: this conversation was summarized before quail kept track of where its turns begin, so it can't tell which turn a checkpoint belongs to. Nothing was changed.",
      'warn',
    );
  if (!stillIdle(ctx)) return;
  const stillSame = sameConversation(ctx);
  /** Whether the list still holds: the conversation may have gone on while the owner chose, here or in another window. */
  const upToDate = async () => {
    if (!stillSame()) return false;
    const added = await caughtUp(host);
    if (added) notice(`${added} Nothing was rewound. Run /rewind again to choose.`, 'warn');
    return !added;
  };
  const sha = await host.pick({
    title: 'Rewind to before…',
    items: [...list].reverse().map((cp) => ({ label: cp.label, value: cp.sha, hint: ago(cp.time) })),
  });
  const cp = sha === undefined ? undefined : list.find((c) => c.sha === sha);
  if (!cp || !(await upToDate())) return;
  let shown: Conflict[];
  try {
    const { conflicts } = await cps.planRestore(cp);
    if (!conflicts.length) return rewindTo(ctx, cp, stillSame, { seen: [] });
    shown = await cps.conflicts(cp, conflicts);
  } catch (e) {
    return notice(`Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`, 'error');
  }
  // Comparing the files took a moment too.
  if (!stillSame()) return;
  const choice = await host.confirm({
    title: `Rewinding to before “${cp.label}” would ${conflictEffects(shown)}`,
    patch: shown.map(conflictPatch).join('\n'),
    choices: [
      { label: 'Cancel — leave the files and the conversation as they are', value: 'cancel' },
      { label: keepLabel(shown), value: 'skip' },
      { label: 'Overwrite — rewind everything, losing the changes shown', value: 'overwrite' },
    ],
  });
  if (choice !== 'skip' && choice !== 'overwrite') return notice('Rewind cancelled — nothing changed', 'info');
  if (!(await upToDate())) return;
  // Fail closed: `seen` has what is on disk compared with what the dialog showed once more.
  await rewindTo(ctx, cp, stillSame, { seen: shown, keep: choice === 'skip' ? shown : [] });
}

/** The choice to keep the files a rewind asks about: as they are, or put back when they are gone (Conflict.gone). */
function keepLabel(shown: Conflict[]): string {
  const gone = shown.filter((c) => c.gone).length;
  const there = shown.length - gone;
  const those = (n: number) => (n === 1 ? 'that file' : `those ${n} files`);
  if (!there) return `Rewind, and put ${those(gone)} back`;
  const keep = `Rewind, but keep ${those(there)} as ${there === 1 ? 'it is' : 'they are'}`;
  return gone ? `${keep} and put the deleted ${gone === 1 ? 'one' : 'ones'} back` : keep;
}

/** `n thing` or `n things`. */
const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`;

/** The conflicts the owner was shown, and those of them to keep. */
interface Decided {
  seen: Conflict[];
  keep?: Conflict[];
}

/**
 * Restore the files to `cp` as `decided` (see keepLabel), and trim the conversation to match. The conversation is only
 * touched once the files are back, so a failed restore leaves both as they were. It is held meanwhile (host.working): a
 * turn started between the two would lose its own message to the trim.
 */
async function rewindTo(ctx: CommandContext, cp: Checkpoint, stillSame: () => boolean, decided: Decided) {
  // Comparing the files took a moment, or the owner was asked again: the check and the hold leave no gap between them.
  if (!stillSame()) return;
  await ctx.host.working('rewinding', () => restoreAndTrim(ctx, cp, decided));
}

async function restoreAndTrim(ctx: CommandContext, cp: Checkpoint, { seen, keep = [] }: Decided) {
  const { host } = ctx;
  const s = host.session();
  const notice = host.notice;
  try {
    const kept = new Set(keep.map((c) => c.path));
    const done = await s.history.restore(cp, { keep: [...kept], seen });
    const changed = done.changed.filter((c) => !kept.has(c.split('\t').at(-1) ?? ''));
    // A turn compaction summarised away has no index any more: the files go back, the conversation stays.
    const at = s.conversation.view.indexAt(cp.messageCount);
    // The same cut /retry, /edit and /delete make; with nothing to cut, only the shorter checkpoint list is saved.
    if (at !== undefined) cutConversation(s, at);
    else s.save();
    await host.resetTranscript();
    const report = rewindReport(changed, done.untouched);
    const gone = keep.filter((c) => c.gone).length;
    const there = keep.length - gone;
    const left =
      (there ? `, kept ${plural(there, 'file')} as ${there === 1 ? 'it was' : 'they were'}` : '') +
      (gone ? `, put back ${plural(gone, 'deleted file')}` : '');
    const conversation =
      at === undefined
        ? 'the conversation from before that turn was already summarized, so it was left as it is'
        : 'conversation trimmed';
    notice(`Rewound to before “${cp.label}” — ${report.summary}${left}, ${conversation}`, 'ok');
    if (report.lines.length) host.say(report.lines.join('\n'));
  } catch (e) {
    if (e instanceof FilesChanged) {
      const when = seen.length ? 'again while you were deciding' : 'just now';
      return notice(`Files changed ${when}, so nothing was rewound. Run /rewind again to see them.`, 'warn');
    }
    // A RestoreError says itself what was and wasn't restored and where the pre-rewind files are.
    notice(e instanceof RestoreError ? e.message : `Rewind failed: ${(e as Error).message}`, 'error');
  }
}
