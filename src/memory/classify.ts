import type { Config } from '../config';
import { getDb } from '../store/db';
import { MEMORY_KINDS, type MemoryKind, type MemoryRecord, recordByUid } from '../store/memory';
import { completeFast } from '../util/llm';

export type EntityKind = 'person' | 'place' | 'organisation' | 'project' | 'pet' | 'thing';
const ENTITY_KINDS: readonly EntityKind[] = ['person', 'place', 'organisation', 'project', 'pet', 'thing'];

/** What kind of fact a memory is, whether it is sensitive, and who or what it names. */
export interface FactShape {
  kind: MemoryKind;
  sensitive: boolean;
  entities: { name: string; kind: EntityKind }[];
}

const FALLBACK: FactShape = { kind: 'fact', sensitive: false, entities: [] };

const classifyPrompt = [
  'You sort facts about a user for their personal assistant. Reply with JSON only.',
  'kind is one of:',
  '- identity: who they are (name, job, age, where they live, languages).',
  '- preference: what they like, dislike or want done a certain way.',
  '- relationship: people and pets in their life.',
  '- routine: what they do regularly.',
  '- goal: what they are working towards.',
  '- project: something they are building or organising.',
  '- fact: anything else.',
  'sensitive is true for health, money, sexuality, religion, politics, legal trouble or a precise home address.',
  'entities are the named people, pets, places, organisations and projects the fact mentions, with their kind',
  '(person, place, organisation, project, pet or thing). Leave out the user themselves. Empty list when none.',
].join('\n');

/**
 * Sort a fact with the fast model. Any failure (no server, junk JSON, an unknown kind) gives a plain `fact` with no
 * entities: classification only labels a memory, so it never stops one being saved.
 */
export async function classifyFact(c: Config, text: string): Promise<FactShape> {
  let raw: unknown;
  try {
    raw = await completeFast(c, {
      temperature: 0,
      format: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...MEMORY_KINDS] },
          sensitive: { type: 'boolean' },
          entities: {
            type: 'array',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, kind: { type: 'string', enum: [...ENTITY_KINDS] } },
              required: ['name', 'kind'],
            },
          },
        },
        required: ['kind', 'sensitive', 'entities'],
      },
      messages: [
        { role: 'system', content: classifyPrompt },
        { role: 'user', content: text },
      ],
    });
  } catch {
    return FALLBACK;
  }
  return typeof raw === 'string' ? parseShape(raw) : FALLBACK;
}

function parseShape(raw: string): FactShape {
  let j: { kind?: unknown; sensitive?: unknown; entities?: unknown };
  try {
    j = JSON.parse(raw);
  } catch {
    return FALLBACK;
  }
  if (!j || typeof j !== 'object') return FALLBACK;
  if (!MEMORY_KINDS.includes(j.kind as MemoryKind) || typeof j.sensitive !== 'boolean') return FALLBACK;
  if (!Array.isArray(j.entities)) return FALLBACK;
  const entities = j.entities.flatMap((e: { name?: unknown; kind?: unknown }) =>
    e && typeof e.name === 'string' && e.name.trim() && ENTITY_KINDS.includes(e.kind as EntityKind)
      ? [{ name: e.name.trim().slice(0, 80), kind: e.kind as EntityKind }]
      : [],
  );
  return { kind: j.kind as MemoryKind, sensitive: j.sensitive, entities };
}

/**
 * Link a memory to the entities it names. Names match case-insensitively, so "Pepper" and "pepper" are one entity;
 * the first spelling seen is kept.
 */
export function linkEntities(memoryUid: string, entities: FactShape['entities']): void {
  const db = getDb();
  for (const e of entities) {
    db.prepare('INSERT OR IGNORE INTO memory_entities (name, kind) VALUES (?, ?)').run(e.name, e.kind);
    const row = db.prepare('SELECT id FROM memory_entities WHERE name = ? COLLATE NOCASE').get(e.name) as {
      id: number;
    };
    db.prepare('INSERT OR IGNORE INTO memory_entity_links (memory_uid, entity_id) VALUES (?, ?)').run(
      memoryUid,
      row.id,
    );
  }
}

/** Entities with how many active memories mention each, most mentioned first. Entities with none are left out. */
export function entitiesWithCounts(): { id: number; name: string; kind: string; memories: number }[] {
  return getDb()
    .prepare(
      `SELECT e.id, e.name, e.kind, COUNT(m.id) AS memories FROM memory_entities e
       JOIN memory_entity_links l ON l.entity_id = e.id
       JOIN memories m ON m.uid = l.memory_uid AND m.status = 'active'
       GROUP BY e.id ORDER BY memories DESC, e.name COLLATE NOCASE`,
    )
    .all() as unknown as { id: number; name: string; kind: string; memories: number }[];
}

/** The active memories that mention an entity, newest first. */
export function recordsAbout(entityId: number): MemoryRecord[] {
  const uids = getDb()
    .prepare(
      `SELECT m.uid FROM memory_entity_links l JOIN memories m ON m.uid = l.memory_uid
       WHERE l.entity_id = ? AND m.status = 'active' ORDER BY m.created DESC, m.id DESC`,
    )
    .all(entityId) as { uid: string }[];
  return uids.flatMap(({ uid }) => recordByUid(uid) ?? []);
}
