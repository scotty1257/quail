import { isHarnessMessage } from '../agent/kind';
import type { Session } from '../agent/session';
import { stripContext } from '../attachments';
import { apportion, type ContextBreakdown, type ContextCategory, type ContextPart } from '../interaction/contextview';
import { isHosted } from '../llm/providers';
import { estimateTokens } from '../llm/tokens';
import { displayText } from '../util/text';
import { addedContextBlocks, systemPromptParts } from './contextparts';

/** What /context reads of a session (Session.contextSnapshot). */
export interface ContextInput {
  system: string;
  tools: unknown[];
  messages: readonly {
    role: string;
    content: string;
    tool_calls?: unknown[];
    tool_name?: string;
    images?: unknown[];
    /** Its pictures are left out of requests (StoredMessage). */
    picturesLeftOut?: unknown;
  }[];
  model: string;
  budget: number;
  /** What the server reported for the last request (0 = no request yet). */
  lastPromptTokens: number;
  /** Where compaction starts (compactionPoint in src/agent/compaction.ts); undefined when the setting is unusable. */
  compactionPoint?: number;
}

/** The longest name a part carries: a tag or a tool name can be any length, and a row has one line for it. */
const NAME_MAX = 80;
/** The most parts one category lists, so a reply to the page stays far inside one frame; the rest become one part. */
const PARTS_MAX = 200;
/** Single messages under this many tokens are not worth naming among the largest. */
const LARGE_ITEM = 200;
const LARGEST_SHOWN = 5;

type Estimate = (text: string) => number;

/** Estimated tokens of the messages, by who wrote them and what quail added, with every single message's size. */
interface MessageSizes {
  typed: number;
  added: number;
  summary: number;
  replies: number;
  calls: number;
  results: number;
  images: number;
  items: ContextPart[];
}

/** The name of an Ollama-style tool object ({type:'function', function:{name}}), or "tool" when it has none. */
function toolName(tool: unknown): string {
  const t = tool as { function?: { name?: unknown }; name?: unknown };
  const name = t?.function?.name ?? t?.name;
  return typeof name === 'string' ? name : 'tool';
}

/** Tokens per tag across every user message's added blocks; what no tag accounts for is its own part. */
function addedParts(messages: ContextInput['messages'], est: Estimate, added: number): ContextPart[] {
  const byTag = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== 'user') continue;
    for (const b of addedContextBlocks(m.content)) byTag.set(b.tag, (byTag.get(b.tag) ?? 0) + est(b.text));
  }
  const tagged = [...byTag.values()].reduce((a, n) => a + n, 0);
  const parts = [...byTag].map(([tag, tokens]) => ({ name: `<${tag}>`, tokens }));
  return [...parts, { name: 'Other text quail added', tokens: Math.max(0, added - tagged) }];
}

function measureMessages(
  messages: ContextInput['messages'],
  est: Estimate,
  strip: (content: string) => string,
): MessageSizes {
  const sizes: MessageSizes = {
    typed: 0,
    added: 0,
    summary: 0,
    replies: 0,
    calls: 0,
    results: 0,
    images: 0,
    items: [],
  };
  messages.forEach((m, i) => {
    if (!m.picturesLeftOut) sizes.images += m.images?.length ?? 0;
    if (m.role === 'user') {
      const all = est(m.content);
      const typed = Math.min(all, est(isHarnessMessage(m) ? '' : strip(m.content)));
      const summary = est(m.content.match(/^<conversation_summary>[\s\S]*?<\/conversation_summary>/)?.[0] ?? '');
      sizes.typed += typed;
      sizes.summary += summary;
      sizes.added += Math.max(0, all - typed - summary);
      sizes.items.push({ name: `#${i} your message${all - typed > 50 ? ' + context' : ''}`, tokens: all });
    } else if (m.role === 'assistant') {
      const reply = est(m.content);
      const calls = m.tool_calls?.length ? est(JSON.stringify(m.tool_calls)) : 0;
      sizes.replies += reply;
      sizes.calls += calls;
      sizes.items.push({ name: `#${i} reply`, tokens: reply + calls });
    } else if (m.role === 'tool') {
      const tokens = est(m.content);
      sizes.results += tokens;
      const first = displayText(m.content.split('\n', 1)[0]).slice(0, 50);
      sizes.items.push({ name: `#${i} ${m.tool_name ?? 'tool'} result${first ? ` — ${first}` : ''}`, tokens });
    }
  });
  return sizes;
}

/** A name safe to print on one line: tool names come from MCP servers and headings from the project's own files. */
function shortName(name: string): string {
  const line = displayText(name);
  return line.length > NAME_MAX ? `${line.slice(0, NAME_MAX - 1)}…` : line;
}

/** `parts` largest first, their tokens scaled to add up to `total`, with everything past PARTS_MAX as one part. */
function fitParts(parts: ContextPart[], total: number): ContextPart[] {
  const tokens = apportion(
    parts.map((p) => p.tokens),
    total,
  );
  const sorted = parts
    .map((p, i) => ({ name: shortName(p.name), tokens: tokens[i] }))
    .filter((p) => p.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  if (sorted.length <= PARTS_MAX) return sorted;
  const rest = sorted.slice(PARTS_MAX - 1);
  const folded = { name: `${rest.length} more`, tokens: rest.reduce((a, p) => a + p.tokens, 0) };
  return [...sorted.slice(0, PARTS_MAX - 1), folded];
}

/**
 * Where a session's context goes. quail estimates each piece from its text; once a request has run the server's count
 * is the true size, so every estimate is scaled to it. The categories, and the parts of each, then add up to the
 * headline exactly, in every front end. `strip` is stripContext: what the owner typed, without what quail added.
 */
export function contextBreakdown(c: ContextInput, strip: (content: string) => string): ContextBreakdown {
  const est: Estimate = (text) => (text ? estimateTokens(text, { model: c.model, headroom: 0 }) : 0);
  const sizes = measureMessages(c.messages, est, strip);
  const estimated: ContextCategory[] = [
    {
      id: 'system',
      name: 'System prompt',
      tokens: est(c.system),
      parts: systemPromptParts(c.system).map((p) => ({
        name: p.name === 'More tools' ? 'More tools (names only; tool_search shows their parameters)' : p.name,
        tokens: est(p.text),
      })),
    },
    {
      id: 'tools',
      name: 'Tool schemas',
      tokens: c.tools.length ? est(JSON.stringify(c.tools)) : 0,
      parts: c.tools.map((t) => ({ name: toolName(t), tokens: est(JSON.stringify(t)) })),
    },
    {
      id: 'messages',
      name: 'Messages',
      tokens: sizes.typed + sizes.replies + sizes.calls + sizes.results + sizes.summary,
      parts: [
        { name: 'Your messages', tokens: sizes.typed },
        { name: 'Replies', tokens: sizes.replies },
        { name: 'Tool calls', tokens: sizes.calls },
        { name: 'Tool results', tokens: sizes.results },
        { name: 'Earlier conversation (summary)', tokens: sizes.summary },
      ],
    },
    {
      id: 'added',
      name: 'Added context (time, git, memory)',
      tokens: sizes.added,
      parts: addedParts(c.messages, est, sizes.added),
    },
  ];
  const total = estimated.reduce((a, x) => a + x.tokens, 0);
  const measured = c.lastPromptTokens > 0;
  const used = measured ? Math.round(c.lastPromptTokens) : total;
  const tokens = apportion(
    estimated.map((x) => x.tokens),
    used,
  );
  const categories: ContextCategory[] = estimated
    .map((x, i) => ({ ...x, tokens: tokens[i], parts: fitParts(x.parts, tokens[i]) }))
    .filter((x) => x.tokens > 0);
  const compactAt = c.compactionPoint === undefined ? undefined : Math.min(c.compactionPoint, c.budget);
  return {
    used,
    measured,
    budget: c.budget,
    ...(compactAt === undefined ? {} : { compactAt }),
    free: Math.max(0, (compactAt ?? c.budget) - used),
    // Past the compaction point the conversation is using up the buffer, so only what is left of it is empty space.
    buffer: compactAt === undefined ? 0 : Math.max(0, c.budget - Math.max(compactAt, used)),
    images: sizes.images,
    categories,
    largest: largestItems(sizes.items, total ? used / total : 0),
  };
}

/** The biggest single messages, at the size the breakdown's scale gives them. */
function largestItems(items: ContextPart[], scale: number): ContextPart[] {
  return items
    .map((x) => ({ name: shortName(x.name), tokens: Math.round(x.tokens * scale) }))
    .filter((x) => x.tokens >= LARGE_ITEM)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, LARGEST_SHOWN);
}

/** The breakdown of a session as it is now. Reading it changes nothing: before the first turn it freezes no prefix. */
export function sessionContext(s: Session): ContextBreakdown {
  return {
    ...contextBreakdown(s.contextSnapshot(), stripContext),
    ...(s.nothingToCompact ? { nothingToCompact: true } : {}),
    ...(isHosted(s.model) ? { hosted: true } : {}),
  };
}
