import chalk from 'chalk';
import type { Links } from 'marked';
import { useCallback, useState } from 'react';
import { isHarnessMessage } from '../agent/kind';
import { shownText } from '../agent/request';
import type { Session } from '../agent/session';
import { stripContext } from '../attachments';
import { currentIssues } from '../config';
import { callLabel } from '../interaction/calllabel';
import { type Source, sourcesForItems } from '../interaction/citations';
import { waitingNotice } from '../interaction/lifecycle';
import { replayedStep } from '../interaction/replay';
import { replyShown } from '../interaction/strip';
import type { TurnStats } from '../interaction/turnstats';
import { runProblems } from '../settings';
import { autoModeWarning } from '../startup';
import { markSeen, takeDbRecovery } from '../store/db';
import type { Risk, ToolResult } from '../tools/registry';
import { tildify } from '../util/format';
import { displayText, nameInOneLine } from '../util/text';
import type { Tone } from './components';
import { truncateEnd } from './graphemes';
import { detab, renderMarkdown } from './markdown';
import { theme, toolVerb } from './theme';

/** One finished entry in the transcript. Items are never changed once pushed, so Ink's <Static> can print them. */
export type Item =
  | { id: number; kind: 'banner' }
  | { id: number; kind: 'user'; text: string }
  /** `sources`: what the answer's `[n]` link to, the latest search's before it in its turn (sourcesForItems). */
  | {
      id: number;
      kind: 'md';
      rendered: string;
      first: boolean;
      /** A tool row came just before it, so code mode's compact rows (no blank line of their own) are parted from it. */
      afterTool?: true;
      source?: string;
      width?: number;
      sources?: readonly Source[];
      /** Links that the parts of the same answer before this one define (see splitStable). */
      links?: Links;
    }
  | { id: number; kind: 'thought'; seconds: number; text?: string }
  | { id: number; kind: 'tool'; name: string; label: string; risk: Risk; result: ToolResult; ms: number }
  | { id: number; kind: 'notice'; text: string; tone: Tone }
  /** The turn's numbers under its answer; `wallMs` is the whole turn as the terminal timed it. */
  | { id: number; kind: 'stats'; model: string; stats: TurnStats; wallMs?: number };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** An item before it is pushed: the transcript gives it its id. */
export type NewItem = DistributiveOmit<Item, 'id'>;

let nextId = 1;

/**
 * A stored conversation as transcript items, for /resume, /retry and /rewind. Harness messages show as a one-line
 * notice, user messages without their injected context, and tool calls as lines whose output isn't kept (a place
 * result's map is, so its Maps link shows again, and so are a search's sources, so its answer's `[n]` link again; a
 * call that was declined or interrupted shows so, as it did live).
 */
export function replayItems(s: Pick<Session, 'conversation' | 'tools'>, width: number): NewItem[] {
  const out: NewItem[] = [];
  const byName = new Map(s.tools.map((t) => [t.name, t]));
  const { messages } = s.conversation.view;
  for (const [index, m] of messages.entries()) {
    if (isHarnessMessage(m))
      out.push({ kind: 'notice', text: truncateEnd(m.content.split('\n')[0], 160), tone: 'info' });
    else if (m.role === 'user') out.push({ kind: 'user', text: stripContext(shownText(m)) });
    else if (m.role === 'assistant') {
      const { text, stopped } = replyShown(m.content);
      if (text.trim()) {
        const sources = sourcesForItems(out, out.length - 1);
        const rendered = renderMarkdown(text, width, { sources });
        const afterTool = out.at(-1)?.kind === 'tool' ? { afterTool: true as const } : {};
        out.push({
          kind: 'md',
          rendered,
          first: true,
          ...afterTool,
          source: text,
          width,
          ...(sources ? { sources } : {}),
        });
      }
      for (const { call, result } of replayedStep(messages, index, byName))
        out.push({ kind: 'tool', ...call, result, ms: 0 });
      if (stopped) out.push({ kind: 'notice', text: stopped, tone: 'warn' });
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
      notice: /(?:^| · )earlier$/.test(last.result.summary ?? '')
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
        `▍ ${toolVerb[last.name] ?? displayText(last.name)}${last.label ? ` ${truncateEnd(detab(callLabel(last.name, last.label)).split('\n')[0], 80)}` : ''}`,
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
    /** What the start-up trust picker turned on, when the user trusted the project there. */
    trusted?: string;
    /** What -c says when it found no conversation to carry on with. */
    nothingToContinue?: string;
  },
): [string, Tone][] {
  const out: [string, Tone][] = [];
  if (o.codeFromRepo)
    out.push(['Code mode: this folder is a git repo. Type /chat for the personal assistant.', 'info']);
  if (s.conversation.view.messages.length) out.push([`Resumed “${s.title ?? 'session'}”`, 'ok']);
  if (o.nothingToContinue) out.push([o.nothingToContinue, 'info']);
  const waiting = waitingNotice(s);
  if (waiting) out.push([waiting, 'info']);
  const recovered = takeDbRecovery();
  if (recovered) out.push([recovered, 'warn']);
  if (o.trusted) out.push([o.trusted, 'ok']);
  // Ask mode says this one too: the rules that are off can be about the web tools it has.
  for (const problem of runProblems(s)) out.push([problem, 'warn']);
  if (s.settings.untrusted && !o.oneShot) out.push([s.settings.untrusted, 'warn']);
  const autoWarning = autoModeWarning(s);
  if (autoWarning && !o.oneShot) out.push([autoWarning, 'warn']);
  for (const c of o.mcp)
    if (!c.alive) out.push([`MCP server ${c.name} didn't start: ${c.error ?? 'unknown error'} (/mcp)`, 'warn']);
  for (const w of o.mcpSkipped ?? []) out.push([w, 'warn']);
  const issues = currentIssues(s.config);
  if (issues.length && !o.oneShot)
    out.push([
      `config.toml: ${issues.map((i) => `${i.path} ${i.message}`).join(' · ')} (quail doctor checks it)`,
      'warn',
    ]);
  if (s.worktree)
    out.push([
      `Working in worktree ${nameInOneLine(s.worktree.branch)} (${nameInOneLine(tildify(s.worktree.path))})`,
      'info',
    ]);
  return out;
}

/** Takes the mark of a new reply off a saved conversation that is on screen here, as a page does (sessions.seen). */
function seenHere({ savedId }: Pick<Session, 'savedId'>): void {
  if (savedId === undefined) return;
  try {
    markSeen(savedId);
  } catch {
    // Only the mark stays: a database that can't be written says so when the conversation is saved.
  }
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
  /** Replay a stored conversation into the transcript, where its owner sees every reply in it. */
  const replay = useCallback(
    (s: Session) => {
      push(...replayItems(s, width));
      seenHere(s);
    },
    [push, width],
  );
  /** Start over with just the banner (before a /retry, /rewind or /resume replays). */
  const reset = useCallback(() => setItems([{ id: nextId++, kind: 'banner' }]), []);
  /** Empty the transcript, banner included (/clear). */
  const clear = useCallback(() => setItems([]), []);
  return { items, push, notice, md, replay, reset, clear };
}

/** The transcript's actions, as the slash commands and the turn loop use them. */
export type Transcript = ReturnType<typeof useTranscript>;
