import chalk from 'chalk';
import { useCallback, useState } from 'react';
import type { Session } from '../agent/session';
import { isHarnessMessage, stripContext } from '../attachments';
import { autoModeWarning } from '../startup';
import type { Risk, ToolDef, ToolResult } from '../tools/registry';
import { tildify } from '../util/format';
import type { Tone } from './components';
import { truncateEnd } from './graphemes';
import { detab, renderMarkdown } from './markdown';
import { theme, toolVerb } from './theme';

/** One finished entry in the transcript. Items are never changed once pushed, so Ink's <Static> can print them. */
export type Item =
  | { id: number; kind: 'banner' }
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'md'; rendered: string; first: boolean; source?: string; width?: number }
  | { id: number; kind: 'thought'; seconds: number; text?: string }
  | { id: number; kind: 'tool'; name: string; label: string; risk: Risk; result: ToolResult; ms: number }
  | { id: number; kind: 'notice'; text: string; tone: Tone }
  | {
      id: number;
      kind: 'stats';
      model: string;
      tokens: number;
      tps: number;
      seconds: number;
      cached?: number;
      prefill?: number;
      wall?: number;
    };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** An item before it is pushed: the transcript gives it its id. */
export type NewItem = DistributiveOmit<Item, 'id'>;

let nextId = 1;

/**
 * A stored call's risk, decided as the session decided it when it ran (run_command's comes from the command). A tool
 * that no longer exists, or arguments its risk function can't read, show as exec.
 */
function replayedRisk(tool: ToolDef | undefined, args: Record<string, unknown>): Risk {
  if (!tool) return 'exec';
  if (typeof tool.risk === 'string') return tool.risk;
  try {
    // The risk functions read only the arguments; a replay has no live tool context to give them.
    return tool.risk(args as never, undefined as never);
  } catch {
    return 'exec';
  }
}

/**
 * A stored conversation as transcript items, for /resume, /retry and /rewind. Harness messages show as a one-line
 * notice, user messages without their injected context, and tool calls as lines whose output isn't kept.
 */
export function replayItems(s: Pick<Session, 'messages' | 'tools'>, width: number): NewItem[] {
  const out: NewItem[] = [];
  const byName = new Map(s.tools.map((t) => [t.name, t]));
  for (const m of s.messages) {
    if (m.role === 'user' && isHarnessMessage(m.content))
      out.push({ kind: 'notice', text: truncateEnd(m.content.split('\n')[0], 160), tone: 'info' });
    else if (m.role === 'user') out.push({ kind: 'user', text: stripContext(m.content) });
    else if (m.role === 'assistant') {
      if (m.content.trim())
        out.push({ kind: 'md', rendered: renderMarkdown(m.content, width), first: true, source: m.content, width });
      for (const raw of m.tool_calls ?? []) {
        // call_tool(name, arguments) stands for the tool it runs.
        const a = raw.function.arguments as { name?: unknown; arguments?: unknown };
        const call =
          raw.function.name === 'call_tool' && typeof a?.name === 'string'
            ? { function: { name: a.name, arguments: (a.arguments ?? {}) as Record<string, unknown> } }
            : raw;
        const tool = byName.get(call.function.name);
        let label = '';
        try {
          label = tool?.label?.(call.function.arguments as never) ?? '';
        } catch {}
        const risk = replayedRisk(tool, call.function.arguments);
        out.push({
          kind: 'tool',
          name: call.function.name,
          label,
          risk,
          result: { output: '', summary: 'earlier' },
          ms: 0,
        });
      }
    }
  }
  return out;
}

/** The lines of tool output /output prints at most; the rest is counted. */
const OUTPUT_MAX_LINES = 400;

/**
 * What /output shows: the last tool's whole output as a rendered block, or a notice saying why there is none (no tool
 * has run, it printed nothing, or it ran before the session was resumed).
 */
export function lastToolOutput(items: Item[]): { rendered: string } | { notice: string } {
  const last = [...items].reverse().find((it): it is Extract<Item, { kind: 'tool' }> => it.kind === 'tool');
  if (!last) return { notice: 'No tool output yet' };
  const out = last.result.output.replace(/\s+$/, '');
  if (!out)
    return {
      notice:
        last.result.summary === 'earlier'
          ? 'Output from before this session was resumed is not kept'
          : 'That tool printed nothing',
    };
  const lines = out.split('\n');
  const body = lines.slice(0, OUTPUT_MAX_LINES).map((l) => chalk.hex(theme.muted)(detab(l)));
  if (lines.length > OUTPUT_MAX_LINES)
    body.push(chalk.hex(theme.faint)(`… ${lines.length - OUTPUT_MAX_LINES} more lines`));
  const head =
    chalk
      .hex(theme.accent)
      .bold(
        `▍ ${toolVerb[last.name] ?? last.name}${last.label ? ` ${truncateEnd(last.label.split('\n')[0], 80)}` : ''}`,
      ) + chalk.hex(theme.faint)(` · ${lines.length} line${lines.length === 1 ? '' : 's'}`);
  return { rendered: [head, ...body].join('\n') };
}

/**
 * The notices a session opens with: that code mode was picked because the folder is a git repo, that it was resumed, an untrusted project or risky auto mode, MCP servers that
 * didn't start or tools they had to skip, config problems, and the worktree it runs in. Ask mode (one-shot) skips the ones about the setup.
 */
export function startupNotices(
  s: Session,
  o: {
    oneShot?: boolean;
    codeFromRepo?: boolean;
    mcp: { name: string; alive: boolean; error?: string }[];
    /** MCP tools left out because their name was taken (see collectMcpTools). */
    mcpSkipped?: string[];
  },
): [string, Tone][] {
  const out: [string, Tone][] = [];
  if (o.codeFromRepo)
    out.push(['Code mode: this folder is a git repo. Type /chat for the personal assistant.', 'info']);
  if (s.messages.length) out.push([`Resumed “${s.title ?? 'session'}”`, 'ok']);
  if (s.settings.untrusted && !o.oneShot) out.push([s.settings.untrusted, 'warn']);
  const autoWarning = autoModeWarning(s);
  if (autoWarning && !o.oneShot) out.push([autoWarning, 'warn']);
  for (const c of o.mcp)
    if (!c.alive) out.push([`MCP server ${c.name} didn't start: ${c.error ?? 'unknown error'} (/mcp)`, 'warn']);
  for (const w of o.mcpSkipped ?? []) out.push([w, 'warn']);
  const issues = s.config.configIssues ?? [];
  if (issues.length && !o.oneShot)
    out.push([
      `config.toml: ${issues.map((i) => `${i.path} ${i.message}`).join(' · ')} (quail doctor checks it)`,
      'warn',
    ]);
  if (s.worktree) out.push([`Working in worktree ${s.worktree.branch} (${tildify(s.worktree.path)})`, 'info']);
  return out;
}

/** The transcript's items and the ways to add to it. `width` is what Markdown is wrapped to when it is pushed. */
export function useTranscript(showBanner: boolean, width: number) {
  const [items, setItems] = useState<Item[]>(() => (showBanner ? [{ id: nextId++, kind: 'banner' }] : []));
  const push = useCallback((...xs: NewItem[]) => {
    setItems((prev) => [...prev, ...xs.map((x) => ({ ...x, id: nextId++ }) as Item)]);
  }, []);
  const notice = useCallback((text: string, tone: Tone = 'info') => push({ kind: 'notice', text, tone }), [push]);
  const md = useCallback(
    (text: string) => push({ kind: 'md', first: true, rendered: renderMarkdown(text, width), source: text, width }),
    [push, width],
  );
  /** Replay a stored conversation into the transcript. */
  const replay = useCallback((s: Session) => push(...replayItems(s, width)), [push, width]);
  /** Start over with just the banner (/clear, and before a /retry, /rewind or /resume replays). */
  const reset = useCallback(() => setItems([{ id: nextId++, kind: 'banner' }]), []);
  return { items, push, notice, md, replay, reset };
}

/** The transcript's actions, as the slash commands and the turn loop use them. */
export type Transcript = ReturnType<typeof useTranscript>;
