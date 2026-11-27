import type { Message } from 'ollama';
import { type Config, keepAlive, requestCtx } from './config';
import { complete, embed } from './llm/client';
import * as store from './store/db';

/** Remembers whether the embedding model is usable this process (avoids repeated failing calls). */
let embedOk: boolean | undefined;

async function embedOne(c: Config, text: string): Promise<number[] | undefined> {
  if (embedOk === false) return;
  const v = await embed(c.host, c.models.embed, [text]);
  embedOk = !!v;
  return v?.[0];
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Normalise for comparison: drop a leading name/"The user", punctuation and case. */
const norm = (s: string, name = '') =>
  s
    .toLowerCase()
    .replace(new RegExp(`^(the user|user${name ? `|${name.toLowerCase()}` : ''})\\s+`), '')
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Compare a new fact with what's remembered. Embeddings shortlist candidates (cosine is fooled by
 * "metric" vs "imperial"), then the fast model judges: same fact, an update of it, or unrelated.
 */
export async function findDuplicate(
  c: Config,
  text: string,
  vec?: number[],
): Promise<{ memory: store.Memory; relation: 'duplicate' | 'update' } | undefined> {
  const all = store.memoriesWithEmbeddings();
  const n = norm(text, c.userName);
  for (const m of all) if (norm(m.text, c.userName) === n) return { memory: m, relation: 'duplicate' };

  const v = vec ?? (await embedOne(c, text));
  if (!v) return;
  const candidates = all
    .filter((m) => m.embedding)
    .map((m) => ({ m, score: cosine(v, m.embedding!) }))
    .filter((x) => x.score >= 0.55)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (!candidates.length) return;

  const raw = await complete(c.host, {
    model: c.models.fast,
    numCtx: requestCtx(c, c.models.fast),
    keepAlive: keepAlive(c, c.models.fast),
    temperature: 0,
    format: {
      type: 'object',
      properties: {
        match: { type: 'integer' },
        relation: { type: 'string', enum: ['duplicate', 'update', 'different'] },
      },
      required: ['match', 'relation'],
    },
    messages: [
      {
        role: 'system',
        content:
          'You maintain a list of facts about a user. Compare the NEW fact with the EXISTING ones.\n' +
          'duplicate = an existing fact already says the same thing (the new one adds nothing important).\n' +
          'update = the new fact changes or contradicts an existing one (e.g. moved city, changed preference), so it should replace it.\n' +
          'different = the new fact is about something else, or adds new detail.\n' +
          'match = the number of the related existing fact (0 if different).\n' +
          'Examples: "Lives in Porto." vs NEW "Moved to Lisbon." → update. "Prefers metric units." vs NEW "Prefers imperial units." → update. ' +
          '"Has a beagle named Pepper." vs NEW "Has a dog called Pepper." → duplicate. "Has a beagle." vs NEW "Is vegetarian." → different.',
      },
      {
        role: 'user',
        content: `EXISTING:\n${candidates.map((x, i) => `${i + 1}. ${x.m.text}`).join('\n')}\n\nNEW: ${text}`,
      },
    ],
  }).catch(() => '');
  try {
    const j = JSON.parse(raw) as { match: number; relation: string };
    if (j.relation !== 'duplicate' && j.relation !== 'update') return;
    // Small models often get the index wrong; fall back to the closest candidate.
    const hit = candidates[j.match - 1] ?? candidates[0];
    const { embedding: _e, ...memory } = hit.m;
    return { memory, relation: j.relation };
  } catch {
    return;
  }
}

/** Save a fact. Skips duplicates; replaces a fact it updates. Returns the id that now holds it. */
export async function saveMemory(c: Config, text: string): Promise<number> {
  const v = await embedOne(c, text);
  const found = await findDuplicate(c, text, v);
  if (found?.relation === 'duplicate') return found.memory.id;
  if (found?.relation === 'update') store.deleteMemory(found.memory.id);
  const id = store.addMemory(text);
  if (v) store.setMemoryEmbedding(id, v);
  return id;
}

/** Embed any memories saved before the embedding model was available. */
export async function backfillEmbeddings(c: Config) {
  const missing = store.memoriesWithEmbeddings().filter((m) => !m.embedding);
  if (!missing.length || embedOk === false) return;
  const vecs = await embed(
    c.host,
    c.models.embed,
    missing.map((m) => m.text),
  );
  embedOk = !!vecs;
  vecs?.forEach((v, i) => {
    store.setMemoryEmbedding(missing[i].id, v);
  });
}

/**
 * Hybrid recall: semantic similarity when an embedding model is available, merged with
 * keyword (FTS) hits so exact names still match.
 */
export async function recall(c: Config, query: string, k = 8): Promise<store.Memory[]> {
  const scored = new Map<number, { m: store.Memory; score: number }>();
  const q = query.trim() ? await embedOne(c, query) : undefined;
  if (q) {
    for (const m of store.memoriesWithEmbeddings()) {
      if (!m.embedding) continue;
      const score = cosine(q, m.embedding);
      if (score > 0.35) scored.set(m.id, { m, score });
    }
  }
  store.searchMemories(query, k).forEach((m, i) => {
    const prev = scored.get(m.id);
    scored.set(m.id, { m, score: Math.max(prev?.score ?? 0, 0.6 - i * 0.02) + (prev ? 0.1 : 0) });
  });
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map(({ m: { id, text, created } }) => ({ id, text, created }));
}

/** Memories to put in the system prompt: everything when there are few, otherwise relevant + recent. */
export async function memoriesForPrompt(c: Config, userText: string): Promise<store.Memory[]> {
  const all = store.allMemories(500);
  if (all.length <= 25) return all;
  const relevant = await recall(c, userText, 12);
  const recent = all.slice(0, 8);
  const seen = new Set<number>();
  return [...relevant, ...recent].filter((m) => !seen.has(m.id) && seen.add(m.id));
}

/** Look back over a conversation and propose facts worth remembering (the user approves them). */
export async function suggestMemories(c: Config, messages: Message[]): Promise<string[]> {
  const transcript = messages
    .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content))
    .map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content.slice(0, 1500)}`)
    .join('\n')
    .slice(-12000);
  const known =
    store
      .allMemories(200)
      .map((m) => `- ${m.text}`)
      .join('\n') || '(none)';
  const raw = await complete(c.host, {
    model: c.models.fast,
    numCtx: requestCtx(c, c.models.fast),
    keepAlive: keepAlive(c, c.models.fast),
    temperature: 0.1,
    format: {
      type: 'object',
      properties: { facts: { type: 'array', items: { type: 'string' } } },
      required: ['facts'],
    },
    messages: [
      {
        role: 'system',
        content: `Extract durable facts about the USER from this conversation that would help a personal assistant in future chats: identity, preferences, relationships, projects, routines, goals. Write each as one short third-person sentence ("Prefers metric units."). Only facts the user stated or clearly implied about themselves. Skip anything temporary, trivial, about the assistant, or already known. Return at most 5; return an empty list if nothing qualifies.

Already known:
${known}`,
      },
      { role: 'user', content: transcript },
    ],
  });
  try {
    const facts = (JSON.parse(raw) as { facts: unknown }).facts;
    if (!Array.isArray(facts)) return [];
    const out: string[] = [];
    for (const f of facts) {
      if (typeof f !== 'string' || f.trim().length <= 3) continue;
      if ((await findDuplicate(c, f.trim()))?.relation === 'duplicate') continue;
      if (out.some((o) => norm(o) === norm(f))) continue;
      out.push(f.trim());
    }
    return out.slice(0, 5);
  } catch {
    return [];
  }
}
