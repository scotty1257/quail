import { REMEMBERED } from '../autonomy/label';
import type { Config, Mode } from '../config';
import { jsonObjectIn } from '../llm/nearjson';
import { fastModel } from '../models/providerstart';
import { getDb } from '../store/db';
import { activeRecords } from '../store/memory';
import { chatCarries, completeFast } from '../util/llm';

/** The profile's sections, in the order they are shown and sent. */
export const PROFILE_SECTIONS = ['identity', 'work', 'preferences', 'people', 'routines', 'goals'] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

/**
 * A short synthesis of everything quail remembers about the owner, rebuilt from the memories now and then. It rides
 * in the per-message context (never the system prompt, which must stay byte-stable): all of it in chat, a 400
 * character slice in code and ask.
 */
export interface Profile {
  sections: Record<ProfileSection, string>;
  builtAt: number;
  /** The newest memory event the profile was built from: staleness counts events after it. */
  fromEvents: number;
}

/** Memory events since the last build that make the profile worth rebuilding. */
const STALE_AFTER_EVENTS = 5;
const CHAT_CHARS = 1500;
const WORK_CHARS = 400;
/** The sections code and ask mode get: who the owner is and how they like to work, not their dog's name. */
const WORK_SECTIONS: readonly ProfileSection[] = ['identity', 'work', 'preferences'];

const profilePrompt = [
  'Write a short profile of the user for their personal assistant, from the facts below. Reply with JSON only.',
  'One field per section, each at most two plain sentences, empty when the facts say nothing about it:',
  '- identity: who they are (name, where they live, languages).',
  '- work: what they do and build, their tools and languages.',
  '- preferences: how they like things done and answered.',
  '- people: the people and pets in their life.',
  '- routines: what they do regularly.',
  '- goals: what they are working towards.',
  'Use only the facts given. Leave out passwords, keys and other secrets.',
].join('\n');

const newestEvent = () =>
  (getDb().prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM memory_events').get() as { n: number }).n;

/** A profile with every section empty: what there is to say about the owner when nothing is remembered. */
const emptySections = () => Object.fromEntries(PROFILE_SECTIONS.map((k) => [k, ''])) as Profile['sections'];

/**
 * Rebuild the profile from the active memories with one fast-model call, and store it. With nothing remembered the
 * profile is stored empty without a call: a model asked to describe no facts makes one up, and an owner who forgot
 * everything should not keep the old profile. `inUse` is the model of the session that asked, when one did
 * (SessionJob.inUse). Throws a sentence that names the model asked and what to check when the call fails or the reply
 * isn't a profile.
 */
export async function rebuildProfile(c: Config, inUse?: string): Promise<Profile> {
  const upto = newestEvent();
  const facts = activeRecords(300)
    .map((r) => `- (${r.kind}) ${r.text}`)
    .join('\n');
  const sections = facts ? await askForSections(c, facts, inUse) : emptySections();
  const profile: Profile = { sections, builtAt: Date.now(), fromEvents: upto };
  storeProfile(profile);
  return profile;
}

/** The model a rebuild asks, as an error names it, and how to have it ask another. */
function modelAsked(c: Config, inUse?: string) {
  const model = fastModel(c, inUse);
  if (model === c.models.fast)
    return {
      asked: `The fast model (${model})`,
      change: { first: 'Check models.fast in config.toml', or: 'pick another models.fast' },
    };
  return {
    asked: `The model in use (${model})`,
    change: { first: 'Switch with /model', or: 'switch with /model' },
  };
}

async function askForSections(c: Config, facts: string, inUse?: string): Promise<Profile['sections']> {
  const { asked, change } = modelAsked(c, inUse);
  const request = {
    temperature: 0.1,
    format: {
      type: 'object',
      properties: Object.fromEntries(PROFILE_SECTIONS.map((k) => [k, { type: 'string' }])),
      required: [...PROFILE_SECTIONS],
    },
    messages: [
      { role: 'system', content: profilePrompt },
      { role: 'user', content: facts },
    ],
  };
  let raw: string;
  try {
    // Memories, which belong to no conversation.
    raw = await completeFast(c, { ...request, carries: chatCarries(c, REMEMBERED) }, { inUse, holdsMoney: false });
  } catch (e) {
    const reason = (e as Error).message.trim().replace(/([^.!?])$/, '$1.');
    throw new Error(`${asked} couldn't build the profile. ${reason} ${change.first}, then try again.`);
  }
  const sections = parseSections(raw);
  if (!sections) throw new Error(`${asked} didn't return a profile. Try the rebuild again, or ${change.or}.`);
  return sections;
}

function parseSections(raw: unknown): Profile['sections'] | undefined {
  if (typeof raw !== 'string') return;
  const j = jsonObjectIn(raw);
  if (!j) return;
  const values = PROFILE_SECTIONS.map((k) => j[k]);
  if (values.some((v) => v !== undefined && typeof v !== 'string')) return;
  if (values.every((v) => v === undefined)) return;
  return Object.fromEntries(
    PROFILE_SECTIONS.map((k, i) => [k, ((values[i] as string) ?? '').trim()]),
  ) as Profile['sections'];
}

/** Store a profile (rebuildProfile, and sync pulling the cloud's). */
export function storeProfile(p: Profile): void {
  getDb()
    .prepare(
      `INSERT INTO memory_profile (id, sections, built_at, from_events) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET sections = excluded.sections, built_at = excluded.built_at,
       from_events = excluded.from_events`,
    )
    .run(JSON.stringify(p.sections), p.builtAt, p.fromEvents);
}

/** The stored profile, or undefined before the first build. */
export function storedProfile(): Profile | undefined {
  const r = getDb().prepare('SELECT sections, built_at, from_events FROM memory_profile WHERE id = 1').get() as
    | { sections: string; built_at: number; from_events: number }
    | undefined;
  if (!r) return;
  return { sections: JSON.parse(r.sections) as Profile['sections'], builtAt: r.built_at, fromEvents: r.from_events };
}

/** Whether STALE_AFTER_EVENTS or more memory events happened since the profile was built (or ever, without one). */
export function profileIsStale(): boolean {
  const from = storedProfile()?.fromEvents ?? 0;
  const n = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_events WHERE seq > ?').get(from) as { n: number }).n;
  return n >= STALE_AFTER_EVENTS;
}

const label = (k: ProfileSection) => k[0].toUpperCase() + k.slice(1);

/**
 * The profile as lines for the per-message context: every section in chat (at most 1500 characters), identity, work
 * and preferences in code and ask (at most 400). Empty when there is no profile or nothing in those sections.
 */
export function profileForPrompt(mode: Mode): string {
  const p = storedProfile();
  if (!p) return '';
  const chat = mode === 'chat';
  const keys = chat ? PROFILE_SECTIONS : WORK_SECTIONS;
  const text = keys
    .filter((k) => p.sections[k])
    .map((k) => `${label(k)}: ${p.sections[k]}`)
    .join('\n');
  const cap = chat ? CHAT_CHARS : WORK_CHARS;
  return text.length <= cap ? text : `${text.slice(0, cap - 1).trimEnd()}…`;
}
