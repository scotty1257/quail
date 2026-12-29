import { createHash } from 'node:crypto';
import type { Message } from 'ollama';
import type { ChatRequest } from './backend';
import { blend, type ContentKind, calibration, updateCalibration } from './calibration';
import { allDetails, detailChars, type ReasoningDetail } from './reasoningdetails';

/**
 * Token accounting. Exact where the server can tokenize (llama-server /tokenize, cached by content hash);
 * otherwise characters-per-token by content kind, scaled per model by what the server reported for real
 * requests, with headroom so budgets err on the safe side.
 */

export const shortHash = (s: string, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);

/** Typical characters per token for BPE tokenizers of current open models. */
const DEFAULT_CPT: Record<ContentKind, number> = { code: 3.3, json: 2.9, prose: 4.1 };
/** What a mixed agent prompt (instructions + schemas + code) averages before calibration. */
const DEFAULT_MIXED = 3.6;

export function classify(text: string): ContentKind {
  const t = text.trimStart();
  if ((t.startsWith('{') || t.startsWith('[')) && /[}\]]\s*$/.test(text)) return 'json';
  const sample = text.slice(0, 4000);
  const symbols = (sample.match(/[{}()[\];=<>]/g) ?? []).length;
  return symbols / Math.max(1, sample.length) > 0.03 ? 'code' : 'prose';
}

/** Characters per token for `kind` on `model` (calibrated when quail has seen that model's real counts). */
export function charsPerToken(kind: ContentKind, model?: string): number {
  const mixed = model ? calibration(model).charsPerToken?.prose?.ratio : undefined;
  return DEFAULT_CPT[kind] * (mixed ? mixed / DEFAULT_MIXED : 1);
}

/** Estimate without a tokenizer. `headroom` inflates it (default 15%) so budgets aren't overrun. */
export function estimateTokens(
  text: string,
  o: number | { model?: string; kind?: ContentKind; headroom?: number } = {},
): number {
  if (typeof o === 'number') return Math.ceil(text.length / o);
  const cpt = charsPerToken(o.kind ?? classify(text), o.model);
  return Math.ceil((text.length / cpt) * (1 + (o.headroom ?? 0.15)));
}

/** The tokens of reasoning that goes back to its model, by its detailChars; `headroom` as in estimateTokens. */
export const reasoningTokens = (model: string, chars: number, o: { headroom?: number } = {}): number =>
  Math.ceil((chars / charsPerToken('prose', model)) * (1 + (o.headroom ?? 0.15)));

/** reasoningTokens of `details`. */
export const estimateDetails = (
  model: string,
  details: readonly ReasoningDetail[],
  o: { headroom?: number } = {},
): number => reasoningTokens(model, detailChars(details), o);

type Said = Pick<Message, 'content' | 'thinking' | 'tool_calls'>;

/**
 * A reply's tokens, for a server that reports none (no headroom: it stands in for a count). `model` is the name
 * calibration knows the model by.
 */
export function estimateReply(model: string, m: Said): number {
  const parts = [m.thinking, m.content, m.tool_calls?.length ? JSON.stringify(m.tool_calls) : ''];
  return parts.reduce((a: number, text) => (text ? a + estimateTokens(text, { model, headroom: 0 }) : a), 0);
}

/**
 * A request's prompt tokens, for a server that reports none (as estimateReply). Read as 0, they would keep the
 * context meter empty, and the conversation would never be compacted.
 */
export function estimatePrompt(
  model: string,
  req: Pick<ChatRequest, 'messages' | 'tools' | 'replayThinking' | 'ownReasoning'>,
): number {
  const tools = req.tools?.length ? estimateTokens(JSON.stringify(req.tools), { model, headroom: 0 }) : 0;
  const own = req.ownReasoning;
  const sent = req.messages.map((m, at) => (req.replayThinking && !own?.has(at) ? m : { ...m, thinking: undefined }));
  const details = estimateDetails(model, allDetails(own), { headroom: 0 });
  return sent.reduce((a, m) => a + estimateReply(model, m), tools + details);
}

/**
 * Learn a model's characters per token from a real request: `chars` of serialized prompt the server counted as
 * `tokens`. Stored as the "prose" slot of the model's calibration, used as the mixed-content anchor.
 */
export function calibrateTokens(model: string, chars: number, tokens: number) {
  if (tokens < 200 || chars < 500) return;
  const ratio = chars / tokens;
  if (ratio < 1.5 || ratio > 8) return; // a cached or truncated count, not a real one
  updateCalibration(model, (c) => {
    const prev = c.charsPerToken?.prose;
    const n = prev?.samples ?? 0;
    return {
      ...c,
      charsPerToken: { ...c.charsPerToken, prose: { ratio: blend(prev?.ratio, n, ratio), samples: n + 1 } },
    };
  });
}
