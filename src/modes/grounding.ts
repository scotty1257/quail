import type { Message, ToolCall } from 'ollama';
import { isHarnessMessage } from '../agent/kind';
import { labelOfSearch } from '../agent/labels';
import { canonicalArguments, type StoredMessage, unwrapCall } from '../agent/request';
import type { AgentEvent } from '../agent/session';
import { ranTool, storedResults } from '../agent/storedcall';
import { wasUnknownTool } from '../agent/toolcall';
import { LEADING_SUMMARY, splitInput, typedWords } from '../attachments';
import type { Config } from '../config';
import { buildSources } from '../interaction/citations';
import { jsonObjectIn } from '../llm/nearjson';
import { searchesWeb } from '../mcp/tools';
import { builtinTool, savedArgs } from '../tools/registry';
import { fetchReadable, search, searchProvider, webHits } from '../tools/web';
import { countOf } from '../util/count';
import { completeFast, NO_SESSION, type SessionJob } from '../util/llm';

export interface SearchPlan {
  search: boolean;
  query: string;
}

/**
 * The instructions for the search decision. The market rule stands alone and first: as a clause at the end of the
 * search=false list, Ornith searched for every price and P/E anyway (tried live), so web figures were mixed into an
 * answer beside the card, and twice the model answered from them and never called `quote` or `company`.
 * `grounding = "always"` keeps the rule: it widens everything else.
 */
export function searchPlanPrompt(mode: 'auto' | 'always', today: string): string {
  return [
    "Decide whether answering the user's latest message needs a web search.",
    "Rule 1, before anything else: search=false when the message asks for the price or level of a stock, a commodity (gold, oil), a currency pair, a crypto coin or a market index, how one has moved over any period (today, this month, this year, five years), how two or more of these compare, or a listed company's figures (P/E, market cap, revenue, earnings). The quote and company tools give those live; a web search only adds older numbers. Why a price moved, and news about a company, are not rule 1.",
    'Otherwise search=true for: facts about the real world (people, places, organisations, products, history, science claims, statistics), anything recent or time-sensitive (news, prices of things you buy, versions, weather, sports, releases), specific technical docs or APIs, and anything you are not certain of.',
    'search=false for: greetings, chit-chat, opinions, creative writing, math, general programming, rewriting or summarising text the user provided, and questions about the user themselves.',
    ...(mode === 'always'
      ? [
          'The user wants answers grounded in the web: for everything outside rule 1, prefer search=true unless it is clearly chit-chat.',
        ]
      : []),
    'Rule 1 decides a question about a market figure, a comparison of stocks included: search=false.',
    `query: a concise search-engine query (resolve pronouns from the conversation). Today is ${today}.`,
  ].join('\n');
}

/**
 * What a search may be planned from: what the owner typed, and the answers. A query leaves the machine, so it must not
 * carry a letter or a log that was piped in or attached, nor the calendar that a tool or a briefing read. An answer can
 * repeat those, so the answers after the first of them are left out too. Those before it stay: a follow-up often needs a
 * name from one.
 */
function saidSoFar(history: readonly Message[]): { role: string; content: string }[] {
  const first = history.findIndex((m, at) => (m.role === 'user' ? holdsMore(m) : readsPrivately(history, at)));
  const before = first < 0 ? history : history.slice(0, first + 1);
  const answers = new Set(before.filter((m) => m.role === 'assistant'));
  return history
    .filter((m) => m.role === 'user' || answers.has(m))
    .map((m) => ({ role: m.role, content: m.role === 'user' ? typedWords(m as StoredMessage).trim() : m.content }))
    .filter((m) => m.content);
}

/**
 * Whether a message in the user's role holds more than the owner's typing: text that was piped in, a file, a picture,
 * what a command file or a briefing wrote, or the summary of a compaction, which stands for turns that may have held
 * those.
 */
function holdsMore(m: Message): boolean {
  if (LEADING_SUMMARY.test(m.content) || m.images?.length) return true;
  if (isHarnessMessage(m)) return false;
  const { ownWords, typedLine } = m as StoredMessage;
  if (typeof ownWords !== 'string' || typedLine !== undefined || splitInput(ownWords).input) return true;
  return m.content.includes('\n\n<attached_files>\n');
}

/**
 * Whether the message at `index` called a tool that may have shown the model something of the owner's: a calendar, a
 * file, the screen, a server quail can't see into. Decided by the tool and its arguments, never by what was answered.
 */
function readsPrivately(history: readonly Message[], index: number): boolean {
  const results = storedResults(history, index);
  return (history[index].tool_calls ?? []).some((call, k) => {
    const result = results[k]?.content;
    // A name no tool has read nothing, and small models make one up now and then.
    return !(result !== undefined && wasUnknownTool(result)) && !isPublicCall(call, result);
  });
}

/** Tools that only ever look up what a market publishes, named here instead of by the trait in their own files. */
const MARKET_TOOLS = new Set(['quote', 'company']);

/** Whether a stored call can only have read what anyone can look up (ToolTraits.publicResult). */
function isPublicCall(call: ToolCall, result: string | undefined): boolean {
  const name = ranTool(call, result);
  const tool = builtinTool(name);
  if (!tool) return searchesWeb(name);
  if (MARKET_TOOLS.has(tool.name)) return true;
  const isPublic = tool.traits?.publicResult;
  const args = canonicalArguments(unwrapCall(call.function.name, call.function.arguments).args);
  return !!isPublic && savedArgs(tool, args).every((given) => isPublic(given));
}

/**
 * Small models answer factual questions confidently and wrongly. Before answering, a fast
 * model decides whether the question depends on facts worth checking, and writes a query.
 */
async function planSearch(
  c: Config,
  input: string,
  history: readonly Message[],
  mode: 'auto' | 'always',
  signal: AbortSignal,
  job: SessionJob,
): Promise<SearchPlan> {
  const recent = saidSoFar(history)
    .slice(-4)
    .map((m) => `${m.role}: ${m.content.slice(0, 400)}`)
    .join('\n');
  const request = {
    temperature: 0,
    signal,
    format: {
      type: 'object',
      properties: { search: { type: 'boolean' }, query: { type: 'string' } },
      required: ['search', 'query'],
    },
    messages: [
      {
        role: 'system',
        content: searchPlanPrompt(mode, new Date().toDateString()),
      },
      { role: 'user', content: `${recent ? `Conversation so far:\n${recent}\n\n` : ''}Latest message: ${input}` },
    ],
  };
  // Nothing that is kept on this Mac: saidSoFar has only what the owner typed, and answers from before quail read
  // anything of theirs.
  const raw = await completeFast(c, { ...request, carries: undefined }, job);
  const j = jsonObjectIn(raw);
  const query = typeof j?.query === 'string' ? j.query.trim() : '';
  return { search: !!j?.search && !!query, query };
}

/**
 * Search, read the top pages, and build a numbered source block for the prompt. Yields UI events. `input` is what the
 * owner typed; with nothing typed there is nothing to search for. After a stop it gives nothing instead of throwing: the
 * message is not in the conversation yet, so the turn takes it first, and then ends before the model has it (#538).
 * `job` names the session's model, which decides when the fast one would unload it, and is told what deciding cost,
 * whatever was decided.
 */
export async function* groundTurn(
  c: Config,
  input: string,
  history: readonly Message[],
  mode: 'auto' | 'always',
  signal: AbortSignal,
  job: SessionJob = NO_SESSION,
): AsyncGenerator<AgentEvent, string | undefined> {
  if (!input.trim() || !searchProvider(c)) return;
  const id = 'ground';
  // Deciding whether to search is quiet; only an actual search shows up in the transcript.
  let plan: SearchPlan;
  try {
    plan = await planSearch(c, input, history, mode, signal, job);
  } catch {
    plan = { search: false, query: '' };
  }
  if (!plan.search || signal.aborted) return;
  yield { type: 'tool_start', id, name: 'web_search', label: plan.query };
  const started = Date.now();

  let hits;
  try {
    // search() filters too; this keeps one unparseable URL from failing the turn whatever the provider returned.
    hits = webHits(await search(c, plan.query, 5, signal));
  } catch (e) {
    if (signal.aborted) return;
    yield {
      type: 'tool_end',
      id,
      name: 'web_search',
      label: plan.query,
      ms: Date.now() - started,
      result: { output: '', isError: true, summary: (e as Error).message },
    };
    return;
  }
  yield {
    type: 'tool_end',
    id,
    name: 'web_search',
    label: plan.query,
    ms: Date.now() - started,
    result: {
      output: '',
      summary: countOf(hits.length, 'result'),
      // The same numbering as the [n] blocks below, so the answer's citations link to these pages.
      sources: buildSources(hits),
      brings: labelOfSearch(hits),
    },
  };
  if (!hits.length) return;

  // Read the top two pages in parallel; fall back to snippets.
  const top = hits.slice(0, 2);
  yield {
    type: 'tool_start',
    id: 'ground-fetch',
    name: 'fetch_url',
    label: top.map((h) => new URL(h.url).hostname).join(', '),
  };
  const fetchStart = Date.now();
  // Where each page came from: a hit can lead on to another site, which then wrote it.
  const from = top.map(({ url }) => ({ url }));
  const pages = await Promise.all(
    top.map((h, i) => {
      const asked = (url: string) => {
        from[i] = { url };
      };
      return fetchReadable(h.url, signal, { maxChars: 3500, asked }).then(
        (p) => p.text,
        () => undefined,
      );
    }),
  );
  if (signal.aborted) return;
  yield {
    type: 'tool_end',
    id: 'ground-fetch',
    name: 'fetch_url',
    label: top.map((h) => new URL(h.url).hostname).join(', '),
    ms: Date.now() - fetchStart,
    result: {
      output: '',
      summary: `read ${countOf(pages.filter(Boolean).length, 'page')}`,
      brings: labelOfSearch(from.filter((_, i) => pages[i])),
    },
  };

  const sources = hits.map((h, i) => {
    const page = pages[i] ?? '';
    const body = page.length > h.snippet.length ? page : h.snippet; // a page can say only "Redirecting"
    return `[${i + 1}] ${h.title}\nURL: ${h.url}\n${body}`;
  });
  return `<web_results query="${plan.query}">
${sources.join('\n\n---\n\n')}
</web_results>
Use these sources for facts; prefer them over your own memory when they disagree. Cite sources inline as [1], [2]. If they don't answer the question, say so.`;
}
