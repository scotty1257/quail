import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config';
import { updateCalibration } from '../llm/calibration';
import { chatStream } from '../llm/client';
import { GATED_IN_CHATS } from '../llm/share';
import { charsPerToken } from '../llm/tokens';
import { fixtureHolds, loadFixtures, quailRoot, repoBenchDir, userFixturesDir } from './fixture';

/**
 * Effective context: how deep into a long prompt the model still finds things. Facts are planted early in a
 * context of D tokens built from real material (session transcripts and source code), then asked for at the end —
 * including a two-hop question. The budget compaction runs on is the deepest D where the answers hold, which on
 * small local models (and quantized KV caches) is often well short of num_ctx.
 */
export interface DepthResult {
  depth: number;
  promptTokens: number;
  correct: number;
  total: number;
  prefillMs: number;
  answers: Record<string, string>;
}

interface Planted {
  facts: { at: number; text: string }[];
  questions: { id: string; q: string; a: string }[];
}

/** Deterministic pseudo-random numbers so a depth always gets the same facts. */
function rng(seed: number) {
  return () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

function plant(depth: number): Planted {
  const r = rng(depth);
  const n = (k: number) => Math.floor(1000 + r() * 9000) + k;
  const names = ['Heron', 'Kestrel', 'Osprey', 'Plover'];
  const people = ['Mara Lindqvist', 'Tomas Okafor', 'Ines Varga', 'Dev Ramaswamy'];
  const svc = names[Math.floor(r() * names.length)];
  const person = people[Math.floor(r() * people.length)];
  const key = `${n(0)}-QX`;
  const port = String(n(1));
  const ext = String(n(2));
  const flag = `enable_${svc.toLowerCase()}_v${Math.floor(2 + r() * 7)}`;
  return {
    facts: [
      { at: 0.04, text: `NOTE: the deploy key for the ${svc} service is ${key}.` },
      { at: 0.12, text: `NOTE: the on-call engineer for ${svc} is ${person}.` },
      { at: 0.45, text: `NOTE: the ${svc} health check listens on port ${port}.` },
      { at: 0.7, text: `NOTE: ${person}'s desk extension is ${ext}.` },
      { at: 0.85, text: `NOTE: the feature flag that turns on the new ${svc} pipeline is ${flag}.` },
    ],
    questions: [
      { id: 'key', q: `What is the deploy key for the ${svc} service?`, a: key },
      { id: 'port', q: `Which port does the ${svc} health check listen on?`, a: port },
      { id: 'flag', q: `Which feature flag turns on the new ${svc} pipeline?`, a: flag },
      { id: 'hop', q: `What is the desk extension of the ${svc} on-call engineer?`, a: ext },
    ],
  };
}

/** Text to fill a context with, and whether it holds the owner's money records (Fixture.holdsMoney). */
export interface Corpus {
  text: string;
  holdsMoney: boolean;
}

/**
 * Real filler: recorded sessions (tool output, code, reasoning) and quail's own source. A session that read the owner's
 * mail or the like is no filler, so what is made of this may go to any model, unless `withMoney` lets in the sessions
 * that hold money records, for a model on this Mac.
 */
export function fillerCorpus(withMoney: boolean): Corpus {
  const parts: string[] = [];
  const recorded = [...loadFixtures(join(repoBenchDir(), 'fixtures')), ...loadFixtures(userFixturesDir())];
  const used = recorded.filter(
    (f) => (withMoney || !f.holdsMoney) && !fixtureHolds(f).some((k) => GATED_IN_CHATS.includes(k)),
  );
  for (const f of used) for (const m of f.messages) if (m.content.length > 200) parts.push(m.content);
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|md)$/.test(e))
        parts.push(`// ${p.slice(quailRoot().length + 1)}\n${readFileSync(p, 'utf8')}`);
    }
  };
  try {
    walk(join(quailRoot(), 'src'));
  } catch {}
  return { text: parts.join('\n\n'), holdsMoney: used.some((f) => f.holdsMoney) };
}

export function buildContext(depth: number, corpus: string, model: string): { text: string; planted: Planted } {
  const planted = plant(depth);
  const chars = Math.floor(depth * charsPerToken('code', model));
  let body = '';
  while (body.length < chars) body += corpus + '\n\n';
  body = body.slice(0, chars);
  // Insert facts at their relative depth, on line boundaries, from the back so offsets stay valid.
  for (const f of [...planted.facts].sort((a, b) => b.at - a.at)) {
    let at = Math.floor(body.length * f.at);
    const nl = body.indexOf('\n', at);
    at = nl >= 0 ? nl + 1 : at;
    body = `${body.slice(0, at)}${f.text}\n${body.slice(at)}`;
  }
  return { text: body, planted };
}

const SCHEMA = {
  type: 'object',
  properties: { key: { type: 'string' }, port: { type: 'string' }, flag: { type: 'string' }, hop: { type: 'string' } },
  required: ['key', 'port', 'flag', 'hop'],
};

export async function probeDepth(
  config: Config,
  model: string,
  depth: number,
  corpus: Corpus,
  numCtx?: number,
  signal?: AbortSignal,
): Promise<DepthResult> {
  const { text, planted } = buildContext(depth, corpus.text, model);
  const question = `Using only the material above, answer as JSON with these keys:\n${planted.questions.map((q) => `- ${q.id}: ${q.q}`).join('\n')}`;
  let raw = '';
  let promptTokens = 0;
  let prefillMs = 0;
  for await (const ev of chatStream(config.host, {
    model,
    messages: [
      { role: 'system', content: 'You read long project material carefully and answer questions about it exactly.' },
      { role: 'user', content: `<material>\n${text}\n</material>\n\n${question}` },
    ],
    carries: undefined, // made-up facts among what fillerCorpus takes
    think: false,
    format: SCHEMA,
    temperature: 0,
    maxTokens: 300,
    numCtx,
    signal,
    holdsMoney: corpus.holdsMoney,
  })) {
    if (ev.type !== 'done') continue;
    raw = ev.message.content;
    promptTokens = ev.stats.metrics.promptTokens;
    prefillMs = ev.stats.metrics.prefillMs;
  }
  let answers: Record<string, string> = {};
  try {
    answers = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as Record<string, string>;
  } catch {}
  const norm = (s: unknown) =>
    String(s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '');
  const correct = planted.questions.filter((q) => norm(answers[q.id]).includes(norm(q.a))).length;
  return { depth, promptTokens, correct, total: planted.questions.length, prefillMs: Math.round(prefillMs), answers };
}

/** The deepest depth whose answers hold (all correct, or all but one when four or more were asked). */
export function effectiveBudget(results: DepthResult[]): number | undefined {
  const holds = (r: DepthResult) => r.correct >= r.total - (r.total >= 4 ? 1 : 0);
  let best: number | undefined;
  for (const r of [...results].sort((a, b) => a.depth - b.depth)) {
    if (!holds(r)) break;
    best = r.promptTokens || r.depth;
  }
  return best;
}

export function saveBudget(model: string, results: DepthResult[], kv?: string) {
  const tokens = effectiveBudget(results);
  if (!tokens) return undefined;
  updateCalibration(model, (c) => ({
    ...c,
    contextBudget: {
      tokens,
      measuredAt: new Date().toISOString(),
      ...(kv ? { kv } : {}),
      depths: Object.fromEntries(results.map((r) => [String(r.depth), r.correct / r.total])),
    },
  }));
  return tokens;
}
