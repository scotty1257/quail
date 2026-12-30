import type { Message } from 'ollama';
import type { Backend } from '../llm/backend';
import { type Fixture, requestPoints } from './fixture';

/**
 * Prefix verification on a server that can render prompts: for every pair of consecutive requests in a fixture,
 * the rendered request N must be a prefix of request N+1 — as a string, then as tokens — except at the seam where
 * the generation prompt meets the generated text. Anything else means the template renders history differently
 * from turn to turn, and the server re-processes from that point on every request.
 */
export interface SeamReport {
  fixture: string;
  /** Message indices of the two assistant replies whose requests are compared. */
  from: number;
  to: number;
  ok: boolean;
  /** Characters of request N that request N+1 repeats exactly. */
  commonChars: number;
  prevChars: number;
  commonTokens?: number;
  prevTokens?: number;
  /** Where it diverged, with a little context on both sides. */
  divergence?: { at: number; before: string; was: string; now: string };
  /** Tagged as a compaction boundary: divergence there is expected. */
  exempt?: boolean;
}

export interface VerifyOptions {
  model: string;
  replayThinking: boolean;
  think?: boolean;
  /** Toggle thinking per request like the router does (on after user messages, off after tool results). */
  routeThink?: boolean;
  /** Characters at the end of request N that may differ (the generation prompt). */
  seamChars?: number;
  /** Tokens at the end of request N that may differ after re-tokenization. */
  seamTokens?: number;
}

const common = <T>(a: ArrayLike<T>, b: ArrayLike<T>) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

export async function verifyFixture(backend: Backend, f: Fixture, o: VerifyOptions): Promise<SeamReport[]> {
  if (!backend.renderPrompt) throw new Error(`${backend.name} can't render prompts`);
  const render = (at: number) => {
    const messages: Message[] = [{ role: 'system', content: f.system }, ...f.messages.slice(0, at)];
    const think = o.routeThink ? o.think !== false && messages.at(-1)?.role !== 'tool' : o.think;
    return backend.renderPrompt!({
      model: o.model,
      messages,
      tools: f.tools.length ? f.tools : undefined,
      replayThinking: o.replayThinking,
      think,
      holdsMoney: f.holdsMoney,
    });
  };
  const points = requestPoints(f);
  const reports: SeamReport[] = [];
  let prev = points.length ? await render(points[0]) : '';
  for (let k = 1; k < points.length; k++) {
    const cur = await render(points[k]);
    const n = common(prev, cur);
    const seam = o.seamChars ?? 96;
    let ok = n >= prev.length - seam;
    const r: SeamReport = {
      fixture: f.id,
      from: points[k - 1],
      to: points[k],
      ok,
      commonChars: n,
      prevChars: prev.length,
    };
    if (backend.tokenize) {
      const [a, b] = await Promise.all([backend.tokenize(prev, o.model), backend.tokenize(cur, o.model)]);
      r.commonTokens = common(a, b);
      r.prevTokens = a.length;
      ok = ok && r.commonTokens >= a.length - (o.seamTokens ?? 24);
    }
    if (!ok)
      r.divergence = {
        at: n,
        before: prev.slice(Math.max(0, n - 60), n),
        was: prev.slice(n, n + 60),
        now: cur.slice(n, n + 60),
      };
    const exempt = f.compactions?.some((c) => c > points[k - 1] && c <= points[k]);
    reports.push({ ...r, ok: ok || !!exempt, ...(exempt ? { exempt: true } : {}) });
    prev = cur;
  }
  return reports;
}
