import { homedir } from 'node:os';
import { approvalFor } from '../agent/approval';
import { readConfig, sharedKinds } from '../config';
import { mayGet } from '../llm/share';
import { configPath } from '../paths';
import { unattendedSettings } from '../settings';
import { EARLIER, noteEffect, parseEffect, proposeRow, readEffect, withdraw, worldNow } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { effectTool } from '../tools/assistant/effecttools';
import { parseArgs, type ToolContext, type ToolDef } from '../tools/registry';
import type { BackgroundHost } from './background';
import { decide } from './decide';
import { digestOf, type Json, keyAfter, keyOf, startInvitedTo } from './digest';
import type { EffectDraft, EffectRow, Origin } from './effect';
import { checkEpochOnce } from './epoch';
import { specOf } from './kinds';
import { kindsIn, type Label, savable } from './label';
import { NUMBERS } from './numbers';
import { GOES_TOO_LATE, quietEnds } from './quiet';
import { actTakes, asSentence, inOrdinaryLine, runEffect } from './run';
import { readState } from './state';
import { already, alreadyOne, NOT_WRITTEN, toldOf, tooLate, tooMany } from './told';

/**
 * What a session can do about effects, and the only way it acts: the tool runner hands a call over, and gets back what
 * the model is told (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 5.6). Security-sensitive: whatever goes
 * wrong here, nothing is done that has no row, and the model never hears "nothing was done" of what may have been.
 */

/** A call that would leave a mark, as the tool runner hands it over. */
export interface Proposed extends EffectDraft {
  tool: string;
  args: { readonly [name: string]: Json };
  control: Label;
}

/** What the model is told of it, and the summary its row in the transcript has. */
export interface Answered {
  output: string;
  summary: string;
  isError?: boolean;
  /** The row's id. It goes out as ToolResult.effect, so a transcript can offer Undo. */
  effect?: number;
  /** The row's key (ToolResult.effectKey), which says that `effect` is still that row. */
  effectKey?: string;
  /** What the row it speaks of holds, which the session has read with it. Absent when it speaks of none. */
  brings?: Label;
}

/** Where a session's effects come from. Made once for a session, by code, from the job that started it. */
export interface EffectSource {
  /** Asked at each effect: a conversation's turns can come from the keyboard and from live voice. */
  origin(): Origin;
  /** Job.cause, or a mission's `mission:<uuid>:4`: the same when the run starts again. A chat adds the call's id. */
  cause: string;
  model(): string;
  mission?: string;
  job?: number;
  run?: string;
  session(): string | null;
}

/** All a session can do about effects. The tool runner has it from ToolRunnerHost.actions. */
export interface Actions {
  /**
   * Background: writes the row, and does it, holds it or leaves it waiting. `reason` is what approvalFor or
   * BackgroundRun.check gave for asking: then decide() is not asked and it waits.
   */
  propose(p: Proposed, reason: string | undefined, signal: AbortSignal): Promise<Answered>;
  /** Attended: writes the row as decided and performs it now. */
  actNow(p: Proposed, by: 'owner' | 'rule', callId: string, signal: AbortSignal): Promise<Answered>;
  /** Attended: the owner said no, or said yes to a changed version. Only for the record. */
  turnedDown(p: Proposed, as: 'declined' | 'edited', callId: string): void;
}

/** A call that code makes, with no model and no session behind it: a set time, a button. It can do what propose() can. */
export type ProposeCall = (
  source: EffectSource,
  call: { tool: string; args: { readonly [name: string]: Json }; control: Label },
  reason: string | undefined,
  signal: AbortSignal,
) => Promise<Answered>;

/** What createSession gives a session, and what proposeCall uses. The only maker of an Actions (test/layering.test.ts). */
export function createActions(source: EffectSource): Actions {
  return new SourceActions(source);
}

/** How often to look whether another quail is done with the row it took first. */
const LOOK_MS = 250;

const STOPPED_BEFORE = 'It was stopped before it began.';

/** Cards somebody can still answer. The keeper takes back the others in its own time. */
const CARDS = "SELECT count(*) AS n FROM effects WHERE state = 'waiting' AND expires > :now";
/** Those of one run, by its cause too: a run that starts again has the cards of its first try. */
const CARDS_OF_RUN = `${CARDS} AND (run = :run OR cause = :cause)`;

/** A card that would show the owner the same, whatever led to it. There is one at a time (effects_same). */
const CARD_LIKE = "SELECT * FROM effects WHERE state = 'waiting' AND digest = :digest";

/** What the owner made of a row that they changed. */
const IN_PLACE_OF = 'SELECT * FROM effects WHERE after = :id ORDER BY id DESC LIMIT 1';

const EDITED_BEFORE = "SELECT * FROM effects WHERE cause = :cause AND state = 'edited' ORDER BY id DESC LIMIT 1";

const TURNED_DOWN = `UPDATE effects SET state = :state, decided = :now, decided_by = 'owner', changed = :now
WHERE id = :id AND state = 'waiting'`;

type Values = Record<string, string | number | null>;

/** The row `sql` finds. It throws for one that can't be read: that one may be the same act, so there is no other. */
function rowFor(sql: string, values: Values): EffectRow | undefined {
  const found = getDb().prepare(sql).get(values);
  if (!found) return undefined;
  const row = parseEffect(found);
  if (!row) throw new Error("An action that was written down before can't be read.");
  return row;
}

const countOf = (sql: string, values: Values): number => Number(getDb().prepare(sql).get(values)?.n);

const digestFor = ({ tool, args, kind, scope, recipients, shown }: Proposed): string =>
  digestOf({ tool, args, kind, scope, recipients, shown: shown as unknown as Json });

/** What a new row starts as, by what was decided about it. */
type Decided = { state: 'waiting'; why: string } | { state: 'held'; due: number; by: 'grant'; grant: number };

/** What a proposal came to in its transaction: a new row, or what the model is told in place of one. */
type Written = { isNew: true; row: EffectRow } | { isNew: false; row?: EffectRow; told: Answered };

/** The row as the owner last left it: one they changed was followed by their own version. */
function lastVersion(row: EffectRow): EffectRow {
  let last = row;
  while (last.state === 'edited') {
    const next = rowFor(IN_PLACE_OF, { id: last.id });
    if (!next) return last;
    last = next;
  }
  return last;
}

/**
 * Where a call stands among what its cause led to: at a place of its own, at an act that is there already, or before
 * `others`, any of which may be the same one in other words.
 */
type Place = { key: string } | { earlier: EffectRow } | { others: EffectRow[] };

class SourceActions implements Actions {
  /** The rows this try made, or asked for in their own words: a call in other words is none of these. */
  private readonly known = new Set<number>();
  /** The calls (by digest) that were answered with what is there already. Made again, one is a further one of its kind. */
  private readonly answered = new Set<string>();

  constructor(private readonly source: EffectSource) {}

  async propose(p: Proposed, reason: string | undefined, signal: AbortSignal): Promise<Answered> {
    let written: Written;
    try {
      checkEpochOnce();
      // In one transaction, so that two runs can't both take the last place for a card.
      written = inTransaction(() => this.write(p, reason, Date.now()));
    } catch {
      return NOT_WRITTEN;
    }
    if (written.row) this.known.add(written.row.id);
    if (!written.isNew) return written.told;
    const { row } = written;
    // A run that was cut off leaves what was decided to the keeper: its next try finds the row, and proposes no other.
    return toldOf(isDue(row) ? await doNow(row, signal) : row, Date.now());
  }

  async actNow(p: Proposed, by: 'owner' | 'rule', callId: string, signal: AbortSignal): Promise<Answered> {
    let row: EffectRow;
    try {
      checkEpochOnce();
      row = inTransaction(() => this.writeDecided(p, by, callId, Date.now()));
    } catch {
      return NOT_WRITTEN;
    }
    if (!isDue(row)) return toldOf(row, Date.now());
    const after = await doNow(row, signal);
    if (after.state === 'expired' && after.expires <= Date.now()) return tooLate(after);
    // The owner is here, so it happens now or not at all: the keeper would do it when they have gone on.
    return toldOf(isDue(after) ? notBegun(after, STOPPED_BEFORE) : after, Date.now());
  }

  turnedDown(p: Proposed, as: 'declined' | 'edited', callId: string): void {
    const now = Date.now();
    const cause = this.causeOf(callId);
    try {
      inTransaction(() => {
        const key = keyOf(cause, p, digestFor(p), 0);
        const { id } = proposeRow(p, { ...this.origins(p), cause, key, state: 'waiting' }, now);
        getDb().prepare(TURNED_DOWN).run({ id, state: as, now });
        noteEffect(id, now);
      });
    } catch {} // the owner's answer holds without its record
  }

  /** A chat has one source for all its turns, and each call in it is a wish of its own. */
  private readonly causeOf = (callId: string): string => `${this.source.cause}:${callId}`;

  /** The columns of a row that say where it came from. */
  private origins(p: Proposed) {
    const { origin, model, mission, job, run, session } = this.source;
    return {
      ...{ tool: p.tool, args: p.args, control: savable(p.control), content: savable(p.content ?? p.control) },
      ...{ origin: origin(), model: model(), mission, job, run, session: session() ?? undefined },
    };
  }

  /**
   * What `makes` something new is one of several, and the next try can word each differently and take them in another
   * order. So any act of an earlier try that this one hasn't asked for itself may be the same one, which only the model
   * can tell: it is told of them all, for each new call again, since it hasn't said which of them it meant before. When it
   * makes the call again it has said that it is another one, and the call gets the first place that is free.
   */
  private placeOf(p: Proposed, digest: string): Place {
    const { cause } = this.source;
    // What others see has one place for each cause, however many the kind makes (keyOf).
    const isOneOfMany = specOf(p.kind)?.makes && !p.recipients.length;
    const when = startInvitedTo(p) ?? null;
    const others: EffectRow[] = [];
    let failed: EffectRow | undefined;
    for (let nth = 0; ; nth++) {
      const key = keyOf(cause, p, digest, nth);
      const found =
        rowFor(EARLIER, { cause, key, digest, kind: p.kind, recipients: JSON.stringify(p.recipients), when }) ??
        rowFor(CARD_LIKE, { digest });
      if (!found) {
        if (failed) return { earlier: failed };
        return others.length && !this.answered.has(digest) ? { others } : { key };
      }
      const earlier = lastVersion(found);
      const isSame = [found.digest, earlier.digest].includes(digest);
      // One that failed certainly didn't happen, so it may have been done since, at a later place.
      if (!isOneOfMany || (isSame && earlier.state !== 'failed')) return { earlier };
      // And one that this try knows to have failed may be tried once more.
      if (this.known.has(earlier.id)) continue;
      if (isSame) failed = earlier;
      else if (!this.known.has(found.id)) others.push(earlier);
    }
  }

  private write(p: Proposed, reason: string | undefined, now: number): Written {
    const digest = digestFor(p);
    const place = this.placeOf(p, digest);
    if (!('key' in place)) {
      this.answered.add(digest);
      if ('others' in place) return { isNew: false, told: alreadyOne(place.others, now) };
      return { isNew: false, row: place.earlier, told: already(place.earlier, now) };
    }
    const why = reason ?? p.asks;
    const decided: Decided = why === undefined ? this.judged(p, now) : { state: 'waiting', why: inOrdinaryLine(why) };
    const waiting = decided.state === 'waiting' ? this.cardsInTheWay(now) : undefined;
    if (waiting) return { isNew: false, told: tooMany(waiting, p) };
    const { cause } = this.source;
    return { isNew: true, row: proposeRow(p, { ...this.origins(p), cause, key: place.key, ...decided }, now) };
  }

  /** What decide() says of it, as the row then starts. */
  private judged(p: Proposed, now: number): Decided {
    const { kind, scope, recipients, control, content = control, until, notBefore = now } = p;
    const world = { ...worldNow(now, this.source.model()), running: readState().running };
    const mission = this.source.mission ?? null;
    const decision = decide({ kind, scope, recipients, control, content, mission }, world);
    if (decision.do === 'ask') return { state: 'waiting', why: decision.why };
    const { grant } = decision;
    if (decision.do === 'run') return { state: 'held', due: now, by: 'grant', grant };
    const due = quietEnds(readConfig(configPath()), now) + decision.ms;
    if (until !== undefined && Math.max(due, notBefore) >= until) return { state: 'waiting', why: GOES_TOO_LATE };
    return { state: 'held', due, by: 'grant', grant };
  }

  /** How many cards wait when there is no place for one more, of this run or in all. Else undefined. */
  private cardsInTheWay(now: number): number | undefined {
    const { run, cause } = this.source;
    const all = countOf(CARDS, { now });
    if (all >= NUMBERS.cards.all) return all;
    if (run === undefined) return undefined; // code proposes these, and has limits of its own
    const ofRun = countOf(CARDS_OF_RUN, { now, run, cause });
    return ofRun < NUMBERS.cards.run ? undefined : ofRun;
  }

  /**
   * Writes a row the owner, or a rule of theirs, has said yes to. When they changed the call first, the changed one has
   * its place and its people, so it would have its key as well: it is named after the row it replaces, as the desk does.
   */
  private writeDecided(p: Proposed, by: 'owner' | 'rule', callId: string, now: number): EffectRow {
    const cause = this.causeOf(callId);
    const digest = digestFor(p);
    const edited = rowFor(EDITED_BEFORE, { cause });
    const key = edited ? keyAfter(edited.key, 'edit', digest) : keyOf(cause, p, digest, 0);
    return proposeRow(p, { ...this.origins(p), cause, key, after: edited?.id, state: 'held', due: now, by }, now);
  }
}

const isDue = ({ state, due }: EffectRow): boolean => state === 'held' && due !== null && due <= Date.now();

/** Takes back a row that was not begun, so that nobody does it later, and gives it as it then is. */
function notBegun(row: EffectRow, why: string): EffectRow {
  try {
    withdraw(row.id, why);
    return readEffect(row.id) ?? row;
  } catch {
    // It is still there for the keeper to do, if that can read it. So nobody can say that nothing will come of it.
    return { ...row, state: 'unknown', why };
  }
}

/** Does a row that is due, and gives it as it is afterwards. */
async function doNow(row: EffectRow, signal: AbortSignal): Promise<EffectRow> {
  let after: EffectRow;
  try {
    after = await runEffect(row.id, { now: Date.now, signal });
  } catch (e) {
    return notBegun(row, `Quail couldn't begin this: ${asSentence(e)}`); // it throws only when nothing was done
  }
  return whenEnded(after, signal);
}

/** The row once it has an end, for one that another quail took first. As it is, when that takes longer than it may. */
async function whenEnded(row: EffectRow, signal: AbortSignal): Promise<EffectRow> {
  const until = Date.now() + actTakes(row);
  let now = row;
  try {
    while (now.state === 'sending' && Date.now() < until && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
      now = readEffect(row.id) ?? now;
    }
  } catch {} // it can't be read just now, so what is known is that it began
  return now;
}

/** Stands for the run where no session makes the call. A tool's effect() may only read what the run is about. */
function noRun({ cause, mission, job, run }: EffectSource): BackgroundHost {
  return {
    run: { id: run ?? cause, purpose: 'initiative', ref: '', cause, mission, job, pieces: [], ownWords: '' },
    since: 0,
    finish: () => {},
    draft: async () => ({ problem: 'Only a session can write a draft.' }),
  };
}

/**
 * What a tool is asked with where no session makes the call. The desk asks with it too when it looks at a saved call
 * again: another context could give another card, and then no yes would count. It throws when the settings can't be read.
 */
export function contextWithoutSession(
  source: EffectSource,
  control: Label,
  signal: AbortSignal,
  config = readConfig(configPath()),
): ToolContext {
  const shared = sharedKinds(config);
  return {
    ...{ cwd: homedir(), config, signal, model: source.model(), hasRead: control, background: noRun(source) },
    carries: () => ({ holds: kindsIn(control), background: true, shared }),
    mayRead: (kind) => mayGet(false, { background: true, shared }, kind),
  };
}

const notMade = (output: string, summary = 'bad arguments'): Answered => ({ output, summary, isError: true });

/** The call as propose() takes it, with why the owner's rules ask about it; or what is answered when it can't be made. */
async function callOf(
  tool: ToolDef,
  given: { readonly [name: string]: Json },
  ctx: ToolContext,
  control: Label,
): Promise<{ p: Proposed; reason?: string } | Answered> {
  const parsed = parseArgs(tool, { ...given });
  if (!parsed.ok) return notMade(parsed.error);
  const args = (tool.fixArgs ? tool.fixArgs(parsed.args as never) : parsed.args) as Record<string, unknown>;
  const risk = typeof tool.risk === 'function' ? tool.risk(args as never, ctx) : tool.risk;
  const { rules } = unattendedSettings(ctx.config, ctx.cwd);
  const need = approvalFor(tool, args, risk, { rules, cwd: ctx.cwd, ctx, auto: false, allowed: new Set() });
  if (need.deny)
    return notMade(`Nothing was done: ${tool.name} is not allowed by ${need.deny}.`, 'blocked by permissions');
  const draft = tool.effect?.(args as never, ctx);
  if (!draft) return notMade(`Nothing was done: this call of ${tool.name} leaves nothing behind.`);
  if ('problem' in draft) return notMade(draft.problem);
  const refused = await tool.refusal?.(args as never, ctx);
  if (refused) return notMade(refused.output, refused.summary ?? 'not possible');
  const p = { ...draft, tool: draft.tool ?? tool.name, args: draft.args ?? (args as Proposed['args']), control };
  return { p, reason: need.reason ?? draft.asks };
}

/**
 * Makes a call as a background session would: the owner's rules first, then propose(). One `cause` is for one thing:
 * code that adds two reminders gives each a cause of its own, since a second one of a kind that `makes` is taken for the
 * first one in other words.
 */
export const proposeCall: ProposeCall = async (source, { tool: name, args, control }, reason, signal) => {
  const tool = effectTool(name);
  if (!tool) return notMade(`Nothing was done: quail has no tool ${name} that it could do this with.`, 'unknown tool');
  let call: Awaited<ReturnType<typeof callOf>>;
  try {
    call = await callOf(tool, args, contextWithoutSession(source, control, signal), control);
  } catch (e) {
    return notMade(`Nothing was done: ${asSentence(e)}`, 'not done');
  }
  return 'p' in call ? createActions(source).propose(call.p, reason ?? call.reason, signal) : call;
};
