import { type Grant, TELLABLE } from './grant';
import { specOf } from './kinds';
import { type DataKind, kindsIn, type Label, others, unseenBy, type Writer } from './label';

/** A proposed effect, as code describes it. */
export interface Call {
  readonly kind: string;
  readonly scope: string;
  /** Everyone but the owner who will see it, in lower case. */
  readonly recipients: readonly string[];
  /** All the session had read when it made the call. */
  readonly control: Label;
  /** What the effect carries: a draft row's own label, else the same as `control`. */
  readonly content: Label;
  readonly mission: string | null;
}

/** What decide() may know of the world, read in one transaction (worldNow in src/store/assistant.ts). */
export interface World {
  readonly now: number;
  /** False with no `running` row: paused, never started, or the database was replaced. */
  readonly running: boolean;
  readonly grants: readonly Grant[];
  /** Effects this grant, and those it took the place of, let through in the last 24 hours. */
  used(grant: number): number;
  /** The same for all grants. */
  readonly usedAll: number;
  readonly perDay: number;
  /** The owner stopped one of this kind and place in the last 24 hours. */
  stopped(kind: string, scope: string): boolean;
  /** It has done enough of these well, with today's model, to wait the short time (record.ts). */
  trusted(grant: number): boolean;
  readonly holdMs: { readonly trial: number; readonly trusted: number };
}

export type Rule =
  | 'unknown-kind'
  | 'always-asks'
  | 'paused'
  | 'no-grant'
  | 'writers'
  | 'tells'
  | 'stopped'
  | 'limit'
  | 'day-limit';

export type Decision =
  | { do: 'run'; grant: number }
  | { do: 'hold'; grant: number; ms: number }
  | { do: 'ask'; rule: Rule; why: string };

const ask = (rule: Rule, why: string): Decision => ({ do: 'ask', rule, why });

/** Who wrote it, for a sentence: "ana@example.com", "a web page". */
export function named(w: Writer): string {
  if (w.startsWith('mail:') || w.startsWith('message:') || w.startsWith('event:')) return w.slice(w.indexOf(':') + 1);
  if (w.startsWith('domain:')) return `someone at ${w.slice(7)}`;
  if (w.startsWith('site:')) return `a web page (${w.slice(5)})`;
  if (w.startsWith('app:')) return `an app on your screen (${w.slice(4)})`;
  if (w.startsWith('mcp:')) return `the MCP server ${w.slice(4)}`;
  return w === 'memory' ? 'something quail remembered' : 'someone quail could not identify';
}

const YOURS: Record<DataKind, string> = {
  calendar: 'your calendar',
  mail: 'your mail',
  messages: 'your messages',
  screenText: 'what was on your screen',
  screenImages: 'pictures of your screen',
  audio: 'what was said near your Mac',
  files: 'your files',
  memory: 'what quail remembers about you',
  other: 'something quail could not sort',
};

/** The owner's data, for a sentence: "your calendar". */
export const yours = (k: DataKind): string => YOURS[k];

/**
 * Whether it goes out while nobody is named who would get it: a chat whose members can't be read. unseenBy() finds
 * nothing then, whatever it carries, so no standing yes may cover it. Of what can't be taken back only a skill has nobody
 * who sees it.
 */
export const toNobodyNamed = (c: Call): boolean =>
  specOf(c.kind)?.tier === 'hold' && c.kind !== 'skill.run' && !c.recipients.length;

/** Why this grant doesn't cover the call, or undefined when it does. */
function misfit(c: Call, g: Grant, undoable: boolean, w: World): Decision | undefined {
  const anyone = undoable && g.from === 'anyone';
  const allowed: readonly Writer[] = g.from === 'anyone' ? [] : g.from;
  const stranger = [...others(c.control), ...others(c.content)].find((x) => !anyone && !allowed.includes(x));
  if (stranger) return ask('writers', `It read words from ${named(stranger)}.`);
  const kept = unseenBy(c.content, c.recipients).find((k) => !TELLABLE.includes(k) || !g.mayTell.includes(k));
  if (kept) return ask('tells', `It may hold ${yours(kept)}, which ${c.recipients.join(', ')} has not seen.`);
  if (!(w.used(g.id) < Math.min(g.perDay, specOf(c.kind)?.perDay ?? 0)))
    return ask('limit', "Today's limit for this is used up.");
  return undefined;
}

/**
 * Whether a proposed effect happens now, waits a while first, or waits for the owner. The only place that says yes. It
 * sees the call and never what the model said about it, so no text can argue with it. Deny rules and every guard that
 * gives a reason to ask came before (approvalFor). Each limit is asked as "is it under", so a missing number asks too.
 */
export function decide(c: Call, w: World): Decision {
  const spec = specOf(c.kind);
  if (!spec) return ask('unknown-kind', 'Quail does not know this kind of action.');
  if (spec.tier === 'ask') return ask('always-asks', 'Quail always asks before this.');
  if (toNobodyNamed(c)) return ask('tells', "Quail can't tell who would get this.");
  if (!w.running) return ask('paused', 'The assistant is paused.');
  const live = w.grants.filter(
    (g) =>
      g.kind === c.kind && g.scope === c.scope && g.expires > w.now && (g.mission === null || g.mission === c.mission),
  );
  if (!live.length) return ask('no-grant', 'You have not said quail may do this by itself.');
  if (w.stopped(c.kind, c.scope)) return ask('stopped', 'You stopped one like it in the last day.');
  if (!(w.usedAll < w.perDay)) return ask('day-limit', "Today's limit for everything quail does by itself is used up.");
  let nearest: Decision | undefined;
  for (const g of live) {
    const not = misfit(c, g, spec.tier === 'undo', w);
    if (not) {
      nearest ??= not;
      continue;
    }
    if (spec.tier === 'undo') return { do: 'run', grant: g.id };
    return { do: 'hold', grant: g.id, ms: w.trusted(g.id) ? w.holdMs.trusted : w.holdMs.trial };
  }
  return nearest ?? ask('no-grant', 'You have not said quail may do this by itself.');
}

/**
 * Why a background session may not use the network for this look-up, or undefined when it may. The words of a search
 * leave the Mac, and what the session read could be in them.
 */
export function lookupProblem(read: Label, words: string, shared: readonly DataKind[]): string | undefined {
  const kinds = kindsIn(read);
  const kept = kinds.find((k) => !TELLABLE.includes(k) || !shared.includes(k));
  if (kept) return `it uses the network, and this session has read ${yours(kept)}`;
  if (kinds.length && words.length > 200) return 'its words are too long for a session that has read your calendar';
  return undefined;
}
