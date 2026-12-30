import { z } from 'zod';
import type { Config } from '../config';
import {
  activeRecords,
  applyEvent,
  deviceName,
  editRecord,
  eventsAfter,
  forgetRecord,
  MEMORY_KINDS,
  type MemoryEvent,
  type MemoryRecord,
  newestUndoable,
  recordById,
  recordByUid,
  recordHistory,
  undoLastEvent,
  undoNewest,
} from '../store/memory';
import { literalMarkdown } from '../util/literalmarkdown';
import { NO_SESSION } from '../util/llm';
import { entitiesWithCounts } from './classify';
import { searchEpisodes } from './episodes';
import { recall } from './index';
import { PROFILE_SECTIONS, type Profile, rebuildProfile, storedProfile } from './profile';
import { syncMemory, syncSummary } from './sync';

/**
 * What a /memory subcommand produced: Markdown for the transcript, or a one-line notice. What the owner or a model wrote
 * is put in the Markdown with literalMarkdown, so that it shows as it was saved; a notice is plain text.
 */
export interface MemoryCommandResult {
  markdown?: string;
  notice?: { text: string; tone: 'ok' | 'info' | 'error' };
}

/**
 * Where an answer is read, which decides how the commands it names are typed: in a conversation, on the page about
 * memory, which has no place to type them, or in a shell.
 */
export type ReadIn = 'conversation' | 'page' | 'shell';

/** A memory command as it is typed there: `/memory undo`, or `quail memory undo`. */
const typed = (at: ReadIn, words: string) => `${at === 'shell' ? 'quail memory' : '/memory'} ${words}`;

/** Where the ids are, after a sentence about one that isn't. */
const shown = (at: ReadIn) => (at === 'shell' ? `${typed(at, 'list')} shows them.` : '/memory lists them.');

/** What to do to undo the last change to memory `id`. A shell takes `#12` for a comment, and would undo another change. */
function undoStep(at: ReadIn, id: number | undefined): string {
  if (at === 'shell') return `run ${typed(at, `undo ${id}`)}`;
  return `type ${typed(at, `undo #${id}`)}${at === 'page' ? ' in a conversation' : ''}`;
}

const ACTIONS =
  'search <text> · edit <id> <text> · forget <id> · undo [id] · history <id> · profile [rebuild] · people · sync';
const usage = (at: ReadIn) =>
  at === 'shell'
    ? `${typed(at, 'list')} · add <fact> · ${ACTIONS} · export [path] · import <path>`
    : `/memory · ${ACTIONS}`;

const day = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const ok = (text: string): MemoryCommandResult => ({ notice: { text, tone: 'ok' } });
const info = (text: string): MemoryCommandResult => ({ notice: { text, tone: 'info' } });
const error = (text: string): MemoryCommandResult => ({ notice: { text, tone: 'error' } });

/** A memory by the `#12` or `12` the lists show. */
function byId(arg: string | undefined): MemoryRecord | undefined {
  const id = Number(arg?.replace(/^#/, ''));
  return Number.isInteger(id) && id > 0 ? recordById(id) : undefined;
}

/** Where a fact came from, for the list: who saved it, which conversation, and the sensitive flag. */
function provenance(r: MemoryRecord): string {
  const bits = [
    r.source === 'auto' ? 'auto' : r.source === 'tool' ? 'saved by the model' : r.source === 'import' ? 'imported' : '',
    r.sessionId ? `from ${r.sessionId.slice(0, 8)}` : '',
    r.sensitive ? 'sensitive' : '',
  ].filter(Boolean);
  return bits.length ? ` _${bits.join(' · ')}_` : '';
}

/** The most memories /memory prints, and the most matches a search does: a transcript is no place for thousands. */
const LISTED = 500;
const MATCHES = 12;

function list(at: ReadIn): MemoryCommandResult {
  const all = activeRecords();
  const records = all.slice(0, LISTED);
  if (!records.length) return { markdown: "_No memories yet. Tell me about yourself and I'll remember what matters._" };
  const groups = MEMORY_KINDS.flatMap((kind) => {
    const of = records.filter((r) => r.kind === kind);
    if (!of.length) return [];
    return [
      `**${title(kind)}**\n${of.map((r) => `- ${literalMarkdown(r.text)} \`#${r.id}\`${provenance(r)}`).join('\n')}`,
    ];
  });
  if (all.length > LISTED)
    groups.push(
      `_These are the newest ${LISTED} of ${all.length}. \`${typed(at, 'search <text>')}\` looks through all of them._`,
    );
  return {
    markdown: `**What I remember** _(\`${typed(at, 'forget <id>')}\`, \`${typed(at, 'undo')}\`)_\n\n${groups.join('\n\n')}`,
  };
}

async function search(c: Config, q: string, at: ReadIn, holdsMoney: boolean): Promise<MemoryCommandResult> {
  if (!q) return error(`Usage: ${typed(at, 'search <text>')}`);
  // One more than is shown, to know whether there were more.
  const found = await recall(c, q, MATCHES + 1, holdsMoney);
  const facts = found.slice(0, MATCHES);
  const past = searchEpisodes(q, 5);
  if (!facts.length && !past.length) return info(`Nothing about "${q}".`);
  const parts = [];
  if (facts.length) parts.push(facts.map((m) => `- ${literalMarkdown(m.text)} \`#${m.id}\``).join('\n'));
  if (found.length > MATCHES) parts.push(`_These are the ${MATCHES} closest. Add a word to narrow it down._`);
  if (past.length)
    parts.push(
      `**Past conversations**\n${past.map((e) => `- \`${e.sessionId.slice(0, 8)}\` ${literalMarkdown(e.title)} — ${literalMarkdown(e.summary)} _(${day(e.at)})_`).join('\n')}`,
    );
  return { markdown: parts.join('\n\n') };
}

const OP_WORDS: Record<MemoryEvent['op'], string> = {
  add: 'added',
  edit: 'edited',
  supersede: 'replaced',
  delete: 'forgotten',
  restore: 'restored',
};

function history(arg: string | undefined, at: ReadIn): MemoryCommandResult {
  const r = byId(arg);
  if (!r) return error(`No memory ${arg ?? ''}. ${shown(at)}`.replace('  ', ' '));
  const lines = recordHistory(r.uid).map(
    (e) =>
      `- ${day(e.at)} ${OP_WORDS[e.op]}: ${literalMarkdown(e.record.text)}${e.origin !== deviceName() ? ` _(on ${literalMarkdown(e.origin)})_` : ''}`,
  );
  return { markdown: `**History of #${r.id}**\n${lines.join('\n')}` };
}

/** What an undone event was, in words: "the update to "Lives in Porto."". */
function undoneWhat(e: MemoryEvent): string {
  const t = `"${e.record.text}"`;
  if (e.op === 'add') return `saving ${t}`;
  if (e.op === 'edit') return `the edit to ${t}`;
  if (e.op === 'supersede') return `the update to ${t}`;
  if (e.op === 'delete') return `forgetting ${t}`;
  return `restoring ${t}`;
}

/**
 * The change that `/memory undo #12` was last said to undo, by the memory's uid. A sync can bring another change to that
 * memory in between, and the command can be sent twice: the owner hears about a change before it is taken back.
 */
const named = new Map<string, string>();

/** Names a change, so that `/memory undo #12` undoes that one, and returns what to type for it. */
function stepFor(e: MemoryEvent, at: ReadIn): string {
  named.set(e.memoryUid, e.uid);
  return undoStep(at, recordByUid(e.memoryUid)?.id);
}

/** How to undo a change made under another name, which `/memory undo` alone leaves as it is. */
const offerToUndo = (e: MemoryEvent, at: ReadIn): string =>
  `was made under the name ${e.origin}. To undo it, ${stepFor(e, at)}.`;

/**
 * Undo the newest change made under this device's name. Changes from before the database kept one name (#380) can carry
 * another hostname of this Mac. They look like another device's, so the answer names the newest of those, and the
 * owner says whether to undo it (#495).
 */
export function undoOwnChange(at: ReadIn = 'conversation'): MemoryCommandResult {
  const own = undoLastEvent(deviceName());
  const other = newestUndoable();
  if (own && other && other.seq > own.seq)
    return ok(`Undid ${undoneWhat(own)}. A newer change, ${undoneWhat(other)}, ${offerToUndo(other, at)}`);
  if (own) return ok(`Undid ${undoneWhat(own)}`);
  if (!other) return info('Nothing to undo.');
  return info(
    `Nothing to undo under this device's name, ${deviceName()}. The last change, ${undoneWhat(other)}, ${offerToUndo(other, at)}`,
  );
}

/** The newest change to the memory that replaced this one in `e`, when that came after `e`. */
function laterChange(e: MemoryEvent): MemoryEvent | undefined {
  if (e.op !== 'supersede' || !e.record.supersededBy) return;
  const last = newestUndoable({ memoryUid: e.record.supersededBy });
  return last && last.seq > e.seq ? last : undefined;
}

/**
 * Undo the newest change to one memory, whichever device made it. When a replacement has changed since, that goes first:
 * undoing the older one alone would bring "Lives in Porto." back beside "Lives in Madrid.".
 */
function undoChangeTo(r: MemoryRecord, at: ReadIn): MemoryCommandResult {
  const only = { memoryUid: r.uid };
  const e = newestUndoable(only);
  if (!e) return info(`Nothing to undo for #${r.id}.`);
  const isAnother = named.has(r.uid) && named.get(r.uid) !== e.uid;
  named.set(r.uid, e.uid);
  if (isAnother)
    return info(
      `Nothing was undone: the last change to #${r.id} is now ${undoneWhat(e)}. To undo that one, ${undoStep(at, r.id)} again.`,
    );
  const later = laterChange(e);
  if (later)
    return info(
      `Nothing was undone: after ${undoneWhat(e)} came ${undoneWhat(later)}. To undo that one first, ${stepFor(later, at)}.`,
    );
  undoNewest(only);
  return ok(`Undid ${undoneWhat(e)}`);
}

export function profileMarkdown(p: Profile | undefined, at: ReadIn = 'conversation'): string {
  if (!p)
    return `_No profile yet. quail builds one once it knows a few things about you (\`${typed(at, 'profile rebuild')}\`)._`;
  const lines = PROFILE_SECTIONS.filter((k) => p.sections[k]).map(
    (k) => `- **${title(k)}**: ${literalMarkdown(p.sections[k] ?? '')}`,
  );
  return `**About you** _(built ${day(p.builtAt)})_\n\n${lines.join('\n') || '_Empty._'}`;
}

function people(): MemoryCommandResult {
  const all = entitiesWithCounts();
  if (!all.length) return info('No people or things named in memories yet.');
  const lines = all.map(
    (e) => `- ${literalMarkdown(e.name)} _(${e.kind}, ${e.memories} ${e.memories === 1 ? 'memory' : 'memories'})_`,
  );
  return { markdown: `**People and things**\n\n${lines.join('\n')}` };
}

/**
 * /memory and its subcommands, shared by the terminal, the CLI and (through the command host) the browser. `args` are
 * the words after /memory, `at` is where the answer is read, and `job` tells of the conversation it was typed in.
 */
export async function runMemoryCommand(
  c: Config,
  args: string[],
  at: ReadIn = 'conversation',
  job = NO_SESSION,
): Promise<MemoryCommandResult> {
  const [sub = '', ...rest] = args;
  switch (sub) {
    case '':
    case 'list':
      return list(at);
    case 'search':
      return search(c, rest.join(' ').trim(), at, job.holdsMoney);
    case 'edit': {
      const r = byId(rest[0]);
      const text = rest.slice(1).join(' ').trim();
      if (!rest[0] || !text) return error(`Usage: ${typed(at, 'edit <id> <new text>')}`);
      if (r?.status !== 'active') return error(`No memory #${rest[0].replace(/^#/, '')}. ${shown(at)}`);
      editRecord(r.uid, text);
      return ok(`Changed #${r.id}: ${text}`);
    }
    case 'forget':
    case 'rm': {
      const r = byId(rest[0]);
      if (!r || !forgetRecord(r.uid)) return error(`No memory ${rest[0] ?? ''} to forget. ${shown(at)}`);
      return ok(`Forgot #${r.id}. ${typed(at, 'undo')} brings it back.`);
    }
    case 'undo': {
      if (!rest[0]) return undoOwnChange(at);
      const r = byId(rest[0]);
      return r ? undoChangeTo(r, at) : error(`No memory ${rest[0]}. ${shown(at)}`);
    }
    case 'history':
      return history(rest[0], at);
    case 'profile':
      if (rest[0] === 'rebuild') {
        try {
          return { markdown: profileMarkdown(await rebuildProfile(c, job.inUse), at) };
        } catch (e) {
          return error((e as Error).message);
        }
      }
      return { markdown: profileMarkdown(storedProfile(), at) };
    case 'people':
      return people();
    case 'sync':
      return { notice: syncSummary(await syncMemory(c), c.memory.remote) };
    default:
      return error(`Unknown: ${typed(at, sub)}. Try ${usage(at)}`);
  }
}

/** The whole journal as JSON lines, oldest first: `quail memory export`. */
export function exportJournal(): string {
  const out: string[] = [];
  for (let after = 0; ; ) {
    const page = eventsAfter(after, 1000);
    if (!page.length) break;
    for (const e of page) out.push(JSON.stringify(e));
    after = page[page.length - 1].seq;
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

const recordSchema = z.object({
  id: z.number(),
  uid: z.string().min(1),
  text: z.string(),
  kind: z.enum(MEMORY_KINDS as [string, ...string[]]),
  source: z.enum(['user', 'auto', 'tool', 'import']),
  sessionId: z.string().nullable(),
  sensitive: z.boolean(),
  status: z.enum(['active', 'superseded', 'deleted']),
  supersededBy: z.string().nullable(),
  created: z.number(),
  updated: z.number(),
  lastUsed: z.number().nullable(),
  uses: z.number(),
});

/** One journal event as sync and import accept it. Anything else is refused, never half-applied. */
export const memoryEventSchema = z.object({
  seq: z.number(),
  uid: z.string().min(1),
  memoryUid: z.string().min(1),
  op: z.enum(['add', 'edit', 'supersede', 'delete', 'restore']),
  at: z.number(),
  origin: z.string(),
  record: recordSchema,
  synced: z.boolean(),
});

/**
 * Apply an exported journal (`quail memory import`). Each event goes through applyEvent, so importing the same file
 * twice changes nothing. Imported events count as unsynced, so a configured cloud receives them. Lines that aren't
 * events are skipped and counted.
 */
export function importJournal(text: string): { applied: number; duplicates: number; skipped: number } {
  const counts = { applied: 0, duplicates: 0, skipped: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      counts.skipped++;
      continue;
    }
    const e = memoryEventSchema.safeParse(parsed);
    if (!e.success) {
      counts.skipped++;
      continue;
    }
    const result = applyEvent({ ...(e.data as MemoryEvent), synced: false });
    if (result === 'applied') counts.applied++;
    else counts.duplicates++;
  }
  return counts;
}
