import type { Message } from 'ollama';
import { isHarnessMessage } from '../agent/kind';
import type { StoredMessage } from '../agent/request';
import { typedWords } from '../attachments';
import { REMEMBERED } from '../autonomy/label';
import type { Config } from '../config';
import { embed, listModels, runsOnThisMac } from '../llm/client';
import { jsonObjectIn } from '../llm/nearjson';
import { remoteModel } from '../llm/providers';
import { type Carried, KeptBack } from '../llm/share';
import * as store from '../store/db';
import { folded } from '../store/match';
import type { MemoryRecord, MemorySource } from '../store/memory';
import * as journal from '../store/memory';
import { type CarryingJob, chatCarries, completeFast } from '../util/llm';
import { classifyFact, linkEntities } from './classify';
import { dropSubject, sameWording, topicMatch } from './similar';
import { NEVER_SAID, REVIEW_FACTS, soundsOneOff, WORTH_SAVING, worthReading } from './worth';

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

/**
 * The vector of `text`, or undefined when there is no embedding model to ask, or none that may have the text.
 * `holdsMoney` says that it comes from a conversation with the owner's money records.
 */
async function embedOne(
  c: Config,
  text: string,
  carries: Carried | undefined,
  holdsMoney: boolean,
): Promise<number[] | undefined> {
  if (!c.models.embed || embedPaused()) return; // no embedding model set: keyword recall only
  // Known before it is asked: a refusal says nothing of the model, which other conversations go on using.
  if (holdsMoney && !(await runsOnThisMac(c.host, c.models.embed))) return;
  let v: number[][] | undefined;
  try {
    v = await embed(c.host, c.models.embed, [text], carries, holdsMoney);
  } catch (e) {
    if (e instanceof KeptBack) return; // nothing is wrong with the model, so the next text is embedded as ever
    throw e;
  }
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

/**
 * Normalise for comparison: drop a leading name/"The user", punctuation and case. `#` and `+` are kept ("C#" is not
 * "C"), and so is a `.` or `,` between two digits ("7.5 kg" is not "75 kg"); other punctuation goes.
 */
const norm = (s: string, name = '') =>
  dropSubject(folded(s), name)
    .replace(/[^\p{L}\p{N} #+.,]|(?<!\d)[.,]|[.,](?!\d)/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Whether two facts say the same in the same words, give or take case, punctuation, the subject, an article or "is". */
const sameFact = (a: string, b: string, name = '') => norm(a, name) === norm(b, name) || sameWording(a, b, name);

/** How much of a fact's topic a memory must share before the fast model is asked whether they are the same. */
const SHARED_TOPIC = 0.5;

type Stored = ReturnType<typeof store.memoriesWithEmbeddings>[number];

/**
 * The up-to-three memories a new fact might repeat. With an embedding it is the nearest by meaning (cosine is fooled
 * by "metric" vs "imperial", hence the judge). Without one, the default, it is the memories sharing at least half
 * their topic words, the one sharing most words first, so a true rewording is not pushed out of the three by short
 * memories that share a single word. Before this, no embedding meant only an exact repeat was ever recognised, and
 * the journal filled with rewordings.
 */
function shortlist(c: Config, all: Stored[], text: string, v?: number[]): Stored[] {
  if (v) {
    return all
      .map((m) => ({ m, score: m.embedding ? cosine(v, m.embedding) : undefined }))
      .filter((x): x is { m: Stored; score: number } => x.score !== undefined && x.score >= 0.55)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((x) => x.m);
  }
  return all
    .map((m) => ({ m, ...topicMatch(text, m.text, c.userName) }))
    .filter((x) => x.coverage >= SHARED_TOPIC)
    .sort((a, b) => b.shared - a.shared || b.jaccard - a.jaccard)
    .slice(0, 3)
    .map((x) => x.m);
}

/**
 * Compare a new fact with what's remembered. The same words (give or take an article or "is") are a duplicate
 * without asking anyone. Otherwise a shortlist goes to the fast model, which judges: same fact, an update of it, or
 * unrelated.
 */
async function findDuplicate(
  c: Config,
  text: string,
  vec: number[] | undefined,
  job: CarryingJob,
): Promise<{ memory: store.Memory; relation: 'duplicate' | 'update' } | undefined> {
  const all = store.memoriesWithEmbeddings();
  const same = all.find((m) => sameFact(text, m.text, c.userName));
  if (same) return { memory: same, relation: 'duplicate' };

  const candidates = shortlist(c, all, text, vec ?? (await embedOne(c, text, job.carries, job.holdsMoney)));
  if (!candidates.length) return;

  const request = {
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
          '"Has a beagle named Pepper." vs NEW "Has a dog called Pepper." → duplicate. "Has a beagle." vs NEW "Is vegetarian." → different. ' +
          '"Lives in Leeds." vs NEW "Sister lives in Leeds." → different.',
      },
      {
        role: 'user',
        content: `EXISTING:\n${candidates.map((m, i) => `${i + 1}. ${m.text}`).join('\n')}\n\nNEW: ${text}`,
      },
    ],
  };
  const raw = await completeFast(c, { ...request, carries: job.carries }, job).catch(() => '');
  const j = jsonObjectIn(raw);
  if (j?.relation !== 'duplicate' && j?.relation !== 'update') return;
  // Small models often get the index wrong. A wrong guess on "update" deletes an unrelated fact, while keeping a
  // duplicate is recoverable, so the closest candidate is used for a bad index only when it is the sole one.
  const hit = candidates[Number(j.match) - 1] ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!hit) return;
  const { embedding: _e, ...memory } = hit;
  return { memory, relation: j.relation };
}

/**
 * Where a fact comes from, and the session whose job it is to compare and sort it (none when unset). `carries` is what
 * that session holds: it is undefined, written out, for the owner's own words.
 */
export type RememberOptions = CarryingJob & {
  source?: MemorySource;
  sessionId?: string;
};

/** A fact the owner wrote themselves. */
const BY_THE_OWNER: RememberOptions = { source: 'user', carries: undefined, holdsMoney: false };

/** What saving a fact did: a new memory, one that replaced an older memory, or nothing because it was known. */
export interface Remembered {
  /** The memory that now says it: the new one, or for a duplicate the one already there. */
  record: MemoryRecord;
  outcome: 'added' | 'updated' | 'duplicate';
  /** The memory an update replaced (it stays in history). */
  replaced?: MemoryRecord;
}

/**
 * Save a fact and say what that did. A duplicate changes nothing; an update supersedes the fact it changes (the old
 * one stays in history). A new fact is classified (kind, sensitivity, who it names) before it is saved. This is the
 * one place a fact is compared with what is remembered, so each fact costs at most one call to the judge.
 */
export async function rememberFact(c: Config, text: string, opts: RememberOptions = BY_THE_OWNER): Promise<Remembered> {
  const v = await embedOne(c, text, opts.carries, opts.holdsMoney);
  const found = await findDuplicate(c, text, v, opts);
  if (found?.relation === 'duplicate') {
    const existing = journal.recordById(found.memory.id);
    if (existing) return { record: existing, outcome: 'duplicate' };
  }
  const shape = await classifyFact(c, text, opts);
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
  return old ? { record, outcome: 'updated', replaced: old } : { record, outcome: 'added' };
}

/** Save a fact (rememberFact) and return the memory that now says it. */
export async function saveMemory(c: Config, text: string, opts = BY_THE_OWNER): Promise<MemoryRecord> {
  return (await rememberFact(c, text, opts)).record;
}

/** Embed any memories saved before the embedding model was available. */
export async function backfillEmbeddings(c: Config) {
  const missing = store.memoriesWithEmbeddings().filter((m) => !m.embedding);
  if (!c.models.embed || !missing.length || embedPaused()) return;
  const vecs = await embed(
    c.host,
    c.models.embed,
    missing.map((m) => m.text),
    chatCarries(c, REMEMBERED),
    false, // memories, which belong to no conversation
  );
  await noteEmbedResult(c, !!vecs);
  vecs?.forEach((v, i) => {
    store.setMemoryEmbedding(missing[i].id, v);
  });
}

/**
 * Hybrid recall: semantic similarity when an embedding model is available, merged with
 * keyword (FTS) hits so exact names still match. `query` is what the owner typed, and `holdsMoney` says that it was in
 * a conversation with their money records.
 */
export async function recall(c: Config, query: string, k: number, holdsMoney: boolean): Promise<store.Memory[]> {
  return (await matching(c, query, k, undefined, holdsMoney)).slice(0, k);
}

/**
 * Every memory that matches, best first, for a caller that says how many there are. `k` is how many it will show. A
 * query that a model wrote can hold what its conversation does: `carries` says what, and `holdsMoney` that the query
 * comes from one with the owner's money records.
 */
export async function matching(
  c: Config,
  query: string,
  k: number,
  carries: Carried | undefined,
  holdsMoney: boolean,
): Promise<store.Memory[]> {
  const scored = new Map<number, { m: store.Memory; score: number }>();
  const q = query.trim() ? await embedOne(c, query, carries, holdsMoney) : undefined;
  if (q) {
    for (const m of store.memoriesWithEmbeddings()) {
      if (!m.embedding) continue;
      const score = cosine(q, m.embedding);
      if (score !== undefined && score > 0.35) scored.set(m.id, { m, score });
    }
  }
  store.searchMemories(query, -1).forEach((m, i) => {
    const prev = scored.get(m.id);
    // Only the first k keyword matches gain from their place, so the weak ones after them stay last.
    if (i < k) scored.set(m.id, { m, score: Math.max(prev?.score ?? 0, 0.6 - i * 0.02) + (prev ? 0.1 : 0) });
    else if (!prev) scored.set(m.id, { m, score: 0 });
  });
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ m: { id, text, created } }) => ({ id, text, created }));
}

/**
 * Memories to put in the message's context: everything when there are few, otherwise relevant + recent. `userText` is
 * what the owner typed. A file piped in or attached would have every word of it looked up (3 seconds for 60,000), and
 * a stranger's text would choose what quail recalls. `counts` is whether this is a use of them by the owner: a
 * schedule's prompt, the same every day, is not. `holdsMoney` is the conversation's (Session.holdsMoney).
 */
export async function memoriesForPrompt(
  c: Config,
  userText: string,
  { counts = true, holdsMoney = false }: { counts?: boolean; holdsMoney?: boolean } = {},
): Promise<store.Memory[]> {
  const chosen = await chooseForPrompt(c, userText, holdsMoney);
  if (!counts) return chosen;
  // Use counts feed the Memory page (what quail actually leans on); a failure here must not cost the turn.
  try {
    journal.markUsed(chosen.flatMap((m) => journal.recordById(m.id)?.uid ?? []));
  } catch {}
  return chosen;
}

async function chooseForPrompt(c: Config, userText: string, holdsMoney: boolean): Promise<store.Memory[]> {
  const all = store.allMemories(500);
  if (all.length <= 25) return all;
  const relevant = await recall(c, userText, 12, holdsMoney);
  const recent = all.slice(0, 8);
  const seen = new Set<number>();
  return [...relevant, ...recent].filter((m) => !seen.has(m.id) && seen.add(m.id));
}

/**
 * The instructions for picking memories out of what the person said. Short and concrete for a small model: what
 * earns a memory (the wording in worth.ts), what never does, and one example of each mistake the journal was full
 * of (a question turned into an interest, a task turned into a habit). It names only what the model is shown: the
 * person's own words, never a lookup or a reply. Facts about the person only: memories ride on every later chat's
 * <context>, and saved coding notes ("has an NVIDIA API key in .zshrc") once sent a model reading ~/.zshrc for a key
 * while it built an unrelated web page.
 */
const suggestPrompt = (known: string, limit: number) =>
  [
    'You decide what a personal assistant should remember about its USER. Below are things the user said.',
    'Usually nothing qualifies: then return an empty list.',
    `Save only something lasting the user says about themselves: ${WORTH_SAVING}.`,
    'Also save what they ask to be remembered ("remember that…").',
    `Never save ${NEVER_SAID}.`,
    '"How long do I boil an egg?" does not mean "Interested in cooking eggs."',
    '"I need a login page by Friday" does not mean "Is building a login page."',
    'Never guess from how they write or what they ask about: save only what they state directly.',
    'Skip technical details of the work: code, files, bugs, tools, configuration, and where keys or secrets are kept.',
    'Skip anything under "Already known", even in other words.',
    `Write each as one short third-person sentence ("Prefers metric units."). At most ${limit}.`,
    '',
    'Already known:',
    known,
  ].join('\n');

/**
 * What the person said about themselves, as the transcript the extraction model reads: only what they typed (typedWords:
 * not what quail put around it, not text piped in, not a briefing, and of a command file's prompt the line that ran
 * it), and of that only the part worth reading for this mode (worthReading: in chat a statement about themselves,
 * elsewhere only a request to remember). quail's replies are left out on purpose: they repeat what it already remembers
 * and what it looked up, and a model reading them saved both as new facts.
 */
function saidAboutSelf(messages: readonly Message[], mode: string): string[] {
  return messages
    .filter((m) => m.role === 'user' && !isHarnessMessage(m))
    .flatMap((m) => worthReading(typedWords(m as StoredMessage).trim(), mode) ?? []);
}

/**
 * Look back over a conversation and propose facts worth remembering: automatic capture saves them, and with
 * `memory.capture = "ask"` the owner approves them at exit. `mode` is the session's (chat when left out) and decides
 * how much is read; `limit` is the most facts to return. Nothing worth reading means no model call and nothing
 * proposed. A fact already remembered in the same words is left out here; whether a rewording repeats a memory is
 * judged once, when the fact is saved (rememberFact). `carries` is what the conversation holds: it throws KeptBack when
 * the fast model may not have that, though what it reads are the owner's own words, which can repeat a mail.
 */
export async function suggestMemories(
  c: Config,
  messages: readonly Message[],
  opts: CarryingJob & { mode?: string; limit?: number },
): Promise<string[]> {
  const limit = opts.limit ?? REVIEW_FACTS;
  const said = saidAboutSelf(messages, opts.mode ?? 'chat');
  if (!said.length) return [];
  const transcript = said
    .map((text) => `USER: ${text}`)
    .join('\n')
    .slice(-12000);
  const remembered = store.allMemories(500);
  const known =
    remembered
      .slice(0, 200)
      .map((m) => `- ${m.text}`)
      .join('\n') || '(none)';
  const request = {
    temperature: 0.1,
    format: {
      type: 'object',
      properties: { facts: { type: 'array', items: { type: 'string' } } },
      required: ['facts'],
    },
    messages: [
      {
        role: 'system',
        content: suggestPrompt(known, limit),
      },
      { role: 'user', content: transcript },
    ],
  };
  const raw = await completeFast(c, { ...request, carries: opts.carries }, opts);
  const facts = jsonObjectIn(raw)?.facts;
  if (!Array.isArray(facts)) return [];
  const out: string[] = [];
  for (const f of facts) {
    if (out.length === limit) break;
    const fact = typeof f === 'string' ? f.trim() : '';
    if (fact.length <= 3 || soundsOneOff(fact, c.userName)) continue;
    if (out.some((o) => sameFact(o, fact, c.userName))) continue;
    if (remembered.some((m) => sameFact(m.text, fact, c.userName))) continue;
    out.push(fact);
  }
  return out;
}
