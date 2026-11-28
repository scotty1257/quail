import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import chalk from 'chalk';
import {
  Box,
  type DOMElement,
  measureElement,
  renderToString,
  Static,
  Text,
  useApp,
  useInput,
  useStdout,
  useWindowSize,
} from 'ink';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { compactNotice } from '../agent/compaction';
import type { ApprovalAnswer, ApprovalRequest, Session } from '../agent/session';
import { loadAgents } from '../agents';
import {
  expandMentions,
  extractImages,
  isHarnessMessage,
  pasteClipboardImage,
  shellContext,
  stripContext,
  toMarkdown,
} from '../attachments';
import { type CustomCommand, expandCommand, loadCommands, parseSlash } from '../commands';
import { ensureConfigFile } from '../config';
import { saveModelChoice } from '../configedit';
import { credentialsPath, saveKey } from '../credentials';
import { doctorMarkdown, runDoctor } from '../doctor';
import { listModels, makeRoomFor, modelCapabilities } from '../llm/client';
import { isRemote, KEY_PAGES, listProviders, remoteModel } from '../llm/providers';
import { mcpClients, mcpReport } from '../mcp';
import { fitHint } from '../memfit';
import { saveMemory, suggestMemories } from '../memory';
import { commandsDir, configPath, personaPath } from '../paths';
import { contextReport, perfReport } from '../perf';
import { runShell, trustedSummary, trustProject } from '../settings';
import { shutdown } from '../shutdown';
import { autoModeWarning } from '../startup';
import * as store from '../store/db';
import { undoLast } from '../tools/edit';
import { planProgress, renderPlan } from '../tools/plan';
import type { Risk, ToolResult } from '../tools/registry';
import { killJob, listJobs, runningJobs } from '../tools/shell';
import { searchProvider } from '../tools/web';
import { ago, duration, tildify } from '../util/format';
import { notify, speak, speakable, stopSpeaking } from '../voice';
import { Approval } from './approval';
import { complete, withDirs } from './complete';
import {
  AssistantBlock,
  Banner,
  BusyLine,
  MemoryReview,
  meter,
  Notice,
  Select,
  type SelectItem,
  StatsLine,
  ThinkingLive,
  ThoughtLine,
  type Tone,
  ToolLine,
  UserMessage,
  useTicker,
} from './components';
import { renderDiff } from './diffview';
import { drainNext, type Followup, FollowupQueue } from './followups';
import { flow, pulse } from './gradient';
import { sessionTitle, truncateEnd } from './graphemes';
import { appendHistory, loadHistory } from './history';
import { TextInput } from './input';
import { exitSteps, resumeSession } from './lifecycle';
import { detab, renderMarkdown, splitStable } from './markdown';
import { wheel, withoutMouse } from './mouse';
import { riskColor, SPINNER, theme, toolVerb, VERBS } from './theme';
import { itemsToRender, selectRows, transcriptKey, type ViewItem } from './viewport';

type Item =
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
type NewItem = DistributiveOmit<Item, 'id'>;

type Picker = { title: string; items: SelectItem<string>[]; onSelect: (v: string) => void };

const BUILTIN: [string, string][] = [
  ['/help', 'show commands and shortcuts'],
  ['/model', 'switch model (no argument: pick from a list, hosted ones included); /model save makes it the default'],
  ['/connect', 'connect a hosted provider: /connect openrouter or /connect nvidia (paste your API key)'],
  ['/heavy', 'toggle the heavy model for hard problems'],
  ['/think', 'toggle thinking'],
  ['/output', "the last tool's whole output"],
  ['/auto', 'toggle auto mode (approve edits & commands)'],
  ['/plan', 'toggle plan mode (read-only, then approve a plan); /plan show | clear'],
  ['/agents', 'list subagents (add your own in .quail/agents/)'],
  ['/mcp', 'MCP servers and their tools'],
  ['/jobs', 'background commands: /jobs, /jobs kill <n>, /jobs <n> (output)'],
  ['/permissions', 'show permission rules, hooks and checks'],
  ['/trust', 'trust this project: .quail/settings.toml, shell in .quail/commands, its own language servers'],
  ['/web', 'web grounding: off → auto → always'],
  ['/say', 'read answers aloud (macOS say): /say, /say stop'],
  ['/retry', 'run your last message again (undoing that turn first)'],
  ['/rewind', 'restore files + conversation to an earlier turn'],
  ['/undo', 'revert the last file change'],
  ['/diff', 'what changed this session (/diff turn: last turn · /diff git: vs. HEAD)'],
  ['/clear', 'start a fresh conversation'],
  ['/compact', 'summarize the conversation to free context'],
  ['/perf', 'cache reuse, prefill and decode for this session'],
  ['/context', 'where the context goes: prompt, tools, messages, results'],
  ['/resume', 'resume an earlier session'],
  ['/sessions', 'search past sessions: /sessions <words>'],
  ['/rename', 'name this session: /rename <title>'],
  ['/copy', 'copy the last answer (/copy code · /copy <n> · /copy list)'],
  ['/export', 'save this conversation as Markdown'],
  ['/memory', 'list what quail remembers (/memory forget <id>)'],
  ['/todos', 'show open todos'],
  ['/config', 'show config file locations'],
  ['/doctor', 'check Ollama, models, config, git, sandbox and terminal'],
  ['/exit', 'quit'],
];

export interface AppProps {
  session: Session;
  version: string;
  initialPrompt?: string;
  /** Ask mode: answer once, then exit. */
  oneShot?: boolean;
  showBanner?: boolean;
  /** Resolves when the model has been loaded in the background. */
  warm?: Promise<void>;
  /** Fill the terminal (alternate screen) with a scrollable transcript instead of printing into scrollback. */
  fullscreen?: boolean;
  /** Called when /resume switches to another session, so the caller saves that one on the way out. */
  onSession?: (s: Session) => void;
}

let nextId = 1;

/** Paths offered for @mentions: git's file list, or a shallow walk outside a repository. */
function mentionPaths(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: 50_000_000,
    });
    const files = out.split('\n').filter(Boolean);
    if (files.length) return withDirs(files.slice(0, 20000));
  } catch {}
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length > 3000 || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = prefix + e.name;
      out.push(e.isDirectory() ? rel + '/' : rel);
      if (e.isDirectory() && depth > 1) walk(join(dir, e.name), rel + '/', depth - 1);
    }
  };
  walk(cwd, '', 2);
  return out;
}

/** Fenced code blocks in a Markdown answer, in order. */
export function codeBlocks(md: string): { lang: string; code: string }[] {
  return [...md.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)].map((m) => ({
    lang: m[1].trim(),
    code: m[2].replace(/\n$/, ''),
  }));
}

function copyToClipboard(text: string): boolean {
  try {
    const cmd = process.platform === 'darwin' ? ['pbcopy', []] : ['xclip', ['-selection', 'clipboard']];
    execFileSync(cmd[0] as string, cmd[1] as string[], { input: text });
    return true;
  } catch {
    return false;
  }
}

export function App({
  session: initialSession,
  version,
  initialPrompt,
  oneShot,
  showBanner = true,
  warm,
  fullscreen = false,
  onSession,
}: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns, rows } = useWindowSize();
  const width = Math.max(40, (columns || 80) - 4);
  const sessionRef = useRef(initialSession);
  const session = sessionRef.current;

  const [items, setItems] = useState<Item[]>(() => (showBanner ? [{ id: nextId++, kind: 'banner' }] : []));
  const [busy, setBusy] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [liveThinking, setLiveThinking] = useState('');
  const [phase, setPhase] = useState<'waiting' | 'thinking' | 'streaming' | 'tool' | 'compacting' | 'remembering'>(
    'waiting',
  );
  const [runningTool, setRunningTool] = useState<{
    name: string;
    label: string;
    risk: Risk;
    since: number;
    detail?: string;
  } | null>(null);
  // Rough size of what the model has produced this turn (chars/4), and tools run: shown while busy.
  const [turnOut, setTurnOut] = useState({ tokens: 0, tools: 0 });
  // Tokens the server must read before it can answer (set when a request starts, cleared by the first output).
  const [reading, setReading] = useState(0);
  const [approval, setApproval] = useState<{ req: ApprovalRequest; resolve: (a: ApprovalAnswer) => void } | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  // /connect <provider>: asking for an API key.
  const [connect, setConnect] = useState<{ provider: string; checking?: boolean; error?: string } | null>(null);
  const [review, setReview] = useState<string[] | null>(null);
  const [, setInputValue] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [statusText, setStatusText] = useState('');
  const pathsRef = useRef<string[] | null>(null);
  const [exitArmed, setExitArmed] = useState(false);

  // When the terminal width changes, the terminal re-wraps the frame Ink last drew, so Ink's
  // line-count erase misses rows and leaves duplicate copies of the input box behind. Once the
  // resize settles, wipe the screen and remount <Static> so the whole transcript redraws cleanly.
  const { stdout: rawStdout, write: writeAbove } = useStdout();
  const stdout = rawStdout as NodeJS.WriteStream;
  const [staticKey, setStaticKey] = useState(0);
  useEffect(() => {
    if (oneShot || !stdout.isTTY) return;
    let lastCols = stdout.columns;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (stdout.columns === lastCols) return;
        lastCols = stdout.columns;
        // On the alternate screen Ink redraws the whole frame itself; only re-anchor the view.
        if (fullscreen) return setScroll(0);
        stdout.write('\x1b[2J\x1b[3J\x1b[H');
        setStaticKey((k) => k + 1);
      }, 80);
    };
    stdout.on('resize', onResize);
    return () => {
      clearTimeout(timer);
      stdout.off('resize', onResize);
    };
  }, [stdout, oneShot, fullscreen]);

  // ── fullscreen viewport ───────────────────────────────────────────────────
  // Finished transcript items are rendered to text once (cached per item and width) and only the rows that can be
  // on screen are handed to Ink: Ink re-measures every mounted character on every frame, and the spinner ticks
  // often. The view is bottom-anchored; `scroll` is how many rows we are above the bottom. `dims.content` is the
  // full height (transcript rows + the live part, measured after each render).
  const [scroll, setScroll] = useState(0);
  // ctrl+o: show code blocks, thinking and tool output in full instead of folded.
  const [expanded, setExpanded] = useState(false);
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const dims = useRef({ view: 0, content: 0 });
  const mountedRows = useRef(0);
  const transcriptRows = useRef(0);
  useEffect(() => {
    if (!fullscreen || !viewportRef.current || !contentRef.current) return;
    const view = measureElement(viewportRef.current).height;
    const live = measureElement(contentRef.current).height - mountedRows.current;
    const content = transcriptRows.current + Math.max(0, live);
    const prev = dims.current;
    dims.current = { view, content };
    // Scrolled up while new output arrives: hold the view still instead of drifting with it.
    if (scroll > 0 && content > prev.content && prev.content > 0) setScroll((x) => x + content - prev.content);
    const max = Math.max(0, content - view);
    if (scroll > max) setScroll(max);
  });
  const scrollBy = (d: number) =>
    setScroll((x) => Math.max(0, Math.min(x + d, Math.max(0, dims.current.content - dims.current.view))));
  useEffect(() => {
    if (!fullscreen) return;
    const onWheel = (d: number) => scrollBy(d);
    wheel.on('scroll', onWheel);
    return () => void wheel.off('scroll', onWheel);
  }, [fullscreen]);
  const [modelReady, setModelReady] = useState(!warm);
  const [, force] = useState(0);
  const rerender = () => force((x) => x + 1);
  const [lastStats, setLastStats] = useState<{ tps: number } | null>(null);
  const [verb, setVerb] = useState(VERBS[0]);
  const [turnStart, setTurnStart] = useState(0);
  const history = useRef<string[]>(oneShot ? [] : loadHistory());
  // Follow-ups typed while busy; ↑ in an empty input takes the newest back to edit.
  const queue = useRef(new FollowupQueue());
  const [queued, setQueued] = useState<string[]>([]);
  const enqueue = (f: Followup) => {
    queue.current.push(f);
    setQueued(queue.current.labels());
  };
  const recallQueued = () => {
    const back = queue.current.recall();
    setQueued(queue.current.labels());
    return back;
  };
  /** Once quail is idle (after a turn, `/compact` or `!cmd`), start the next follow-up, if one is waiting. */
  const drainQueue = () => {
    if (!queue.current.length) return;
    setTimeout(() => {
      drainNext(queue.current, { turn: (text, opts) => void runTurn(text, opts), shell: (cmd) => void runBang(cmd) });
      setQueued(queue.current.labels());
    }, 0);
  };
  const abortRef = useRef<AbortController | null>(null);
  const exiting = useRef(false);
  const custom = useMemo<CustomCommand[]>(() => loadCommands(session.cwd), [session.cwd]);
  const commands = useMemo<[string, string][]>(
    () => [
      ...BUILTIN,
      ...custom
        .filter((c) => !BUILTIN.some(([b]) => b === c.name))
        .map((c) => [c.name, `${c.description} (${c.source})`] as [string, string]),
    ],
    [custom],
  );

  const frame = useTicker(120, busy || !modelReady); // each tick redraws the frame: ~8 fps is smooth enough

  // Terminal title shows whether quail is working, so a backgrounded tab tells you when it's done.
  const titled = !oneShot && !!stdout.isTTY && session.config.ui.notify;
  // Save the terminal's own title before setting ours, and put it back on exit (xterm title stack; ignored
  // where unsupported). This effect must come first: effects run in order.
  useEffect(() => {
    if (!titled) return;
    stdout.write('\x1b[22;0t');
    shutdown.setTerminalMode('title', true);
    return () => {
      stdout.write('\x1b[23;0t');
      shutdown.setTerminalMode('title', false);
    };
  }, [titled, stdout]);
  const waiting = !!approval;
  useEffect(() => {
    if (!titled) return;
    // Name the project so several quail tabs can be told apart; strip control characters from the path.
    const project = basename(session.cwd).replace(/[\x00-\x1f\x7f]/g, '');
    const state = waiting ? ['⏸ ', ' — waiting for you'] : busy ? ['◐ ', ' — working'] : ['', ''];
    stdout.write(`\x1b]0;${state[0]}quail · ${project}${state[1]}\x07`);
  }, [busy, waiting, titled, stdout, session.cwd]);
  // A turn that has been running a while stops to ask: you have probably switched away, so say so.
  useEffect(() => {
    if (!approval || !titled || !turnStart) return;
    if ((Date.now() - turnStart) / 1000 < session.config.ui.notifyAfter) return;
    const style = session.config.ui.notifyStyle;
    if (style !== 'system') stdout.write('\x07');
    if (style !== 'bell')
      notify(
        'quail needs your OK',
        `${tildify(session.cwd)}`,
        `${toolVerb[approval.req.tool.name] ?? approval.req.tool.name} ${approval.req.label}`.trim(),
      );
  }, [approval]);
  /** After a long turn, ring the bell (terminals badge the tab or bounce the dock). */
  const finished = (wallSeconds: number, answer: string) => {
    if (!titled || wallSeconds < session.config.ui.notifyAfter) return;
    const style = session.config.ui.notifyStyle;
    if (style !== 'system') stdout.write('\x07');
    if (style !== 'bell')
      notify('quail', `Done in ${duration(wallSeconds)} · ${tildify(session.cwd)}`, speakable(answer, 200));
  };
  // Refresh the status line now and then (background jobs finish on their own).
  useTicker(2000, !busy && !oneShot);

  useEffect(() => {
    warm?.then(() => setModelReady(true));
  }, [warm]);

  // Custom status line: a shell command from the config, given the session as JSON.
  const refreshStatus = useCallback(() => {
    const s = sessionRef.current;
    if (!s.config.statusLine) return;
    const input = JSON.stringify({
      session_id: s.id,
      mode: s.mode,
      model: s.model,
      cwd: s.cwd,
      auto: s.auto,
      plan_mode: s.planMode,
      context_used: s.contextUsage,
      git_branch: s.gitBranch,
      worktree: s.worktree?.branch,
      jobs_running: runningJobs().length,
    });
    void runShell(s.config.statusLine, { cwd: s.cwd, input, timeoutSec: 5 }).then((r) =>
      setStatusText(r.code === 0 ? (r.stdout.trim().split('\n')[0] ?? '') : ''),
    );
  }, []);

  const push = useCallback((...xs: NewItem[]) => {
    setItems((prev) => [...prev, ...xs.map((x) => ({ ...x, id: nextId++ }) as Item)]);
  }, []);
  const notice = useCallback((text: string, tone: Tone = 'info') => push({ kind: 'notice', text, tone }), [push]);
  const md = useCallback(
    (text: string) => push({ kind: 'md', first: true, rendered: renderMarkdown(text, width), source: text, width }),
    [push, width],
  );

  // Replay a resumed conversation into the transcript.
  const replay = useCallback(
    (s: Session) => {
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
            const risk = (typeof tool?.risk === 'string' ? tool.risk : 'exec') as Risk;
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
      push(...out);
    },
    [push, width],
  );

  useEffect(() => {
    if (session.messages.length) {
      replay(session);
      notice(`Resumed “${session.title ?? 'session'}”`, 'ok');
    }
    if (session.settings.untrusted && !oneShot) notice(session.settings.untrusted, 'warn');
    const autoWarning = autoModeWarning(session);
    if (autoWarning && !oneShot) notice(autoWarning, 'warn');
    for (const c of mcpClients())
      if (!c.alive) notice(`MCP server ${c.name} didn't start: ${c.error ?? 'unknown error'} (/mcp)`, 'warn');
    const issues = session.config.configIssues ?? [];
    if (issues.length && !oneShot)
      notice(
        `config.toml: ${issues.map((i) => `${i.path} ${i.message}`).join(' · ')} (quail doctor checks it)`,
        'warn',
      );
    if (session.worktree)
      notice(`Working in worktree ${session.worktree.branch} (${tildify(session.worktree.path)})`, 'info');
    refreshStatus();
    if (initialPrompt) void runTurn(initialPrompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── one conversation turn ─────────────────────────────────────────────────
  async function runTurn(
    text: string,
    opts: { display?: string; images?: string[]; model?: string; think?: boolean } = {},
  ) {
    const s = sessionRef.current;
    if (!oneShot) push({ kind: 'user', text: opts.display ?? text });
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setPhase('waiting');
    setVerb(VERBS[Math.floor(Math.random() * VERBS.length)]);
    const turnStarted = Date.now();
    setTurnStart(turnStarted);
    setTurnOut({ tokens: 0, tools: 0 });
    let outChars = 0;
    const grew = (n: number) => {
      outChars += n;
      const t = Math.round(outChars / 4);
      setTurnOut((o) => (o.tokens === t ? o : { ...o, tokens: t }));
    };

    // Per-command overrides (custom commands can pin a model or thinking).
    const restore = { model: s.model, think: s.think };
    if (opts.model) s.model = opts.model;
    if (opts.think !== undefined) s.think = opts.think;

    let text$ = '';
    let spoken = ''; // this turn's last answer, for /say
    let thinking$ = '';
    let thinkStart = 0;
    let thoughtCommitted = false;
    let firstBlock = true;
    let tokens = 0;
    let tps = 0;
    let modelSeconds = 0;
    let promptTok = 0;
    let cachedTok = 0;
    let prefillMs = 0;
    let model = s.model;

    const commitThought = () => {
      if (thinking$ && !thoughtCommitted) {
        thoughtCommitted = true;
        push({ kind: 'thought', seconds: (Date.now() - thinkStart) / 1000, text: thinking$ });
        setLiveThinking('');
      }
    };
    const commitText = (all: boolean) => {
      const [stable, rest] = all ? [text$.trim(), ''] : splitStable(text$);
      if (stable) {
        push({
          kind: 'md',
          rendered: renderMarkdown(stable, width, { collapse: true }),
          first: firstBlock,
          source: stable,
          width,
        });
        firstBlock = false;
        text$ = rest;
      } else if (all) text$ = '';
      setLiveText(text$);
    };

    try {
      for await (const ev of s.run(text, {
        signal: ac.signal,
        images: opts.images,
        approve: (req) => new Promise((resolve) => setApproval({ req, resolve })),
      })) {
        if (ev.type !== 'request' && ev.type !== 'checkpoint') setReading(0);
        switch (ev.type) {
          case 'request':
            setReading(ev.newTokens);
            setPhase('waiting');
            break;
          case 'thinking':
            if (!thinking$) thinkStart = Date.now();
            thinking$ += ev.text;
            grew(ev.text.length);
            setPhase('thinking');
            setLiveThinking(thinking$);
            break;
          case 'text':
            commitThought();
            text$ += ev.text;
            grew(ev.text.length);
            setPhase('streaming');
            commitText(false);
            break;
          case 'assistant':
            if (ev.message.content.trim()) spoken = ev.message.content;
            commitThought();
            commitText(true);
            tokens += ev.stats.evalTokens;
            modelSeconds += ev.stats.seconds;
            promptTok += ev.stats.metrics.promptTokens;
            cachedTok += ev.stats.metrics.cachedTokens;
            prefillMs += ev.stats.metrics.prefillMs;
            tps = ev.stats.tokensPerSec;
            model = s.model;
            setLastStats({ tps });
            thinking$ = '';
            thoughtCommitted = false;
            firstBlock = true;
            setPhase('waiting');
            break;
          case 'tool_progress':
            setRunningTool((r) => (r ? { ...r, detail: ev.text } : r));
            break;
          case 'plan':
            rerender();
            break;
          case 'mode':
            notice(
              `Plan approved — ${ev.auto ? 'auto mode on, implementing' : 'implementing (edits ask first)'}`,
              'ok',
            );
            rerender();
            break;
          case 'tool_start': {
            const tool = s.tools.find((t) => t.name === ev.name);
            const risk = (
              typeof tool?.risk === 'string'
                ? tool.risk
                : ev.name === 'web_search' || ev.name === 'fetch_url'
                  ? 'network'
                  : 'exec'
            ) as Risk;
            setRunningTool({ name: ev.name, label: ev.label, risk, since: Date.now() });
            setPhase('tool');
            break;
          }
          case 'tool_end': {
            setRunningTool(null);
            setTurnOut((o) => ({ ...o, tools: o.tools + 1 }));
            setPhase('waiting');
            if (ev.result.hidden) break;
            const tool = s.tools.find((t) => t.name === ev.name);
            const risk = (
              typeof tool?.risk === 'string'
                ? tool.risk
                : ev.name === 'run_command'
                  ? 'exec'
                  : ev.name === 'web_search' || ev.name === 'fetch_url'
                    ? 'network'
                    : 'safe'
            ) as Risk;
            push({ kind: 'tool', name: ev.name, label: ev.label, risk, result: ev.result, ms: ev.ms });
            break;
          }
          case 'escalated':
            notice(
              `The small model ${ev.reason} — handing this turn to ${ev.to}. Loading it can take a moment.`,
              'warn',
            );
            setVerb('Calling in the big bird');
            rerender();
            break;
          case 'compacting':
            setPhase('compacting');
            break;
          case 'compacted':
            notice(
              `Context was ${Math.round(ev.before * 100)}% full — compacted to ${Math.round(s.contextUsage * 100)}%; the task, decisions and files are pinned`,
              'info',
            );
            break;
          case 'notice':
            if (ev.discard) {
              // The step is redone: close off what was streamed so the retry starts its own block.
              commitThought();
              commitText(true);
              thinking$ = '';
              thoughtCommitted = false;
              firstBlock = true;
            }
            notice(ev.text, 'warn');
            break;
        }
      }
      if (s.config.voice.speak && spoken)
        speak(speakable(spoken), { voice: s.config.voice.name, rate: s.config.voice.rate });
      const wall = (Date.now() - turnStarted) / 1000;
      if (tokens)
        push({
          kind: 'stats',
          model,
          tokens,
          tps,
          seconds: modelSeconds,
          cached: promptTok ? cachedTok / promptTok : undefined,
          prefill: prefillMs / 1000,
          wall,
        });
      finished(wall, spoken);
    } catch (e) {
      commitThought();
      if (text$.trim()) commitText(true);
      const err = e as Error;
      if (err.name === 'AbortError' || ac.signal.aborted) notice('Interrupted', 'warn');
      else notice(err.message, 'error');
    } finally {
      if (opts.model) s.model = restore.model;
      if (opts.think !== undefined) s.think = restore.think;
      setLiveText('');
      setLiveThinking('');
      setReading(0);
      setRunningTool(null);
      setApproval(null);
      setBusy(false);
      abortRef.current = null;
      refreshStatus();
      if (oneShot) setTimeout(() => exit(), 0);
      else drainQueue();
    }
  }

  // ── leaving: offer to remember things from the chat ───────────────────────
  async function requestExit() {
    const s = sessionRef.current;
    if (exiting.current) return exit();
    exiting.current = true;
    const userTurns = s.messages.filter((m) => m.role === 'user').length;
    const steps = exitSteps({ busy, mode: s.mode, userTurns });
    if (steps.abortTurn) {
      approval?.resolve('no');
      setApproval(null);
      abortRef.current?.abort();
    }
    if (!steps.offerMemories) return exit();
    setBusy(true);
    setPhase('remembering');
    try {
      const facts = await suggestMemories(s.config, s.messages);
      setBusy(false);
      if (facts.length) setReview(facts);
      else exit();
    } catch {
      exit();
    }
  }

  // ── slash commands ────────────────────────────────────────────────────────
  async function command(line: string) {
    const { cmd, args } = parseSlash(line);
    // Keyword commands compare a trimmed word; free text (custom commands, /rename) gets `args` as typed.
    const arg = args.trim();
    const rest = arg ? arg.split(/\s+/) : [];
    const s = sessionRef.current;

    // Read again so the command runs as it is on disk now (its trust is checked against that text).
    const customCmd = loadCommands(s.cwd).find((c) => c.name === cmd.toLowerCase());
    if (customCmd && !BUILTIN.some(([b]) => b === cmd)) {
      const expanded = await expandCommand(customCmd, args, s.cwd);
      if (expanded.notice) notice(expanded.notice, 'warn');
      const run = { text: expanded.text, display: line, typed: line, model: customCmd.model, think: customCmd.think };
      if (busy) enqueue(run);
      else void runTurn(run.text, run);
      return;
    }

    // These change the conversation or files under the agent's feet: only between turns.
    if (
      busy &&
      [
        '/retry',
        '/rewind',
        '/undo',
        '/clear',
        '/resume',
        '/sessions',
        '/compact',
        '/model',
        '/heavy',
        '/export',
      ].includes(cmd)
    ) {
      notice(`${cmd} has to wait until quail is done — press esc to interrupt first`, 'warn');
      return;
    }

    switch (cmd) {
      case '/help':
      case '/?':
        md(
          [
            '**Commands**',
            ...commands.map(([c, d]) => `- \`${c}\` — ${d}`),
            '',
            `_Add your own: Markdown prompts in \`${tildify(commandsDir())}/\` or \`.quail/commands/\` (use \`$ARGUMENTS\` and \`!\\\`shell\\\`\`)._`,
            '',
            '**Shortcuts**',
            '- `enter` send · `shift+enter`, `alt+enter`, `ctrl+j` or `\\` + `enter` newline',
            '- `esc` interrupt · `esc esc` clear the input · `ctrl+o` expand / fold code, thinking and tool output · `/output` last tool output in full · `ctrl+l` redraw · `ctrl+c` twice to quit · `shift+tab` cycle ask first → auto → plan mode',
            '- fullscreen: `option+↑`/`↓` or `shift+↑`/`↓` scroll the transcript · `PgUp`/`PgDn` a page · `ctrl+Home`/`ctrl+End` top / bottom · `enter` back to the bottom',
            '- `↑`/`↓` history · `ctrl+r` search history · `ctrl+g` write in $EDITOR · `tab` complete a command or `@path` · drag an image in or `ctrl+v` to paste one',
            '- `@path` attaches a file or folder · `!cmd` runs a shell command and adds its output to the conversation',
          ].join('\n'),
        );
        break;
      case '/exit':
      case '/quit':
        void requestExit();
        break;
      case '/clear':
        s.clear();
        console.clear();
        setItems([{ id: nextId++, kind: 'banner' }]);
        break;
      case '/say': {
        if (arg === 'stop') {
          stopSpeaking();
          break;
        }
        if (process.platform !== 'darwin') return notice('/say uses macOS `say`, which is not available here', 'warn');
        s.config.voice.speak = !s.config.voice.speak;
        if (!s.config.voice.speak) stopSpeaking();
        notice(
          s.config.voice.speak
            ? `Reading answers aloud${s.config.voice.name ? ` (${s.config.voice.name})` : ''} — /say stop silences one, /say turns it off`
            : 'Stopped reading answers aloud',
          'ok',
        );
        break;
      }
      case '/output':
        showLastOutput();
        break;
      case '/think':
        s.think = !s.think;
        notice(`Thinking ${s.think ? 'on' : 'off'}`, 'ok');
        break;
      case '/auto':
        toggleAuto();
        break;
      case '/plan':
        if (arg === 'clear') {
          s.plan = [];
          notice('Plan cleared', 'ok');
          break;
        }
        if (arg === 'show' || (busy && !arg)) {
          md(s.plan.length ? `**Plan**\n\n\`\`\`\n${renderPlan(s.plan)}\n\`\`\`` : '_No plan yet._');
          break;
        }
        if (s.mode !== 'code') return notice('Plan mode is for code mode', 'info');
        setPlanMode(!s.planMode);
        break;
      case '/agents': {
        const agents = loadAgents(s.cwd);
        md(
          [
            '**Subagents** — the model hands them jobs with the `task` tool; each works in its own context.',
            '',
            ...agents.map(
              (a) =>
                `- \`${a.name}\` _(${a.source}${a.model ? ` · ${a.model}` : ''})_ — ${a.description}  \n  tools: ${a.tools.join(', ')}`,
            ),
            '',
            `_Add your own: Markdown files in \`~/.config/quail/agents/\` or \`.quail/agents/\` with \`description\`, \`tools\`, \`model\` frontmatter._`,
          ].join('\n'),
        );
        break;
      }
      case '/jobs': {
        const [sub, n] = rest;
        if (sub === 'kill') {
          const id = Number(n?.replace('#', ''));
          return notice(killJob(id) ? `Stopped job #${id}` : `Job ${n ?? ''} is not running`, 'ok');
        }
        const all = listJobs();
        if (sub && /^#?\d+$/.test(sub)) {
          const j = all.find((x) => x.id === Number(sub.replace('#', '')));
          if (!j) return notice(`No job ${sub}`, 'error');
          md(
            `**#${j.id}** \`${j.command}\` — ${j.exitCode === undefined ? 'running' : `exited ${j.exitCode}`}\n\n\`\`\`\n${j.out.trim().split('\n').slice(-40).join('\n') || '(no output)'}\n\`\`\``,
          );
          break;
        }
        md(
          all.length
            ? `**Background jobs** _(\`/jobs <n>\` output · \`/jobs kill <n>\`)_\n\n${all.map((j) => `- \`#${j.id}\` ${j.exitCode === undefined ? '● running' : `exited ${j.exitCode}`} · \`${j.command}\``).join('\n')}`
            : '_No background jobs. The model starts them with `run_command background=true`._',
        );
        break;
      }
      case '/trust': {
        const files = trustProject(s.cwd);
        s.reloadSettings();
        notice(trustedSummary(files, s.cwd), 'ok');
        break;
      }
      case '/permissions':
      case '/hooks': {
        const st = s.settings;
        const list = (xs: string[]) => (xs.length ? xs.map((x) => `\`${x}\``).join(', ') : '_none_');
        md(
          [
            '**Permissions** _(deny > ask > allow; dangerous commands always ask)_',
            `- allow: ${list(st.rules.allow)}`,
            `- ask: ${list(st.rules.ask)}`,
            `- deny: ${list(st.rules.deny)}`,
            '',
            '**Checks**',
            `- after each edit: ${st.checks.afterEdit ? `\`${st.checks.afterEdit}\`` : '_off_'}`,
            `- before finishing: ${st.checks.verify ? `\`${st.checks.verify}\` (up to ${st.checks.maxRounds} fix rounds)` : '_off_'}`,
            '',
            '**Hooks**',
            ...(st.hooks.length
              ? st.hooks.map((h) => `- ${h.event}${h.match ? ` (${h.match})` : ''}: \`${h.command}\``)
              : ['- _none_']),
            '',
            `_Edit \`${tildify(configPath())}\` or \`.quail/settings.toml\`${st.untrusted ? ` — ${st.untrusted}` : ''}. “Always allow in this project” answers are saved for you too._`,
          ].join('\n'),
        );
        break;
      }
      case '/web': {
        const order = ['off', 'auto', 'always'] as const;
        s.grounding =
          (arg as (typeof order)[number]) && order.includes(arg as never)
            ? (arg as (typeof order)[number])
            : order[(order.indexOf(s.grounding) + 1) % 3];
        const provider = searchProvider(s.config);
        notice(
          `Web grounding: ${s.grounding}${s.grounding === 'auto' ? ' (the model searches when it needs to)' : s.grounding === 'always' ? ' (searches before every answer)' : ' (no web search)'}` +
            (provider || s.grounding === 'off' ? '' : ' — but no search provider is configured; see /config'),
          provider || s.grounding === 'off' ? 'ok' : 'warn',
        );
        rerender();
        break;
      }
      case '/heavy': {
        const heavy = s.config.models.heavy;
        const target = s.model === heavy ? s.config.models[s.mode] : heavy;
        if (target === heavy) await makeRoomFor(s.config.host, heavy); // the big model needs the GPU to itself
        s.model = target;
        notice(
          `Model → ${target}${target === heavy ? ' (heavy — first reply loads it, may take a moment)' : ''}`,
          'ok',
        );
        break;
      }
      case '/model':
        if (arg === 'save') {
          // Make the current model this mode's default, editing only that line of config.toml.
          try {
            saveModelChoice(configPath(), s.mode, s.model);
            s.config.models[s.mode] = s.model;
            notice(
              `Saved: ${s.mode} mode now starts with ${s.model} (${tildify(configPath())}, [models] ${s.mode})`,
              'ok',
            );
          } catch (e) {
            notice(`Couldn't save to ${tildify(configPath())}: ${(e as Error).message}`, 'error');
          }
          break;
        }
        if (arg) {
          s.model = arg;
          const r = remoteModel(arg);
          if (r && !r.apiKey)
            notice(
              `Model → ${arg}, but ${r.provider} isn't connected yet — /connect ${r.provider} to add your key`,
              'warn',
            );
          else notice(`Model → ${arg}`, 'ok');
        } else {
          try {
            const providers = listProviders().filter((p) => p.ready);
            // With a hosted provider set up, a stopped Ollama shouldn't block the picker.
            const all = await listModels(s.config.host).catch((e) => (providers.length ? [] : Promise.reject(e)));
            const caps = await Promise.all(all.map((m) => modelCapabilities(s.config.host, m.name)));
            const models = all
              .map((m, i) => ({ ...m, caps: caps[i] }))
              .filter((m) => !m.caps.length || m.caps.includes('completion'));
            const remote = providers.flatMap((p) =>
              [...p.models, ...(s.model.startsWith(`${p.name}/`) && !p.models.includes(s.model) ? [s.model] : [])].map(
                (name) => ({ name, provider: p.name, hint: 'hosted' }),
              ),
            );
            // OpenRouter and NVIDIA: the whole catalog once connected (tool callers first); otherwise a way to connect.
            const catalogItems = async (
              provider: string,
              label: string,
              load: () => Promise<{ id: string; hint: string }[]>,
            ): Promise<{ label: string; value: string; hint: string }[]> => {
              if (!providers.some((p) => p.name === provider)) return [];
              try {
                const items = (await load()).map((m) => ({
                  label: `${provider}/${m.id}`,
                  value: `${provider}/${m.id}`,
                  hint: `${m.hint}${`${provider}/${m.id}` === s.model ? ' · (current)' : ''}`,
                }));
                // Configured models that are in the catalog are listed from it, with its details.
                const listed = new Set(items.map((i) => i.value));
                for (let i = remote.length - 1; i >= 0; i--) if (listed.has(remote[i].name)) remote.splice(i, 1);
                return items;
              } catch (e) {
                notice(`${(e as Error).message} — showing the configured ${label} models only`, 'warn');
                return [];
              }
            };
            const orItems = await catalogItems('openrouter', 'OpenRouter', async () => {
              const { openRouterModels, modelHint, sortForPicker } = await import('../llm/openrouter');
              return sortForPicker(await openRouterModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
            });
            const nvItems = await catalogItems('nvidia', 'NVIDIA', async () => {
              const { nvidiaModels, modelHint, sortForPicker } = await import('../llm/nvidia');
              return sortForPicker(await nvidiaModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
            });
            const connectItems = listProviders()
              .filter((p) => !p.ready && KEY_PAGES[p.name])
              .map((p) => ({
                label: `Connect ${p.name}…`,
                value: `__connect:${p.name}`,
                hint:
                  p.name === 'nvidia'
                    ? 'hosted NIM models, free quota — paste an API key'
                    : 'hosted models — paste an API key',
              }));
            setPicker({
              title: 'Choose a model',
              items: [
                ...models.map((m) => ({
                  label: m.name,
                  value: m.name,
                  hint: [
                    m.params,
                    `${(m.size / 1e9).toFixed(1)} GB`,
                    fitHint(m.size),
                    m.caps.includes('vision') ? 'vision' : '',
                    m.caps.includes('tools') ? '' : 'no tools',
                    m.name === s.model ? '(current)' : '',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                })),
                ...remote.map((m) => ({
                  label: m.name,
                  value: m.name,
                  hint: [m.hint, m.name === s.model ? '(current)' : ''].filter(Boolean).join(' · '),
                })),
                ...orItems,
                ...nvItems,
                ...connectItems,
              ],
              onSelect: (v) => {
                if (v.startsWith('__connect:')) return setConnect({ provider: v.slice('__connect:'.length) });
                s.model = v;
                notice(
                  `Model → ${v}${isRemote(v) ? ' (hosted: your messages go to the provider)' : ''} · /model save keeps it for ${s.mode} mode`,
                  'ok',
                );
              },
            });
          } catch (e) {
            notice((e as Error).message, 'error');
          }
        }
        break;
      case '/connect': {
        const provider = arg || 'openrouter';
        if (!listProviders().some((p) => p.name === provider))
          return notice(
            `No provider "${provider}" — known: ${listProviders()
              .map((p) => p.name)
              .join(', ')}`,
            'warn',
          );
        if (busy) return notice('/connect has to wait until quail is done', 'warn');
        setConnect({ provider });
        break;
      }
      case '/perf':
        md(perfReport(s));
        break;
      case '/mcp':
        md(mcpReport());
        break;
      case '/rename': {
        if (!arg) return notice(`This session is “${s.title ?? 'untitled'}” — /rename <title> to change it`, 'info');
        s.title = sessionTitle(args);
        if (s.messages.length) store.renameSession(s.id, s.title);
        notice(`Renamed to “${s.title}”`, 'ok');
        break;
      }
      case '/doctor':
        md(doctorMarkdown(await runDoctor(s.config, { tty: stdout })));
        break;
      case '/context':
        // An estimate before the first turn: reading frozenPrefix here would freeze it with the regex repo map.
        md(contextReport(s.contextSnapshot(), stripContext));
        break;
      case '/compact':
        setBusy(true);
        setPhase('compacting');
        try {
          const { text, tone } = compactNotice(await s.compact());
          notice(text, tone);
        } catch (e) {
          notice((e as Error).message, 'error');
        } finally {
          setBusy(false);
          drainQueue();
        }
        break;
      case '/undo': {
        try {
          const r = await undoLast();
          if (!r) notice('Nothing to undo', 'info');
          else if (r.ok) notice(`Reverted last change to ${tildify(r.path)}`, 'ok');
          else notice(`Didn't undo ${tildify(r.path)}: ${r.reason}`, 'warn');
        } catch (e) {
          notice(`Undo failed: ${(e as Error).message}`, 'error');
        }
        break;
      }
      case '/diff': {
        const cps = s.checkpoints;
        const which = arg === 'turn' || arg === 'git' ? arg : 'session';
        const cp = which === 'turn' ? cps?.list.at(-1) : cps?.list[0];
        let patch: string;
        let what: string;
        try {
          if (which !== 'git' && cps && cp) {
            patch = await cps.diffSince(cp);
            what = which === 'turn' ? `since the start of “${cp.label}”` : 'this session';
          } else {
            const r = await runShell('git diff --no-color --no-ext-diff --find-renames HEAD', {
              cwd: s.cwd,
              timeoutSec: 20,
            });
            if (r.code !== 0)
              return notice(
                which === 'git'
                  ? 'Not a git repository (or no commits yet)'
                  : 'Nothing to compare against: no checkpoints yet and this is not a git repository',
                'info',
              );
            patch = r.stdout;
            what = 'in the working tree (vs. HEAD; new untracked files are not shown)';
          }
        } catch (e) {
          return notice(`Couldn't get the diff: ${(e as Error).message}`, 'error');
        }
        if (!patch.trim()) return notice(`No changes ${what}`, 'info');
        notice(`Changes ${what}`, 'info');
        push({ kind: 'md', first: true, rendered: renderDiff(patch, 400, s.cwd) });
        break;
      }
      case '/retry': {
        // The last message you typed (not a !shell run), and the turn it started.
        const at = s.messages.findLastIndex(
          (m) => m.role === 'user' && !m.content.startsWith('<user_shell') && !isHarnessMessage(m.content),
        );
        if (at < 0) return notice('Nothing to retry yet', 'info');
        const last = s.messages[at];
        const text = stripContext(last.content);
        const images = (last as { images?: string[] }).images;
        const cp = s.checkpoints?.list.findLast((c) => c.messageCount === at);
        let changed: string[] = [];
        if (cp) {
          try {
            changed = await s.checkpoints!.restore(cp);
          } catch (e) {
            return notice(`Retry failed: couldn't restore files — ${(e as Error).message}`, 'error');
          }
        }
        s.truncate(at);
        s.lastPromptTokens = 0;
        s.save();
        console.clear();
        setItems([{ id: nextId++, kind: 'banner' }]);
        setTimeout(() => {
          replay(s);
          notice(
            `Retrying${changed.length ? ` — restored ${changed.length} file${changed.length === 1 ? '' : 's'} first` : ''}`,
            'info',
          );
          // Through the normal path, so @file mentions are attached again; pasted images ride along as they were.
          if (images?.length) void runTurn(text, { images });
          else void submitMessage(text);
        }, 0);
        break;
      }
      case '/rewind': {
        const cps = s.checkpoints;
        if (!cps)
          return notice(
            s.mode === 'code' ? 'Checkpoints are off (config: checkpoints = true)' : 'Rewind is for code mode',
            'info',
          );
        if (!cps.list.length) return notice('No checkpoints yet — one is taken at the start of every turn', 'info');
        setPicker({
          title: 'Rewind to before…',
          items: [...cps.list].reverse().map((cp) => ({ label: cp.label, value: cp.sha, hint: ago(cp.time) })),
          onSelect: async (sha) => {
            const cp = cps.list.find((c) => c.sha === sha)!;
            try {
              const changed = await cps.restore(cp);
              s.truncate(cp.messageCount);
              s.lastPromptTokens = 0;
              s.save();
              console.clear();
              setItems([{ id: nextId++, kind: 'banner' }]);
              setTimeout(() => {
                replay(s);
                notice(
                  `Rewound to before “${cp.label}” — ${changed.length ? `restored ${changed.length} file${changed.length === 1 ? '' : 's'}` : 'no file changes'}, conversation trimmed`,
                  'ok',
                );
                if (changed.length)
                  md(
                    changed
                      .slice(0, 15)
                      .map((c) => `- \`${c.replace(/\t/, '` `')}\``)
                      .join('\n'),
                  );
              }, 0);
            } catch (e) {
              notice(`Rewind failed: ${(e as Error).message}`, 'error');
            }
          },
        });
        break;
      }
      case '/resume':
      case '/sessions': {
        store.repairTitles(stripContext);
        const sessions = (
          cmd === '/sessions' && arg ? store.searchSessions(arg, 20) : store.listSessions(s.mode, 20)
        ).filter((x) => x.id !== s.id);
        if (!sessions.length) return notice(arg ? `No sessions mention “${arg}”` : 'No earlier sessions', 'info');
        const load = (id: string) => {
          const row = store.loadSession(id);
          if (!row) return notice('Session not found', 'error');
          const next = resumeSession(s, row);
          sessionRef.current = next;
          onSession?.(next);
          console.clear();
          setItems([{ id: nextId++, kind: 'banner' }]);
          setTimeout(() => {
            replay(next);
            notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
          }, 0);
        };
        if (cmd === '/resume' && arg) load(arg);
        else
          setPicker({
            title: arg ? `Sessions mentioning “${arg}”` : 'Resume a session',
            items: sessions.map((x) => ({
              label: x.title ?? '(untitled)',
              value: x.id,
              hint: `${x.mode} · ${ago(x.updated)} · ${tildify(x.cwd)}`,
            })),
            onSelect: load,
          });
        break;
      }
      case '/copy': {
        const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
        if (!last) return notice('Nothing to copy yet', 'info');
        let text = last.content;
        let what = 'answer';
        const blocks = codeBlocks(last.content);
        if (arg === 'list') {
          if (!blocks.length) return notice('The last answer has no code blocks', 'info');
          md(
            [
              '**Code blocks in the last answer** — `/copy <n>` copies one',
              '',
              ...blocks.map(
                (b, i) =>
                  `${i + 1}. \`${b.lang || 'text'}\` · ${b.code.split('\n').length} line${b.code.split('\n').length === 1 ? '' : 's'} — \`${b.code.split('\n')[0].slice(0, 60).replace(/`/g, "'")}\``,
              ),
            ].join('\n'),
          );
          break;
        }
        if (arg === 'code' || /^\d+$/.test(arg)) {
          if (!blocks.length) return notice('The last answer has no code block', 'info');
          const n = arg === 'code' ? blocks.length : Number(arg);
          if (n < 1 || n > blocks.length)
            return notice(
              `The last answer has ${blocks.length} code block${blocks.length === 1 ? '' : 's'} — /copy list shows them`,
              'info',
            );
          text = blocks[n - 1].code;
          what = `code block ${n} of ${blocks.length}`;
        }
        notice(
          copyToClipboard(text) ? `Copied ${what} (${text.length.toLocaleString()} chars)` : 'Clipboard unavailable',
          'ok',
        );
        break;
      }
      case '/export': {
        if (!s.messages.length) return notice('Nothing to export yet', 'info');
        const file = arg || join(s.cwd, `quail-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`);
        try {
          writeFileSync(file, toMarkdown(s.title ?? 'quail conversation', s.model, s.messages));
          notice(`Saved ${tildify(file)}`, 'ok');
        } catch (e) {
          notice((e as Error).message, 'error');
        }
        break;
      }
      case '/memory':
      case '/memories': {
        if (rest[0] === 'forget' && rest[1]) {
          const ok = store.deleteMemory(Number(rest[1].replace('#', '')));
          return notice(ok ? `Forgot #${rest[1]}` : `No memory ${rest[1]}`, ok ? 'ok' : 'error');
        }
        const mems = store.allMemories(50);
        md(
          mems.length
            ? `**What I remember** _(\`/memory forget <id>\` to remove)_\n\n${mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n')}`
            : "_No memories yet. Tell me about yourself and I'll remember what matters._",
        );
        break;
      }
      case '/todos': {
        const todos = store.listTodos();
        md(
          todos.length
            ? `**Todos**\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` _(due ${t.due})_` : ''} \`#${t.id}\``).join('\n')}`
            : '_No open todos._',
        );
        break;
      }
      case '/config':
        ensureConfigFile();
        md(
          [
            `- Config: \`${tildify(configPath())}\``,
            `- Persona: \`${tildify(personaPath())}\` _(free-form notes on how quail should talk to you)_`,
            `- Custom commands: \`${tildify(commandsDir())}/*.md\` and \`.quail/commands/*.md\``,
            `- Web search: ${searchProvider(s.config) ?? 'not configured — run `quail setup search`'}`,
            `- Grounding: ${s.grounding} · escalation after ${s.escalateAfter || 'never'} failures → \`${s.config.models.heavy}\``,
          ].join('\n'),
        );
        break;
      default:
        notice(`Unknown command ${cmd} — try /help`, 'warn');
    }
  }

  function toggleAuto() {
    const s = sessionRef.current;
    s.auto = !s.auto;
    if (s.auto) s.planMode = false;
    const warning = autoModeWarning(s);
    if (warning) notice(warning, 'warn');
    rerender();
    if (s.auto && approval && !approval.req.reason && approval.req.tool.name !== 'exit_plan') {
      approval.resolve('yes');
      setApproval(null);
    }
  }

  function setPlanMode(on: boolean) {
    const s = sessionRef.current;
    s.planMode = on;
    if (on) s.auto = false;
    notice(on ? 'Plan mode: quail investigates read-only, then asks you to approve a plan' : 'Plan mode off', 'ok');
    rerender();
  }

  /** shift+tab: code mode cycles ask first → auto → plan; elsewhere it toggles auto. */
  function cycleMode() {
    const s = sessionRef.current;
    if (s.mode !== 'code') return toggleAuto();
    if (approval) return toggleAuto();
    if (s.planMode) {
      s.planMode = false;
      return rerender();
    }
    if (s.auto) {
      s.auto = false;
      s.planMode = true;
      return rerender();
    }
    toggleAuto();
  }

  /** `!cmd`: run it here, show it, and add the output to the conversation. */
  async function runBang(cmd: string) {
    const s = sessionRef.current;
    if (!cmd) return;
    push({ kind: 'user', text: `! ${cmd}` });
    setBusy(true);
    setPhase('tool');
    const started = Date.now();
    setTurnStart(started);
    setTurnOut({ tokens: 0, tools: 0 });
    setRunningTool({ name: 'run_command', label: cmd, risk: 'exec', since: started });
    const ac = new AbortController();
    abortRef.current = ac;
    let tail = '';
    let shown = 0;
    const onOutput = (chunk: string) => {
      tail = (tail + chunk).slice(-2000);
      if (Date.now() - shown < 200) return;
      // eslint-disable-next-line no-control-regex
      const line = tail
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .split(/[\r\n]+/)
        .map((l) => l.trim())
        .filter(Boolean)
        .at(-1);
      if (!line) return;
      shown = Date.now();
      setRunningTool((t) => (t ? { ...t, detail: truncateEnd(line, 200) } : t));
    };
    try {
      const r = await runShell(cmd, { cwd: s.cwd, timeoutSec: 300, signal: ac.signal, onOutput });
      const out = `${r.stdout}${r.stderr ? (r.stdout ? '\n' : '') + r.stderr : ''}`.trim();
      const lines = out ? out.split('\n').length : 0;
      push({
        kind: 'tool',
        name: 'run_command',
        label: cmd,
        risk: 'exec',
        ms: Date.now() - started,
        result: {
          output: out,
          isError: r.code !== 0,
          summary: `${r.timedOut ? 'timed out' : `exit ${r.code}`} · ${lines} lines · added to context`,
          display: out ? out.split('\n').slice(-12).join('\n') : undefined,
        },
      });
      s.messages.push({ role: 'user', content: shellContext(cmd, out, r.code) });
      s.messages.push({ role: 'assistant', content: `(Noted the output of \`${cmd}\`.)` });
      s.save();
    } finally {
      setRunningTool(null);
      setBusy(false);
      abortRef.current = null;
      drainQueue();
    }
  }

  async function submitMessage(v: string, typed?: string) {
    const s = sessionRef.current;
    const mentions = expandMentions(v, s.cwd, s.settings.rules);
    const att = extractImages(mentions.text, s.cwd);
    if (att.images.length) {
      const caps = await modelCapabilities(s.config.host, s.model);
      if (!caps.includes('vision')) {
        notice(`${s.model} can't see images — switch with /model to one marked “vision” (e.g. qwen3.5:4b)`, 'warn');
        return;
      }
    }
    const shown = mentions.files.length || att.images.length ? stripContext(att.text) : typed;
    const chips = [...mentions.files.map((f) => `📄 ${f}`), ...att.names.map((n) => `📎 ${n}`)].join('  ');
    const display = shown !== undefined ? (chips ? `${typed ?? shown}  ${chips}` : shown) : undefined;
    const images = att.images.length ? att.images : undefined;
    if (busy) enqueue({ text: att.text, display, typed: typed ?? v, images });
    else void runTurn(att.text, { display, images });
  }

  const submit = (value: string, typed?: string) => {
    setExitArmed(false);
    setScroll(0);
    const v = value.trim();
    if (!v) return;
    if (history.current.at(-1) !== v) {
      history.current.push(v);
      if (!oneShot) appendHistory(v);
    }
    if (v.startsWith('!')) {
      const cmd = v.slice(1).trim();
      if (!busy) return void runBang(cmd);
      // A shell command typed while busy waits its turn and still runs in the shell.
      if (cmd) enqueue({ text: cmd, typed: typed?.trim() ?? v, shell: true });
      return;
    }
    // A command's arguments arrive as typed, trailing whitespace and all.
    if (v.startsWith('/') && !v.startsWith('//') && !/^\/[^\s]*\//.test(v.split(/\s/)[0]))
      void command(value.trimStart());
    else void submitMessage(v, typed?.trim());
  };

  /** ctrl+z: hand the terminal back to the shell and stop, like any terminal program; `fg` resumes. */
  async function suspend() {
    await suspendTerminal(() =>
      withoutMouse(async () => {
        stdout.write('\nquail is suspended — type fg to come back\n');
        await new Promise<void>((resume) => {
          process.once('SIGCONT', () => resume());
          process.kill(process.pid, 'SIGTSTP');
        });
      }),
    );
    // Inline mode reprints the transcript; fullscreen was redrawn by Ink.
    if (!fullscreen) {
      stdout.write('\x1b[2J\x1b[H'); // clear the screen, not the scrollback
      setStaticKey((k) => k + 1);
    }
  }

  function toggleExpanded() {
    setExpanded((x) => !x);
    setScroll(0);
    // Inline mode printed the transcript into scrollback: wipe the screen and reprint it folded / unfolded.
    if (!fullscreen) {
      stdout.write('\x1b[2J\x1b[3J\x1b[H');
      setStaticKey((k) => k + 1);
    }
  }

  /** /output: the last tool's whole output (the transcript shows only a summary). */
  function showLastOutput() {
    const last = [...items].reverse().find((it): it is Extract<Item, { kind: 'tool' }> => it.kind === 'tool');
    if (!last) return notice('No tool output yet', 'info');
    const out = last.result.output.replace(/\s+$/, '');
    if (!out)
      return notice(
        last.result.summary === 'earlier'
          ? 'Output from before this session was resumed is not kept'
          : 'That tool printed nothing',
        'info',
      );
    const lines = out.split('\n');
    const max = 400;
    const body = lines.slice(0, max).map((l) => chalk.hex(theme.muted)(detab(l)));
    if (lines.length > max) body.push(chalk.hex(theme.faint)(`… ${lines.length - max} more lines`));
    const head =
      chalk
        .hex(theme.accent)
        .bold(
          `▍ ${toolVerb[last.name] ?? last.name}${last.label ? ` ${truncateEnd(last.label.split('\n')[0], 80)}` : ''}`,
        ) + chalk.hex(theme.faint)(` · ${lines.length} line${lines.length === 1 ? '' : 's'}`);
    push({ kind: 'md', first: true, rendered: [head, ...body].join('\n') });
  }

  // ── global keys ───────────────────────────────────────────────────────────
  useInput(
    (input, key) => {
      if (review) {
        if (key.ctrl && input === 'c') exit();
        return;
      }
      if (connect && (key.escape || (key.ctrl && input === 'c'))) return setConnect(null);
      if (key.shift && key.tab) return cycleMode();
      if (key.ctrl && input === 'o') return toggleExpanded();
      if (key.ctrl && input === 'z' && process.platform !== 'win32') return void suspend();
      if (key.ctrl && input === 'l') {
        // Redraw: fullscreen repaints its frame; inline wipes the screen and reprints the transcript.
        if (fullscreen) writeAbove('\x1b[2J\x1b[H');
        else {
          stdout.write('\x1b[2J\x1b[H'); // like a shell's ctrl+l: the screen, not the scrollback
          setStaticKey((k) => k + 1);
        }
        return;
      }
      if (fullscreen && !picker && !approval) {
        const page = Math.max(1, dims.current.view - 2);
        if ((key.pageUp && key.shift) || (key.home && key.ctrl))
          return setScroll(Math.max(0, dims.current.content - dims.current.view));
        if ((key.pageDown && key.shift) || (key.end && key.ctrl)) return setScroll(0);
        if (key.pageUp) return scrollBy(page);
        if (key.pageDown) return scrollBy(-page);
        // shift+↑/↓ or option+↑/↓: a few lines (Mac keyboards have no PgUp/PgDn without fn).
        if ((key.shift || key.meta) && key.upArrow) return scrollBy(3);
        if ((key.shift || key.meta) && key.downArrow) return scrollBy(-3);
        if (key.return && scroll > 0) setScroll(0);
      }
      if (key.escape && !busy) stopSpeaking();
      if (key.escape && busy && !approval && !picker) {
        abortRef.current?.abort();
        return;
      }
      if (key.ctrl && input === 'c') {
        if (phase === 'remembering') return exit();
        if (busy) {
          approval?.resolve('no');
          setApproval(null);
          abortRef.current?.abort();
          return;
        }
        if (picker) return setPicker(null);
        if (exitArmed) return void requestExit();
        setExitArmed(true);
        setTimeout(() => setExitArmed(false), 2000);
      }
    },
    { isActive: !oneShot || !!process.stdin.isTTY },
  );

  // ── render ────────────────────────────────────────────────────────────────
  const elapsed = busy ? Math.floor((Date.now() - turnStart) / 1000) : 0;
  const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`);
  const busyDetail = [
    clock(elapsed),
    turnOut.tokens
      ? `↓ ${turnOut.tokens >= 1000 ? `${(turnOut.tokens / 1000).toFixed(1)}k` : turnOut.tokens} tokens`
      : '',
    turnOut.tools ? `${turnOut.tools} tool${turnOut.tools === 1 ? '' : 's'}` : '',
    phase === 'remembering' ? 'ctrl+c to skip' : 'esc to interrupt',
  ]
    .filter(Boolean)
    .join(' · ');
  const thinkingTail = useMemo(() => {
    const lines = liveThinking.trim().split('\n').filter(Boolean);
    return lines
      .slice(-3)
      .map((l) => detab(l))
      .map((l) => truncateEnd(l, width - 4))
      .join('\n');
  }, [liveThinking, width]);
  const liveRendered = useMemo(
    () => (liveText ? renderMarkdown(liveText, width, { collapse: !expanded, tail: true }) : ''),
    [liveText, width, expanded],
  );
  // The mention list is the expensive part (a walk of the project), so it's loaded once and the completion itself
  // is memoised: keystrokes re-run it, but only the token at the cursor really changes the result.
  const completer = useCallback(
    (value: string, cursor: number) => {
      if (value.includes('@') && !pathsRef.current) pathsRef.current = mentionPaths(session.cwd);
      return complete(value, cursor, commands, pathsRef.current ?? []);
    },
    [commands],
  );
  const ctxPct = Math.round(session.contextUsage * 100);

  const spinnerLabel =
    phase === 'thinking'
      ? 'Thinking'
      : phase === 'tool'
        ? 'Working'
        : phase === 'streaming'
          ? 'Writing'
          : phase === 'compacting'
            ? 'Summarizing earlier conversation'
            : phase === 'remembering'
              ? 'Looking for things worth remembering'
              : phase === 'waiting' && reading >= 1500
                ? `Reading ${reading >= 10_000 ? Math.round(reading / 1000) : (reading / 1000).toFixed(1)}k tokens of prompt`
                : verb;

  // Fullscreen redraws the transcript every frame, so answers can re-wrap to the current width
  // (scrollback can't: what inline mode printed stays wrapped at the old width).
  // Answers are re-rendered from their source when the width or the fold state (ctrl+o) changes.
  const wraps = useRef(new Map<string, string>());
  const rewrapped = (it: Extract<Item, { kind: 'md' }>) => {
    if (!it.source) return it.rendered;
    const key = `${it.id}:${width}:${expanded ? 1 : 0}`;
    let r = wraps.current.get(key);
    if (r === undefined) {
      if (wraps.current.size > 2000) wraps.current.clear();
      wraps.current.set(key, (r = renderMarkdown(it.source, width, { collapse: !expanded })));
    }
    return r;
  };
  const renderItem = (it: Item) => {
    switch (it.kind) {
      case 'banner':
        return (
          <Banner
            key={it.id}
            mode={session.mode}
            model={session.model}
            cwd={session.cwd}
            version={version}
            width={columns || 80}
            tip={
              session.mode === 'code'
                ? 'shift+tab modes · @ files · ! shell · /help'
                : '/help for commands · esc to interrupt'
            }
          />
        );
      case 'user':
        return <UserMessage key={it.id} text={it.text} />;
      case 'md':
        return <AssistantBlock key={it.id} rendered={rewrapped(it)} first={it.first} />;
      case 'thought':
        return <ThoughtLine key={it.id} seconds={it.seconds} text={it.text} expanded={expanded} />;
      case 'tool':
        return (
          <ToolLine
            key={it.id}
            name={it.name}
            label={it.label}
            risk={it.risk}
            result={it.result}
            ms={it.ms}
            expanded={expanded}
          />
        );
      case 'notice':
        return <Notice key={it.id} text={it.text} tone={it.tone} />;
      case 'stats':
        return (
          <StatsLine
            key={it.id}
            model={it.model}
            tokens={it.tokens}
            tps={it.tps}
            seconds={it.seconds}
            cached={it.cached}
            prefill={it.prefill}
            wall={it.wall}
          />
        );
    }
  };
  // Fullscreen: each finished item as rows of text, cached by item and width. renderToString can't run while Ink
  // is rendering (they share the layout engine), so new items are converted just after, and until then they're
  // shown as ordinary components. Only items within a screen of the view are converted: after a resize or ctrl+o
  // the rest keep their last height as an estimate and are converted when the view scrolls near them.
  const rowCache = useRef(new Map<string, string[]>());
  const heights = useRef(new Map<number, number>());
  const rowKey = (it: Item) => `${it.id}:${columns}:${expanded ? 1 : 0}:${it.kind === 'banner' ? session.model : ''}`;
  const viewItems = (): ViewItem<Item>[] =>
    items.map((it) => ({ item: it, rows: rowCache.current.get(rowKey(it)), estimate: heights.current.get(it.id) }));
  const viewNeed = () => scroll + Math.max(dims.current.view, rows || 24) + 1;
  const [, setRowsReady] = useState(0);
  useEffect(() => {
    if (!fullscreen) return;
    const missing = itemsToRender(viewItems(), viewNeed() + Math.max(dims.current.view, rows || 24));
    if (!missing.length) return;
    const t = setImmediate(() => {
      if (rowCache.current.size > 5000) rowCache.current.clear();
      for (const it of missing) {
        const lines = renderToString(renderItem(it), { columns: columns || 80 }).split('\n');
        rowCache.current.set(rowKey(it), lines);
        heights.current.set(it.id, lines.length);
      }
      setRowsReady((v) => v + 1);
    });
    return () => clearImmediate(t);
  });

  const live = (
    <>
      {liveThinking && phase === 'thinking' ? <ThinkingLive frame={frame} tail={thinkingTail} /> : null}
      {liveRendered ? (
        <AssistantBlock rendered={liveRendered} first={!items.length || items[items.length - 1].kind !== 'md'} />
      ) : null}
      {runningTool ? (
        <ToolLine
          name={runningTool.name}
          label={runningTool.label}
          risk={runningTool.risk}
          running
          frame={frame}
          since={runningTool.since}
          detail={runningTool.detail}
        />
      ) : null}
    </>
  );

  const submitKey = async (provider: string, key: string) => {
    if (!key.trim()) return setConnect(null);
    setConnect({ provider, checking: true });
    const { verifyKey } = await import('../setupprovider');
    const v = await verifyKey(provider, key.trim());
    if (!v.ok) return setConnect({ provider, error: `${v.detail} — try again, or esc to cancel` });
    try {
      saveKey(provider, key.trim());
    } catch (e) {
      return setConnect({ provider, error: `${(e as Error).message} — nothing saved; esc to cancel` });
    }
    setConnect(null);
    notice(
      `Connected ${provider}: ${v.detail}. Saved privately (${tildify(credentialsPath())}). Pick a model with /model.`,
      'ok',
    );
  };
  const connectBox = connect ? (
    <Box
      backgroundColor={theme.panel}
      paddingX={1}
      paddingY={1}
      flexDirection="column"
      marginBottom={1}
      borderStyle="bold"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={theme.accent}
    >
      <Text bold color={theme.cream}>
        Connect {connect.provider}
      </Text>
      {KEY_PAGES[connect.provider] ? (
        <Text color={theme.faint}>Create a key at {KEY_PAGES[connect.provider]}, then paste it here.</Text>
      ) : null}
      {connect.error ? <Text color={theme.err}>{connect.error}</Text> : null}
      {connect.checking ? (
        <Text color={theme.muted}>Checking the key…</Text>
      ) : (
        <TextInput
          key={connect.error ?? 'first'}
          active
          mask
          prompt="key"
          placeholder="paste your API key (enter to check and save · esc to cancel)"
          onSubmit={(k) => void submitKey(connect.provider, k)}
        />
      )}
    </Box>
  ) : null;

  const bottom = (
    <>
      {connectBox}
      {approval ? (
        <Approval
          req={approval.req}
          autoAvailable={session.mode === 'code'}
          width={width}
          maxPreviewLines={Math.max(6, (rows || 24) - 16)}
          onAnswer={(a) => {
            approval.resolve(a);
            setApproval(null);
          }}
        />
      ) : null}

      {picker ? (
        <Select
          title={picker.title}
          items={picker.items}
          onCancel={() => setPicker(null)}
          onSelect={(v) => {
            setPicker(null);
            picker.onSelect(v);
          }}
        />
      ) : null}

      {review ? (
        <MemoryReview
          facts={review}
          onDone={async (keep) => {
            for (const f of keep) await saveMemory(session.config, f);
            if (keep.length) notice(`Remembered ${keep.length} thing${keep.length === 1 ? '' : 's'}`, 'ok');
            setReview(null);
            setTimeout(() => exit(), 50);
          }}
        />
      ) : null}

      {busy && !approval ? <BusyLine frame={frame} label={spinnerLabel} detail={busyDetail} /> : null}

      {session.plan.length && !session.planMode && session.plan.some((p) => p.status !== 'done') && busy ? (
        <PlanView steps={session.plan} />
      ) : null}

      {queued.map((q, i) => (
        <Box key={i}>
          <Text color={theme.faint}>{'⧗ queued: '}</Text>
          <Text color={theme.muted}>{truncateEnd(q, width - 24)}</Text>
          {i === queued.length - 1 ? <Text color={theme.faint}> · ↑ to edit</Text> : null}
        </Box>
      ))}

      {!oneShot && !review ? (
        <Box flexDirection="column">
          <TextInput
            active={!approval && !picker && !connect && phase !== 'remembering'}
            onSubmit={submit}
            onChange={setInputValue}
            history={history.current}
            complete={completer}
            onSuggesting={setSuggesting}
            escClears={!busy}
            recall={busy ? recallQueued : undefined}
            pasteImage={pasteClipboardImage}
            shellPrefix
            borderColor={busy ? pulse(frame) : undefined}
            placeholder={
              busy
                ? 'Type to queue a follow-up… (esc to interrupt)'
                : session.planMode
                  ? 'Describe the change — quail will investigate and propose a plan'
                  : session.mode === 'code'
                    ? 'Ask quail to build, fix or explain something (@ for files, ! for shell)'
                    : 'Message quail (@ to attach a file, ! for shell)'
            }
          />
          {suggesting ? null : (
            <StatusBar
              session={session}
              ctxPct={ctxPct}
              tps={lastStats?.tps}
              exitArmed={exitArmed}
              modelReady={modelReady}
              frame={frame}
              custom={statusText}
            />
          )}
        </Box>
      ) : null}
    </>
  );

  if (fullscreen) {
    // Only the transcript rows that can be visible: the view's height plus how far we are scrolled up (the live
    // part below them covers part of that, so this is never short). Walk back from the newest item.
    const sel = selectRows(viewItems(), viewNeed());
    const parts: ReactNode[] = sel.parts.map((p, i) =>
      p.kind === 'rows' ? <Text key={`rows-${i}`}>{p.text}</Text> : renderItem(p.item),
    );
    transcriptRows.current = sel.total;
    mountedRows.current = sel.mounted;
    return (
      <Box flexDirection="column" height={rows} width={columns}>
        <Box
          ref={viewportRef}
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          overflow="hidden"
          justifyContent="flex-end"
        >
          <Box ref={contentRef} flexDirection="column" flexShrink={0} marginBottom={-scroll}>
            {parts}
            {live}
          </Box>
        </Box>
        <Box flexDirection="column" flexShrink={0}>
          {scroll > 0 ? (
            <Box paddingX={2} justifyContent="center">
              <Text wrap="truncate-end">
                <Text color={theme.accent}>{'↓ '}</Text>
                <Text color={theme.muted}>
                  {scroll} more line{scroll === 1 ? '' : 's'} below
                </Text>
                <Text color={theme.faint}> · option/shift+↓ or PgDn to scroll · enter: bottom</Text>
              </Text>
            </Box>
          ) : null}
          {bottom}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Static key={transcriptKey(staticKey, items)} items={items}>
        {renderItem}
      </Static>
      {live}
      {connectBox}
      {approval ? (
        <Approval
          req={approval.req}
          autoAvailable={session.mode === 'code'}
          width={width}
          maxPreviewLines={Math.max(6, (rows || 24) - 16)}
          onAnswer={(a) => {
            approval.resolve(a);
            setApproval(null);
          }}
        />
      ) : null}

      {picker ? (
        <Select
          title={picker.title}
          items={picker.items}
          onCancel={() => setPicker(null)}
          onSelect={(v) => {
            setPicker(null);
            picker.onSelect(v);
          }}
        />
      ) : null}

      {review ? (
        <MemoryReview
          facts={review}
          onDone={async (keep) => {
            for (const f of keep) await saveMemory(session.config, f);
            if (keep.length) notice(`Remembered ${keep.length} thing${keep.length === 1 ? '' : 's'}`, 'ok');
            setReview(null);
            setTimeout(() => exit(), 50);
          }}
        />
      ) : null}

      {busy && !approval ? <BusyLine frame={frame} label={spinnerLabel} detail={busyDetail} /> : null}

      {session.plan.length && !session.planMode && session.plan.some((p) => p.status !== 'done') && busy ? (
        <PlanView steps={session.plan} />
      ) : null}

      {queued.map((q, i) => (
        <Box key={i}>
          <Text color={theme.faint}>{'⧗ queued: '}</Text>
          <Text color={theme.muted}>{truncateEnd(q, width - 24)}</Text>
          {i === queued.length - 1 ? <Text color={theme.faint}> · ↑ to edit</Text> : null}
        </Box>
      ))}

      {!oneShot && !review ? (
        <Box flexDirection="column">
          <TextInput
            active={!approval && !picker && !connect && phase !== 'remembering'}
            onSubmit={submit}
            onChange={setInputValue}
            history={history.current}
            complete={completer}
            onSuggesting={setSuggesting}
            escClears={!busy}
            recall={busy ? recallQueued : undefined}
            pasteImage={pasteClipboardImage}
            shellPrefix
            borderColor={busy ? pulse(frame) : undefined}
            placeholder={
              busy
                ? 'Type to queue a follow-up… (esc to interrupt)'
                : session.planMode
                  ? 'Describe the change — quail will investigate and propose a plan'
                  : session.mode === 'code'
                    ? 'Ask quail to build, fix or explain something (@ for files, ! for shell)'
                    : 'Message quail (@ to attach a file, ! for shell)'
            }
          />
          {suggesting ? null : (
            <StatusBar
              session={session}
              ctxPct={ctxPct}
              tps={lastStats?.tps}
              exitArmed={exitArmed}
              modelReady={modelReady}
              frame={frame}
              custom={statusText}
            />
          )}
        </Box>
      ) : null}
    </Box>
  );
}

function PlanView({ steps }: { steps: import('../tools/registry').PlanStep[] }) {
  return (
    <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
      {steps.map((st, i) => (
        <Text key={i} wrap="truncate-end">
          <Text color={st.status === 'done' ? theme.ok : st.status === 'in_progress' ? theme.accent : theme.faint}>
            {st.status === 'done' ? '✓' : st.status === 'in_progress' ? '▸' : '○'}{' '}
          </Text>
          <Text
            color={st.status === 'done' ? theme.faint : st.status === 'in_progress' ? theme.cream : theme.muted}
            strikethrough={st.status === 'done'}
          >
            {st.text}
          </Text>
        </Text>
      ))}
    </Box>
  );
}

const reuseColor = (r: number) => (r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err);

function StatusBar({
  session,
  ctxPct,
  tps,
  exitArmed,
  modelReady,
  frame,
  custom,
}: {
  session: Session;
  ctxPct: number;
  tps?: number;
  exitArmed: boolean;
  modelReady: boolean;
  frame: number;
  custom?: string;
}) {
  // A blank line between the input and the bar keeps the two filled backgrounds apart.
  if (exitArmed)
    return (
      <Box paddingX={2} marginTop={1}>
        <Text color={theme.warn}>Press ctrl+c again to quit</Text>
      </Box>
    );
  const ctxColor = ctxPct > 75 ? theme.err : ctxPct > 50 ? theme.warn : theme.faint;
  const sep = <Text color={theme.faint}> · </Text>;
  const jobs = runningJobs().length;
  const plan = session.plan.length ? planProgress(session.plan) : undefined;
  const modeLabel = session.planMode ? (
    <Text backgroundColor={theme.think} color={theme.onAccent} bold>
      {' ⏸ plan '}
    </Text>
  ) : session.auto ? (
    <Text backgroundColor={theme.accent2} color={theme.onAccent} bold>
      {' ⏵⏵ auto '}
    </Text>
  ) : session.mode === 'code' ? (
    <Text backgroundColor={theme.panel} color={theme.muted}>
      {' ⏸ ask first '}
    </Text>
  ) : null;
  return (
    <Box paddingX={2} justifyContent="space-between" gap={2} backgroundColor={theme.bar} marginTop={1}>
      <Box flexShrink={0}>
        <Text>
          {modeLabel}
          {modeLabel ? sep : null}
          {session.gitBranch || session.worktree ? (
            <>
              <Text color={session.worktree ? theme.accent : theme.peach}>
                ⎇ {session.worktree?.branch ?? session.gitBranch}
              </Text>
              {sep}
            </>
          ) : null}
          <Text color={theme.sky}>{session.model}</Text>
          {!modelReady ? (
            <Text color={theme.faint}> {flow(SPINNER[frame % SPINNER.length], frame)} loading</Text>
          ) : null}
          {sep}
          <Text color={session.think ? theme.think : theme.faint}>{session.think ? '✻ think' : 'no think'}</Text>
          {session.mode !== 'code' && session.grounding !== 'off' && searchProvider(session.config) ? (
            <>
              {sep}
              <Text color={theme.link}>⌕ web {session.grounding}</Text>
            </>
          ) : null}
          {plan && plan.done < plan.total ? (
            <Text color={theme.accent}>
              {' '}
              · ▤ {plan.done}/{plan.total}
            </Text>
          ) : null}
          {jobs ? (
            <Text color={riskColor.exec}>
              {' '}
              · ⚙ {jobs} job{jobs === 1 ? '' : 's'}
            </Text>
          ) : null}
          {session.settings.untrusted ? <Text color={theme.warn}> · ▲ /trust</Text> : null}
          {tps ? <Text color={theme.faint}> · {tps.toFixed(0)} tok/s</Text> : null}
          {session.perf.requests > 1 ? (
            <Text color={reuseColor(session.perf.reuse)}> · ⚡{Math.round(session.perf.reuse * 100)}%</Text>
          ) : null}
          {ctxPct > 0 ? (
            <>
              {sep}
              <Text color={theme.faint}>ctx </Text>
              <Text>{meter(ctxPct)}</Text>
              <Text color={ctxColor}> {ctxPct}%</Text>
            </>
          ) : null}
        </Text>
      </Box>
      <Box flexShrink={1}>
        <Text color={theme.faint} wrap="truncate-start">
          {custom || tildify(session.cwd)}
        </Text>
      </Box>
    </Box>
  );
}
