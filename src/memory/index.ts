import type { Message } from 'ollama';
import { isHarnessMessage, stripContext } from '../attachments';
import type { Config } from '../config';
import { embed, listModels } from '../llm/client';
import { remoteModel } from '../llm/providers';
import * as store from '../store/db';
import type { MemoryRecord, MemorySource } from '../store/memory';
import * as journal from '../store/memory';
import { completeFast } from '../util/llm';
import { classifyFact, linkEntities } from './classify';

/** How long to wait before trying the embedding model again after a call failed for a passing reason. */
const EMBED_RETRY_MS = 60_000;

/**
 * Whether semantic memory is usable. A missing embedding model turns it off for the process (no point asking
 * again); any other failure (Ollama restarting, a timeout) only pauses it for EMBED_RETRY_MS.
 */
const embedState = { missing: false, retryAt: 0 };

/** Forget earlier embedding failures (for tests). */
export function resetEmbedState() {
  embedState.missing = false;
  embedState.retryAt = 0;
}

const embedPaused = () => embedState.missing || Date.now() < embedState.retryAt;

/** Whether the local server answers but doesn't have the embedding model. False when it can't be asked. */
async function embedModelMissing(c: Config): Promise<boolean> {
  const model = c.models.embed;
  if (remoteModel(model)) return false;
  try {
    const names = (await listModels(c.host)).map((m) => m.name);
    return !names.some((n) => n === model || n === `${model}:latest`);
  } catch {
    return false;
  }
}

async function noteEmbedResult(c: Config, ok: boolean) {
  if (ok) {
    embedState.retryAt = 0;
    return;
  }
  if (await embedModelMissing(c)) embedState.missing = true;
  else embedState.retryAt = Date.now() + EMBED_RETRY_MS;
}

async function embedOne(c: Config, text: string): Promise<number[] | undefined> {
  if (!c.models.embed || embedPaused()) return; // no embedding model set: keyword recall only
  const v = await embed(c.host, c.models.embed, [text]);
  await noteEmbedResult(c, !!v);
  return v?.[0];
}

/**
 * Cosine similarity, or undefined when the vectors differ in length: a memory embedded by an earlier embedding
 * model can't be compared with the current one, and a score over the shared prefix is meaningless.
 */
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number | undefined {
  if (a.length !== b.length) return;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Remove a leading "the user", "user" or the user's own name (taken literally, never as a pattern). */
function dropSubject(s: string, name: string): string {
  const prefixes = ['the user', 'user', ...(name ? [name.toLowerCase()] : [])];
  for (const p of prefixes) {
    const m = s.startsWith(p) ? /^\s+/.exec(s.slice(p.length)) : null;
    if (m) return s.slice(p.length + m[0].length);
  }
  return s;
}

/**
 * Normalise for comparison: drop a leading name/"The user", punctuation and case. `#` and `+` are kept ("C#" is not
 * "C"), and so is a `.` or `,` between two digits ("7.5 kg" is not "75 kg"); other punctuation goes.
 */
const norm = (s: string, name = '') =>
  dropSubject(s.toLowerCase(), name)
    .replace(/[^\p{L}\p{N} #+.,]|(?<!\d)[.,]|[.,](?!\d)/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Compare a new fact with what's remembered. Embeddings shortlist candidates (cosine is fooled by
 * "metric" vs "imperial"), then the fast model judges: same fact, an update of it, or unrelated.
 */
async function findDuplicate(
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
    .map((m) => ({ m, score: m.embedding ? cosine(v, m.embedding) : undefined }))
    .filter((x): x is { m: (typeof all)[number]; score: number } => x.score !== undefined && x.score >= 0.55)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (!candidates.length) return;

  const raw = await completeFast(c, {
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
    // Small models often get the index wrong. A wrong guess on "update" deletes an unrelated fact, while keeping a
    // duplicate is recoverable, so the closest candidate is used for a bad index only when it is the sole one.
    const hit = candidates[j.match - 1] ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!hit) return;
    const { embedding: _e, ...memory } = hit.m;
    return { memory, relation: j.relation };
  } catch {
    return;
  }
}

/**
 * Save a fact. A duplicate returns the memory that already says it; an update supersedes the fact it changes (the
 * old one stays in history). A new fact is classified (kind, sensitivity, who it names) before it is saved.
 */
export async function saveMemory(
  c: Config,
  text: string,
  opts: { source?: MemorySource; sessionId?: string } = {},
): Promise<MemoryRecord> {
  const v = await embedOne(c, text);
  const found = await findDuplicate(c, text, v);
  if (found?.relation === 'duplicate') {
    const existing = journal.recordById(found.memory.id);
    if (existing) return existing;
  }
  const shape = await classifyFact(c, text);
  const input = {
    text,
    kind: shape.kind,
    sensitive: shape.sensitive,
    source: opts.source ?? 'user',
    sessionId: opts.sessionId,
  };
  const old = found?.relation === 'update' ? journal.recordById(found.memory.id) : undefined;
  const record = old ? journal.supersedeRecord(old.uid, input) : journal.addRecord(input);
  if (v) store.setMemoryEmbedding(record.id, v);
  linkEntities(record.uid, shape.entities);
  return record;
}

/** Embed any memories saved before the embedding model was available. */
export async function backfillEmbeddings(c: Config) {
  const missing = store.memoriesWithEmbeddings().filter((m) => !m.embedding);
  if (!c.models.embed || !missing.length || embedPaused()) return;
  const vecs = await embed(
    c.host,
    c.models.embed,
    missing.map((m) => m.text),
  );
  await noteEmbedResult(c, !!vecs);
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
      if (score !== undefined && score > 0.35) scored.set(m.id, { m, score });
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
  const chosen = await chooseForPrompt(c, userText);
  // Use counts feed the Memory page (what quail actually leans on); a failure here must not cost the turn.
  try {
    journal.markUsed(chosen.flatMap((m) => journal.recordById(m.id)?.uid ?? []));
  } catch {}
  return chosen;
}

async function chooseForPrompt(c: Config, userText: string): Promise<store.Memory[]> {
  const all = store.allMemories(500);
  if (all.length <= 25) return all;
  const relevant = await recall(c, userText, 12);
  const recent = all.slice(0, 8);
  const seen = new Set<number>();
  return [...relevant, ...recent].filter((m) => !seen.has(m.id) && seen.add(m.id));
}

/**
 * The instructions for picking memories out of a chat. Facts about the person only: memories ride on every later
 * chat's <context>, and saved coding notes ("has an NVIDIA API key in .zshrc") once sent a model reading ~/.zshrc for
 * a key while it built an unrelated web page.
 */
const suggestPrompt = (known: string) =>
  [
    'Extract durable facts about the USER from this conversation that would help a personal assistant in future chats: identity, preferences, relationships, routines, goals.',
    'Write each as one short third-person sentence ("Prefers metric units.").',
    'Only facts the user stated or clearly implied about themselves.',
    'Skip technical details of the work in the conversation: code, files, bugs, tools, configuration, and where keys or secrets are kept.',
    'Skip anything temporary, trivial, about the assistant, or already known.',
    'Return at most 8; return an empty list if nothing qualifies.',
    '',
    'Already known:',
    known,
  ].join('\n');

/**
 * A message's text for the transcript. The <context> block the harness puts in front of a user message can be longer
 * than the cap, so it is stripped first; otherwise the cap would keep the block and cut off what the user typed.
 */
function transcriptText(m: Message): string {
  const text = m.role === 'user' ? stripContext(m.content) : m.content;
  return text.slice(0, 1500);
}

/** Look back over a conversation and propose facts worth remembering (the user approves them). */
export async function suggestMemories(c: Config, messages: Message[]): Promise<string[]> {
  const transcript = messages
    .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content))
    .filter((m) => m.role !== 'user' || !isHarnessMessage(m.content))
    .map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${transcriptText(m)}`)
    .join('\n')
    .slice(-12000);
  const known =
    store
      .allMemories(200)
      .map((m) => `- ${m.text}`)
      .join('\n') || '(none)';
  const raw = await completeFast(c, {
    temperature: 0.1,
    format: {
      type: 'object',
      properties: { facts: { type: 'array', items: { type: 'string' } } },
      required: ['facts'],
    },
    messages: [
      {
        role: 'system',
        content: suggestPrompt(known),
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
    return out.slice(0, 8);
  } catch {
    return [];
  }
}
