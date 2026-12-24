import { createHash } from 'node:crypto';
import type { WroteFile } from '../tools/registry';

/**
 * The repeated-call guard. A stuck small model makes the same call over and over; normal work repeats calls too
 * (edit, run the tests, edit, run them again). A call counts as a repeat only while nothing changed since it last
 * ran: a successful write or command clears every other call's count, so only its own repeats keep counting.
 * Calls that were refused never ran, and are not recorded. The exception is one its tool can't carry out as it stands
 * (ToolDef.refusal): it counts together with the answer it got, so the same call goes through once that answer changes.
 *
 * Two calls that both "change" something can still loop (write the same content, run the tests, write it again…),
 * clearing each other's counts forever. So each exact call also has a per-turn total, which starts again only when the
 * call says something it has not said this turn after a change that is new too (fewer failing tests after an edit),
 * and, for calls that re-read what changes (a screen look after each click), when something changed. A command that
 * passes says the same each time, so it may go past the total after an edit that made something new (see `edited`).
 *
 * A model can also loop without repeating a call exactly: on 2026-12-19 glm-flash ran `npm test | grep -A<n>` 201
 * times, changing n each time and getting the same output back. So each tool also keeps a streak of runs in a row
 * that returned the same output; another tool changing the project (an edit) ends it.
 */
export class RepeatedCalls {
  private runs = new Map<string, number>();
  private totals = new Map<string, number>();
  /** Per exact call: a hash of each output it gave this turn, without its timings. */
  private heard = new Map<string, Set<string>>();
  /** The exact calls that changed something this turn. One that comes round again adds nothing here. */
  private changers = new Set<string>();
  /** Per exact call: how many `changers` there were when it last ran. */
  private changersSeen = new Map<string, number>();
  /** Per file: a hash of each content it had this turn, as quail's file tools found it and left it. */
  private contents = new Map<string, Set<string>>();
  /** How many edits this turn made something new (see `edited`). */
  private newEdits = 0;
  /** Per exact command that passed when it last ran: `newEdits` at that time. */
  private passedAt = new Map<string, number>();
  /** Per exact call: how many of its runs this turn moved what its tool shows (ToolResult.moved, or see `looked`). */
  private moves = new Map<string, number>();
  /** Calls recorded with `rereads`, whose totals a change resets. */
  private rereaders = new Set<string>();
  /** Per exact look (see `looked`): hashes of what it showed last, and of all it showed this turn without timings. */
  private shown = new Map<string, { last: string; seen: string; all: Set<string> }>();
  /** The exact steps that do no harm when made once too often, and worked when they last ran (ToolDef.safeToRepeat). */
  private safe = new Set<string>();
  /** The tools whose last look showed only the first part of what there is (ToolResult.showsPart). */
  private cutLooks = new Set<string>();
  /** Per exact step: its runs since a look last showed something else, whatever other calls changed in between. */
  private sinceLook = new Map<string, number>();

  /** Consecutive polls of a running job that returned nothing new, per exact call; new output clears them. */
  private idle = new Map<string, number>();

  /** Idle polls in a row before one more is stopped: each is a near-empty model step. */
  static readonly MAX_IDLE = 10;

  /** Runs of one exact call that say nothing new before it's stopped, however much changed in between. */
  static readonly PER_TURN = 6;

  /** Runs of one exact call that each moved what its tool shows before one more is stopped: a zoom that never ends. */
  static readonly MAX_MOVES = 10;

  /** Runs of one tool in a row with the same output, whatever their arguments, before the next one is stopped. */
  static readonly SAME_OUTPUT = 3;

  /**
   * The shortest output the same-output streak counts. Short answers repeat in normal work: three different
   * `mkdir`/`touch` commands all print "(no output)", three greps can all find "No matches.".
   */
  static readonly SAME_OUTPUT_MIN_CHARS = 80;

  /**
   * Per tool: the output of its latest run (whitespace-normalised), how many runs in a row returned it, and its first
   * line that looks like an error.
   */
  private outputs = new Map<string, { text: string; runs: number; error?: string }>();

  /** Should the next call of this tool be stopped because its last runs, whatever they asked, all said the same. */
  sameOutput(name: string): boolean {
    return (this.outputs.get(name)?.runs ?? 0) >= RepeatedCalls.SAME_OUTPUT;
  }

  /**
   * The first line of the streak's output that looks like an error, trimmed to 200 characters, for the same-output
   * stop to name. A model rerunning a command with a different `| grep` each time never read the error it kept getting.
   */
  firstError(name: string): string | undefined {
    return this.outputs.get(name)?.error;
  }

  /**
   * After one call was stopped for sameOutput: let the next try run, and stop the one after only if it says the same
   * again. The stop matches any arguments, and a shell-only agent or a model that edits with sed has no other tool to
   * end the streak, so a stop that lasted would lock it out of the shell for the rest of the turn.
   */
  excuse(name: string) {
    const last = this.outputs.get(name);
    if (last) last.runs = RepeatedCalls.SAME_OUTPUT - 1;
  }

  /** Should this call be stopped as a repeat: twice with nothing changed, or too often with nothing new to say. */
  stuck(name: string, args: unknown): boolean {
    const k = key(name, args);
    return (
      (this.idle.get(k) ?? 0) >= RepeatedCalls.MAX_IDLE ||
      (this.runs.get(k) ?? 0) >= 2 ||
      (this.moves.get(k) ?? 0) >= RepeatedCalls.MAX_MOVES ||
      ((this.totals.get(k) ?? 0) >= RepeatedCalls.PER_TURN && !this.passedBeforeNewEdit(k))
    );
  }

  /** Whether this command passed when it last ran and an edit has made something new since (#514). */
  private passedBeforeNewEdit(k: string): boolean {
    const at = this.passedAt.get(k);
    return at !== undefined && this.newEdits > at;
  }

  /**
   * Record a call that ran. `changed`: it succeeded and may have changed the project (a write or a command).
   * `rereads`: it reads what other calls change (ToolDef.rereads), so its per-turn total starts again after a change.
   * `progressed`: its own answer moved on (new output from a running job), so even this exact call starts counting
   * again; it also counts as a change for the others. `idle`: that progress was only "still running", with no new
   * output; too many of those in a row are stopped (MAX_IDLE). `output`: what the call returned, for the same-output
   * streak; progress from a running job is left to the idle guard.
   */
  ran(
    name: string,
    args: unknown,
    changed: boolean,
    rereads = false,
    progressed = false,
    idle = false,
    output?: string,
  ) {
    this.trackOutput(name, changed, progressed, output);
    const k = key(name, args);
    if (progressed && idle) this.idle.set(k, (this.idle.get(k) ?? 0) + 1);
    else if (progressed) this.idle.delete(k);
    const n = progressed ? 1 : (this.runs.get(k) ?? 0) + 1;
    changed ||= progressed;
    if (changed) {
      this.changers.add(k);
      this.runs.clear();
      for (const r of this.rereaders) this.totals.delete(r);
    }
    this.runs.set(k, n);
    const total = this.totals.get(k) ?? 0;
    // At the limit it ran only because of passedBeforeNewEdit, which gives it a new count.
    this.totals.set(k, total >= RepeatedCalls.PER_TURN ? 1 : total + 1);
    if (rereads) this.rereaders.add(k);
    else this.sinceLook.set(k, (this.sinceLook.get(k) ?? 0) + 1);
  }

  /**
   * A call that `ran` just recorded changed what its own tool reads (ToolDef.changes): the tool's calls that read it
   * start counting again, as they all do after a change to the project. The other calls that change it keep counting
   * (adding milk doesn't make adding bread a second time new), and so do other tools' calls: a 3D part opened in
   * between doesn't make `npm test` new. With `moved` (ToolResult.moved) the call went a step further than its last
   * run, so this one is its first, up to MAX_MOVES of them. The per-turn total still stops two such calls that undo
   * each other: they say again what they said before.
   */
  changedOwn(name: string, args: unknown, moved = false) {
    for (const k of this.rereaders) {
      if (!k.startsWith(`${name}:`)) continue;
      this.runs.delete(k);
      this.totals.delete(k);
    }
    if (!moved) return;
    const k = key(name, args);
    this.runs.set(k, 1);
    this.moves.set(k, (this.moves.get(k) ?? 0) + 1);
  }

  /**
   * A look that `ran` just recorded found what this tool's steps act on as `shows` says (ToolResult.shows). Only now
   * is it known whether the steps before it, a scroll or Tab, did anything. When the same look showed something else
   * last time they did, so none of them is a repeat and they start counting again, up to MAX_MOVES of each. Their
   * per-turn totals do only when this turn has not shown it before: steps that undo each other are still stopped, and
   * so is one without effect while a clock ticks beside it. The first look of a turn has nothing to compare with, so
   * the steps before it get the benefit of the doubt. So do those that are `safeToRepeat` before a look that shows only
   * the first `part` of the window, the same as last time: a scroll may have moved what comes after it (#514).
   */
  looked(name: string, args: unknown, shows: string, part = false) {
    const k = key(name, args);
    const before = this.shown.get(k);
    const last = digest(shows);
    const seen = digest(withoutTimings(shows));
    const isNew = !before?.all.has(seen);
    this.shown.set(k, { last, seen, all: (before?.all ?? new Set()).add(seen) });
    if (part) this.cutLooks.add(name);
    else this.cutLooks.delete(name);
    const isStep = (call: string) => call.startsWith(`${name}:`) && !this.rereaders.has(call);
    const mayHaveWorked = (call: string) => part && before?.seen === seen && this.safe.has(call);
    for (const [call, runs] of this.sinceLook) {
      if (!isStep(call) || (before?.last === last && !mayHaveWorked(call))) continue;
      this.moves.set(call, (this.moves.get(call) ?? 0) + runs);
      this.runs.delete(call);
      this.sinceLook.delete(call);
    }
    for (const call of this.totals.keys()) if (isStep(call) && (isNew || mayHaveWorked(call))) this.totals.delete(call);
  }

  /**
   * Whether this exact step, as it last ran, does no harm when made once too often (ToolDef.safeToRepeat); see `looked`.
   * One that worked and now fails moves nothing any more, so it loses the benefit of the doubt.
   */
  safeToRepeat(name: string, args: unknown, safe: boolean) {
    if (safe) this.safe.add(key(name, args));
    else this.safe.delete(key(name, args));
  }

  /**
   * Whether a call that is `stuck` may have worked where no look has shown it, so that its refusal can say so: a click
   * in a window that the last look listed only in part. Not one that failed each time, nor one that went on up to
   * MAX_MOVES: what stops that one is their number.
   */
  mayHaveWorkedUnseen(name: string, args: unknown): boolean {
    const k = key(name, args);
    return this.cutLooks.has(name) && this.changers.has(k) && (this.moves.get(k) ?? 0) < RepeatedCalls.MAX_MOVES;
  }

  /**
   * A call that `ran` is about to record changed a file (`file`), or was a subagent that changed some and doesn't say
   * which. It made something new when no call like it changed anything this turn, and the file never held this content,
   * neither as an edit left it nor as one found it. So edits that undo each other soon make nothing new, in however
   * many steps, and nor do lines added again and again.
   */
  edited(name: string, args: unknown, file?: WroteFile) {
    const had = (file && this.contents.get(file.path)) ?? new Set();
    if (file) this.contents.set(file.path, had.add(file.was));
    if (!this.changers.has(key(name, args)) && !(file && had.has(file.is))) this.newEdits++;
    if (file) had.add(file.is);
  }

  /**
   * What a call that `ran` just recorded returned. An output it has not given before this turn starts its per-turn
   * total again: the seventh run of the tests after a seventh edit is work, not a loop, while the failures change
   * (#347). One it gave earlier does not, so two edits that undo each other are still stopped. Nor does one that
   * follows no new change: a process number or a temp path differs in every run and says nothing. A change is new when
   * no call like it has been made this turn, or when this call `moved` something itself. `passed`: it was a command, and
   * neither its exit code nor its output says that anything failed.
   */
  said(name: string, args: unknown, output: string, o: { moved?: boolean; passed?: boolean } = {}) {
    const k = key(name, args);
    if (o.passed) this.passedAt.set(k, this.newEdits);
    else this.passedAt.delete(k);
    const changed = o.moved || this.changers.size > (this.changersSeen.get(k) ?? 0);
    this.changersSeen.set(k, this.changers.size);
    const hash = digest(withoutTimings(output));
    const heard = this.heard.get(k) ?? new Set();
    if (changed && !heard.has(hash)) this.totals.set(k, 1);
    this.heard.set(k, heard.add(hash));
  }

  private trackOutput(name: string, changed: boolean, progressed: boolean, output: string | undefined) {
    // A change by another tool (an edit) may make the same command say something new, so every other streak ends.
    if (changed) for (const other of this.outputs.keys()) if (other !== name) this.outputs.delete(other);
    if (progressed || output === undefined) {
      this.outputs.delete(name);
      return;
    }
    const text = output.replace(/\s+/g, ' ').trim();
    if (text.length < RepeatedCalls.SAME_OUTPUT_MIN_CHARS) {
      this.outputs.delete(name);
      return;
    }
    const last = this.outputs.get(name);
    this.outputs.set(name, { text, runs: last?.text === text ? last.runs + 1 : 1, error: firstErrorLine(output) });
  }
}

/** What a line that reports a failure looks like, in the test runners' and interpreters' output quail sees. */
const ERROR_LINE = /error|Error|FAIL|✕|●|Traceback|assert/;

/** A summary line that names errors only to say there were none (tsc's "Found 0 errors", "no failures"). */
const NO_ERRORS = /\b(?:0|no) (?:errors?|failures?|failed)\b/i;

function firstErrorLine(output: string): string | undefined {
  const line = output.split('\n').find((l) => ERROR_LINE.test(l) && !NO_ERRORS.test(l));
  return line?.trim().slice(0, 200);
}

/**
 * `output` without what differs between two runs that found the same: how long things took ("3.2s", "15 ms",
 * node:test's "duration_ms 1.5") and the time of day ("12:01:33"). Every test runner prints one of them.
 */
function withoutTimings(output: string): string {
  return output
    .replace(/\bduration_ms:?\s+[\d.]+/g, '')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?)\b/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?/g, '');
}

const digest = (text: string) => createHash('sha256').update(text).digest('base64');

const key = (name: string, args: unknown) => `${name}:${JSON.stringify(args)}`;
