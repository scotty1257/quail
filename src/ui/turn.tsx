import { Box, type DOMElement, Text, useBoxMetrics, useStdout } from 'ink';
import type { Links } from 'marked';
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { lookBefore, printedTaint } from '../agent/egress';
import type { NoticeTone } from '../agent/events';
import type { ApprovalAnswer, ApprovalRequest, PromptHook, Session } from '../agent/session';
import { shellRunMessages } from '../attachments';
import { UNLABELLED } from '../autonomy/label';
import { type Source, sourcesForItems } from '../interaction/citations';
import { codeSpans } from '../interaction/codespans';
import type { FollowupSteering } from '../interaction/followups';
import { READING_LABEL, type Reading } from '../interaction/reading';
import { INTERRUPTED } from '../interaction/strip';
import { pinForTurn, turnOf } from '../interaction/turnpins';
import { addRequest, addSpending, EMPTY_TURN_STATS } from '../interaction/turnstats';
import type { Think } from '../llm/backend';
import { cancelCapture, captureNotice, liveSource, scheduleCapture } from '../memory/capture';
import { holdModel, restModel } from '../models/inuse';
import { runShell } from '../settings';
import { planWindow } from '../tools/plan';
import { builtinTool, type PlanStep, type Risk, traitsOf } from '../tools/registry';
import { countOf } from '../util/count';
import { displayText, lastLine, shownOutput } from '../util/text';
import { prepareSpeech, speak } from '../voice';
import { AssistantBlock, BusyLine, ThinkingLive, type Tone, ToolLine } from './components';
import { drawSoon, LIVE_DRAW_MS } from './drawsoon';
import { flowchartsReady, loadFlowchartsFor } from './flowchart';
import { truncateEnd } from './graphemes';
import { useKeyState } from './keyinput';
import { detab, LiveHighlight, renderMarkdown, splitStable } from './markdown';
import { readingLine } from './readingline';
import { screenReader, theme, VERBS, verbAt } from './theme';
import type { Transcript } from './transcript';
import { rowsNear } from './viewport';

/** What the running turn is doing, for the spinner's label. */
export type Phase =
  | 'waiting'
  | 'thinking'
  | 'streaming'
  | 'tool'
  | 'compacting'
  | 'rewinding'
  | 'drawing'
  | 'asking'
  | 'remembering';

/** The tool call in progress, shown as a live line with its latest output. */
export interface RunningTool {
  name: string;
  label: string;
  risk: Risk;
  since: number;
  detail?: string;
}

/** Per-turn overrides: what the transcript shows, pasted images, and a custom command's model or thinking. */
export interface TurnOptions {
  display?: string;
  /** What was in the input box, where it goes back when a stop kept it from being sent. */
  typed?: string;
  /** Picked from the list of actions (Followup.picked), so nothing goes back there. */
  picked?: boolean;
  images?: string[];
  model?: string;
  think?: Think;
  /** The UserPromptSubmit hooks already ran for this message (/retry and /edit ask before they cut): not again. */
  hooked?: PromptHook;
  /** The owner's own words in the message, and the paths in them that aren't theirs (StoredMessage). */
  ownWords?: string;
  unread?: string[];
  /** What those words name that did not go with the message, said under it. */
  notAttached?: string;
  /** What the owner typed for text they didn't write, or did not write all of (StoredMessage.typedLine). */
  typedLine?: string;
  /** What the saved conversation and its title show for a prompt of quail's own, sent again (StoredMessage.label). */
  label?: string;
  /** How many images of a retried or edited message are gone (StoredMessage). */
  imagesGone?: number;
  /** The turn before this one ended for this message (Steering). */
  steers?: boolean;
}

/** A pending approval: the request and the answer the agent loop is waiting on. */
export interface PendingApproval {
  req: ApprovalRequest;
  resolve: (a: ApprovalAnswer) => void;
}

/**
 * A tool's risk colour for a transcript line whose event carries no risk (a call stopped before its risk was known, a
 * check, web grounding). The session's tool, or else the built-in of that name (the web tools are network even where
 * the session lacks them). A tool whose risk depends on its arguments (a function) is shown as exec while it runs and
 * as safe once done, except a tool that runs commands, which stays exec.
 */
export function toolRisk(tools: Session['tools'], name: string, finished: boolean): Risk {
  const tool = tools.find((t) => t.name === name);
  if (typeof tool?.risk === 'string') return tool.risk as Risk;
  const builtin = builtinTool(name);
  if (!tool && typeof builtin?.risk === 'string' && builtin.risk === 'network') return 'network';
  return finished && !traitsOf(tool ?? builtin).runsCommand ? 'safe' : 'exec';
}

/**
 * The spinner's label: what the phase is, or the turn's verb while the server reads the prompt. `words` is how far a
 * drawing is.
 */
export function spinnerLabel(phase: Phase, verb: string, words?: string): string {
  if (phase === 'thinking') return 'Thinking';
  if (phase === 'tool') return 'Working';
  if (phase === 'streaming') return 'Writing';
  if (phase === 'compacting') return 'Summarizing earlier conversation';
  if (phase === 'rewinding') return 'Putting the files back';
  if (phase === 'drawing') return words ?? 'Drawing';
  if (phase === 'asking') return 'Reading what you want to hear of';
  if (phase === 'remembering') return 'Looking for things worth remembering';
  return verb;
}

/**
 * How the terminal draws an engine notice: as information when it only reports a step quail took on its own, else as
 * a warning, as every notice was drawn before notices had a tone.
 */
export const noticeTone = (ev: { tone?: NoticeTone }): Tone => ev.tone ?? 'warn';

/** Elapsed seconds as `42s` or `3m 05s`. */
export const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`);

/** Whether a key stops what is running: putting files back can't be left halfway. */
export const canStop = (phase: Phase): boolean => phase !== 'rewinding';

/** The key that stops what is running, when there is one. */
function stopKey(phase: Phase): string {
  if (phase === 'remembering') return 'ctrl+c to skip';
  return canStop(phase) ? 'esc to interrupt' : '';
}

/** The detail after the spinner: time so far, tokens produced, tools run, and how to stop. */
export function busyDetail(elapsed: number, out: { tokens: number; tools: number }, phase: Phase): string {
  return [
    clock(elapsed),
    out.tokens ? `↓ ${out.tokens >= 1000 ? `${(out.tokens / 1000).toFixed(1)}k` : out.tokens} tokens` : '',
    out.tools ? `${out.tools} tool${out.tools === 1 ? '' : 's'}` : '',
    stopKey(phase),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The last three lines of live thinking, each cut to the width, for the box under the spinner. */
export function thinkingTail(thinking: string, width: number): string {
  return thinking
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-3)
    .map((l) => truncateEnd(detab(l), width - 4))
    .join('\n');
}

/**
 * How many ms new text waits before the streaming reply is drawn again: about a frame of the 30 a second that Ink
 * writes, and longer for a long reply, which takes longer to read as Markdown (some 50 ms for 5,000 list items). Drawn
 * for every token, a reply that long left no time for the keys typed meanwhile.
 */
export const redrawPause = (chars: number): number => LIVE_DRAW_MS + chars / 2_000;

/**
 * A conversation turn and a `!cmd` run, with the live state the UI shows while they go: the streaming reply and
 * thinking, the running tool, the spinner's phase and counts, and the approval the agent is waiting on. Finished
 * pieces go into the transcript as they complete. `onStart` gets each turn's message as it was typed; `onIdle` runs when
 * quail is free again (to start a queued follow-up); `finished` rings the bell after a long turn.
 */
export function useTurn({
  sessionRef,
  oneShot,
  width,
  transcript,
  steering,
  redrawFrom,
  rerender,
  finished,
  refreshStatus,
  onStart,
  onIdle,
  exit,
}: {
  sessionRef: RefObject<Session>;
  oneShot?: boolean;
  width: number;
  transcript: Pick<Transcript, 'push' | 'notice'>;
  /** Sends a follow-up into the running turn, which then ends for it (FollowupQueue.steering). */
  steering: FollowupSteering;
  /** Draws the transcript again from a conversation that changed elsewhere. */
  redrawFrom: (s: Session) => Promise<void>;
  rerender: () => void;
  /** After the turn: how long quail worked, its answer, and why the message was not sent, if it was refused. */
  finished: (wallSeconds: number, answer: string, refused?: string) => void;
  refreshStatus: () => void;
  onStart: (typed: string, picked?: boolean) => void;
  onIdle: () => void;
  exit: () => void;
}) {
  const { push, notice } = transcript;
  // `isBusy` for what a key starts: two messages can arrive in one read, before the first one's turn is on screen.
  const [busy, isBusy, setBusy] = useKeyState(false);
  const [liveText, setLiveText] = useState('');
  // The links defined in the parts of the streaming answer that are printed already.
  const [liveLinks, setLiveLinks] = useState<Links | undefined>();
  // What the turn's answer cites: the latest search's sources so far (sourcesForItems' rule, a turn at a time).
  const [liveSources, setLiveSources] = useState<readonly Source[] | undefined>();
  const [liveThinking, setLiveThinking] = useState('');
  const [phase, setPhase] = useState<Phase>('waiting');
  const [runningTool, setRunningTool] = useState<RunningTool | null>(null);
  // Rough size of what the model has produced this turn (chars/4), and tools run: shown while busy.
  const [turnOut, setTurnOut] = useState({ tokens: 0, tools: 0 });
  // Tokens the server must read before it can answer (set when a request starts, cleared by the first output).
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const [lastStats, setLastStats] = useState<{ tps: number; wall?: number } | null>(null);
  const [verbSeed, setVerbSeed] = useState(0);
  const [verbNote, setVerbNote] = useState<string | undefined>(undefined);
  /** How far the model has read a long prompt, until it writes its first word. */
  const [reading, setReading] = useState<Reading | undefined>(undefined);
  const [turnStart, setTurnStart] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  /** When the work began that the next turn carries on, if the last one ended for its message. */
  const cutWorkBegan = useRef<number | undefined>(undefined);

  /** Quail starts or ends work, a turn or not (/compact): the clock and the counts beside it start from now. */
  function setWorking(on: boolean) {
    if (on) {
      setTurnStart(Date.now());
      setTurnOut({ tokens: 0, tools: 0 });
    }
    setBusy(on);
  }

  /** What a command that is working does (CommandHost.working), and how far it is. */
  function showPhase(next: Phase, words?: string) {
    setPhase(next);
    setVerbNote(words);
  }

  /** Before anything is added to the conversation: takes in and draws what another window added to it. */
  async function showNews(s: Session) {
    const news = s.catchUp();
    if (!news) return;
    await redrawFrom(s);
    notice(news, 'info');
  }

  // ── one conversation turn ─────────────────────────────────────────────────
  async function runTurn(text: string, opts: TurnOptions = {}) {
    const s = sessionRef.current;
    cancelCapture(s.id);
    onStart(opts.typed ?? opts.display ?? text, opts.picked);
    const ac = new AbortController();
    abortRef.current = ac;
    setWorking(true);
    await showNews(s);
    if (!oneShot) push({ kind: 'user', text: opts.display ?? text });
    if (opts.notAttached) notice(opts.notAttached, 'warn');
    setPhase('waiting');
    setVerbSeed(Math.floor(Math.random() * VERBS.length));
    setVerbNote(undefined);
    const turnStarted = Date.now();
    let outChars = 0;

    // Per-command overrides (custom commands can pin a model or thinking).
    if (opts.model) await s.learnWhereModelsRun(ac.signal);
    const { unpin, kept } = pinForTurn(s, opts, turnOf(opts.steers));
    if (kept && !ac.signal.aborted) notice(kept, 'warn');

    let text$ = '';
    let links: Links | undefined;
    let spoken = ''; // this turn's last answer, for /say
    let spokenSources: readonly Source[] | undefined; // what that answer cites
    // Load the voice while the model thinks, so reading the answer doesn't wait for it (once per session).
    if (s.config.voice.speak) prepareSpeech(s.config.voice);
    let thinking$ = '';
    let thinkStart = 0;
    let thoughtCommitted = false;
    let firstBlock = true;
    // A tool row was pushed since the last answer text: code mode's compact rows have no blank line to part them from it.
    let afterTool = false;
    let sources: readonly Source[] | undefined;
    let tps = 0;
    let turnStats = EMPTY_TURN_STATS;
    let model = s.model;
    /** The heavy model this turn was handed to, for as long as it has it. */
    let calledIn: string | undefined;
    /** The turn ended for a message that carries its work on: nothing is finished yet, to say aloud or ring for. */
    let cutShort = false;
    const workBegan = (opts.steers && cutWorkBegan.current) || turnStarted;
    /** Until the model is asked, the last notice: why it never was, when the message was refused. */
    let refused: string | undefined;
    let isAsked = false;

    const commitThought = () => {
      if (thinking$ && !thoughtCommitted) {
        thoughtCommitted = true;
        push({ kind: 'thought', seconds: (Date.now() - thinkStart) / 1000, text: thinking$ });
        setLiveThinking('');
      }
    };
    // Only a completed line can end a paragraph, so an answer in one long line isn't searched again on every drawing.
    let lineEnded = false;
    const commitText = (all: boolean) => {
      // The rest is not trimmed: what is left of an answer can start with the indent that makes it code.
      const [stable, rest, defined] = all ? [text$, '', links] : splitStable(text$, links);
      const rendered = stable ? renderMarkdown(stable, width, { collapse: true, sources, links }) : '';
      if (rendered) {
        push({
          kind: 'md',
          rendered,
          first: firstBlock,
          ...(afterTool ? { afterTool: true as const } : {}),
          source: stable,
          width,
          ...(sources ? { sources } : {}),
          links,
        });
        firstBlock = false;
        afterTool = false;
      }
      text$ = rest;
      links = all ? undefined : defined;
      lineEnded = false;
      setLiveText(text$);
      setLiveLinks(links);
    };
    const live = drawSoon(
      () => {
        if (lineEnded && flowchartsReady(text$)) commitText(false);
        else setLiveText(text$);
        setLiveThinking(thoughtCommitted ? '' : thinking$);
        const tokens = Math.round(outChars / 4);
        setTurnOut((o) => (o.tokens === tokens ? o : { ...o, tokens }));
      },
      () => redrawPause(text$.length),
    );
    /**
     * Close off what was streamed: the next text or thinking starts a block of its own. A chart in it waits for Mermaid
     * (a moment, once), since what is committed is printed for good.
     */
    const endBlock = async () => {
      await loadFlowchartsFor([text$]);
      commitThought();
      commitText(true);
      live.now();
      thinking$ = '';
      thoughtCommitted = false;
      firstBlock = true;
    };

    try {
      for await (const ev of s.run(text, {
        signal: ac.signal,
        images: opts.images,
        approve: (req) => new Promise((resolve) => setApproval({ req, resolve })),
        interactive: true,
        atThisMac: true,
        ...(opts.hooked ? { hooked: opts.hooked } : {}),
        ownWords: opts.ownWords,
        unread: opts.unread,
        typedLine: opts.typedLine,
        ...(opts.label ? { label: opts.label } : {}),
        imagesGone: opts.imagesGone,
        steers: opts.steers,
        steering: { waits: steering.waits, take: () => (cutShort = steering.take(s.pins)) },
      })) {
        setReading(ev.type === 'reading' ? ev : undefined);
        switch (ev.type) {
          case 'request':
            isAsked = true;
            setPhase('waiting');
            break;
          case 'thinking':
            if (!thinking$) thinkStart = Date.now();
            thinking$ += ev.text;
            outChars += ev.text.length;
            setPhase('thinking');
            live.soon();
            break;
          case 'text':
            commitThought();
            text$ += ev.text;
            lineEnded ||= ev.text.includes('\n');
            outChars += ev.text.length;
            setPhase('streaming');
            live.soon();
            break;
          case 'assistant':
            if (ev.message.content.trim()) {
              spoken = ev.message.content;
              spokenSources = sources;
            }
            await endBlock();
            turnStats = addRequest(turnStats, ev.stats);
            tps = ev.stats.tokensPerSec;
            model = s.model;
            setLastStats((p) => ({ ...p, tps }));
            setPhase('waiting');
            break;
          case 'spent':
            turnStats = addSpending(turnStats, ev);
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
            const risk = ev.risk ?? toolRisk(s.tools, ev.name, false);
            setRunningTool({ name: ev.name, label: ev.label, risk, since: Date.now() });
            setPhase('tool');
            break;
          }
          case 'tool_end': {
            setRunningTool(null);
            setTurnOut((o) => ({ ...o, tools: o.tools + 1 }));
            setPhase('waiting');
            if (ev.result.hidden) break;
            const risk = ev.risk ?? toolRisk(s.tools, ev.name, true);
            const item = { kind: 'tool', name: ev.name, label: ev.label, risk, result: ev.result, ms: ev.ms } as const;
            push(item);
            afterTool = true;
            // A later search's sources replace an earlier one's: the answer after it cites what it read last.
            const found = sourcesForItems([item], 0);
            if (found) setLiveSources((sources = found));
            break;
          }
          case 'escalated':
            notice(
              `The small model ${ev.reason} — handing this turn to ${ev.to}. Loading it can take a moment.`,
              'warn',
            );
            calledIn = ev.to;
            setVerbNote('Calling in the big bird');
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
            refused = ev.text;
            if (calledIn && s.model !== calledIn) {
              // The heavy model couldn't answer and gave the turn back: this notice says so.
              calledIn = undefined;
              setVerbNote(undefined);
            }
            // The step is redone, and the retry starts its own block.
            if (ev.discard) await endBlock();
            // A chip is news quail handled on its own: its short label is enough here.
            notice(ev.chip ?? ev.text, noticeTone(ev));
            break;
        }
      }
      if (!cutShort && s.config.voice.speak && spoken) speak(spoken, s.config.voice, { sources: spokenSources });
      const wall = (Date.now() - turnStarted) / 1000;
      setLastStats((p) => ({ tps: p?.tps ?? 0, wall }));
      if (turnStats.requests.some((r) => r.decodeTokens > 0))
        push({ kind: 'stats', model, stats: turnStats, wallMs: wall * 1000 });
      if (!cutShort) finished((Date.now() - workBegan) / 1000, spoken, isAsked ? undefined : refused);
    } catch (e) {
      await loadFlowchartsFor([text$]);
      commitThought();
      if (text$.trim()) commitText(true);
      const err = e as Error;
      if (err.name === 'AbortError' || ac.signal.aborted) notice(INTERRUPTED, 'warn');
      else notice(err.message, 'error');
    } finally {
      unpin();
      cutWorkBegan.current = cutShort ? workBegan : undefined;
      live.stop();
      setLiveText('');
      setLiveLinks(undefined);
      setLiveThinking('');
      setLiveSources(undefined);
      setRunningTool(null);
      setReading(undefined);
      setApproval(null);
      setBusy(false);
      abortRef.current = null;
      refreshStatus();
      if (oneShot) setTimeout(() => exit(), 0);
      else {
        // Facts about the owner are saved a little after the turn, unless another turn starts first (memory.capture).
        scheduleCapture(s.config, liveSource(s), (saved) => notice(captureNotice(saved), 'ok'));
        onIdle();
      }
    }
  }

  /** `!cmd`: run it here, show it, and add the output to the conversation. */
  async function runBang(cmd: string) {
    const s = sessionRef.current;
    if (!cmd) return;
    setWorking(true);
    await showNews(s);
    push({ kind: 'user', text: `! ${cmd}` });
    setPhase('tool');
    const started = Date.now();
    setRunningTool({ name: 'run_command', label: cmd, risk: 'exec', since: started });
    const ac = new AbortController();
    abortRef.current = ac;
    let tail = '';
    let shown = 0;
    const onOutput = (chunk: string) => {
      tail = (tail + chunk).slice(-2000);
      if (Date.now() - shown < 200) return;
      const line = lastLine(tail);
      if (!line) return;
      shown = Date.now();
      setRunningTool((t) => (t ? { ...t, detail: truncateEnd(line, 200) } : t));
    };
    holdModel(s, s.model); // the owner is here, and a message about the output comes next
    try {
      const before = s.egress.secret ? undefined : await lookBefore('run_command', { command: cmd }, { cwd: s.cwd });
      if (ac.signal.aborted) return notice('Nothing was run: you stopped the command before it started.');
      const r = await runShell(cmd, { cwd: s.cwd, timeoutSec: 300, signal: ac.signal, onOutput });
      const out = shownOutput(`${r.stdout}${r.stderr ? (r.stdout ? '\n' : '') + r.stderr : ''}`);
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
          summary: `${r.timedOut ? 'timed out' : `exit ${r.code}`} · ${countOf(lines, 'line')} · added to context`,
          display: out ? out.split('\n').slice(-12).join('\n') : undefined,
        },
      });
      const judged = before && s.egress.noteLater(printedTaint('run_command', out, s.cwd, undefined, before));
      s.labels.note(UNLABELLED); // a command prints anything
      s.conversation.apply({ kind: 'append', messages: shellRunMessages(cmd, out, r.code) });
      // Saved before the output is judged, which can take half a second: quail may be closed meanwhile.
      s.save();
      if (judged) {
        await judged;
        s.save();
      }
      const unsaved = s.saveNotice();
      if (unsaved) notice(unsaved, 'warn');
    } finally {
      restModel(s);
      setRunningTool(null);
      setBusy(false);
      abortRef.current = null;
      onIdle();
    }
  }

  return {
    busy,
    isBusy,
    setBusy: setWorking,
    phase,
    setPhase: showPhase,
    approval,
    setApproval,
    abortRef,
    turnStart,
    lastStats,
    runTurn,
    runBang,
    live: { liveText, liveLinks, liveThinking, runningTool, liveSources },
    status: { phase, verbSeed, verbNote, reading, turnStart, turnOut },
  };
}

/**
 * The live end of the transcript while a turn runs: the last lines of thinking, the last rows of the reply as it
 * streams (Markdown rendered again for each drawing, with code already highlighted kept), and the tool that is running.
 */
export function TurnView({
  liveText,
  liveLinks,
  liveThinking,
  runningTool,
  liveSources,
  phase,
  frame,
  width,
  expanded,
  first,
  view,
}: {
  liveText: string;
  /** Links defined in a part of the reply that is printed already (see splitStable). */
  liveLinks?: Links;
  liveThinking: string;
  runningTool: RunningTool | null;
  /** The sources the streaming reply's citations link to. */
  liveSources?: readonly Source[];
  phase: Phase;
  frame: number;
  width: number;
  expanded: boolean;
  /** The reply starts a new answer block (the transcript doesn't end with one). */
  first: boolean;
  /** The window's height, and how many rows the view is scrolled up. */
  view: { rows: number; scroll: number };
}) {
  const tail = useMemo(() => thinkingTail(liveThinking, width), [liveThinking, width]);
  // The live reply re-renders on every chunk; this keeps the code already highlighted so only new lines are.
  const liveHighlight = useRef(new LiveHighlight());
  const rendered = useMemo(
    () =>
      liveText
        ? renderMarkdown(liveText, width, {
            collapse: !expanded,
            tail: true,
            live: liveHighlight.current,
            sources: liveSources,
            links: liveLinks,
          })
        : '',
    [liveText, liveLinks, width, expanded, liveSources],
  );
  const rows = useMemo(() => rendered.split('\n'), [rendered]);
  const { from, to } = rowsNear(rows.length, view);
  return (
    <>
      {liveThinking && phase === 'thinking' ? <ThinkingLive frame={frame} tail={tail} /> : null}
      {rendered ? (
        <>
          <Box height={from} />
          <AssistantBlock rendered={rows.slice(from, to).join('\n')} first={first && from === 0} />
          <Box height={rows.length - to} />
        </>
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
}

/** The rows of the spinner line, a prompt box with one line in it and the status bar, with the blank ones between. */
const PLAIN_ROWS = 9;

/**
 * What inline mode redraws, under the transcript it has printed: the live end of the turn, over the open box, the
 * spinner, the prompt box and the status bar (`children`). A terminal can't redraw a row that has scrolled off its
 * top, so a frame taller than the window left a copy of those rows in the scrollback every time it changed. Here the
 * live end gives way: it shows the last rows there is room for, and the answer is printed in full when it is finished.
 * The row left free is the one the cursor is on: Ink ends a frame with a line break.
 *
 * Nothing else is cut. An approval whose answers were left out would still take Enter for its Yes, so a box or a
 * message taller than the window makes the frame taller too: its end is on the screen and its start in the scrollback.
 * Only in a window too short for even the spinner, the prompt box and the status bar do those lose their last rows,
 * since the spinner would leave a copy of them many times a second.
 */
export function InlineFrame({
  rows,
  live,
  boxOpen,
  children,
}: {
  rows: number;
  live: ReactNode;
  /** Whether an approval, a list or another box is open among the children. */
  boxOpen: boolean;
  children: ReactNode;
}) {
  const frame = useRef<DOMElement>(null!);
  const below = useRef<DOMElement>(null!);
  const { height } = useBoxMetrics(below);
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const least = !boxOpen && height <= PLAIN_ROWS ? 1 : height;
  // When the window changes, Ink draws the frame once more before quail hears of the new size. Still as tall as the
  // old window, that frame left a copy of its first rows in the scrollback, so its height is set before Ink's turn.
  useEffect(() => {
    const resized = () => frame.current?.yogaNode?.setMaxHeight(Math.max(least, stdout.rows - 1));
    stdout.prependListener('resize', resized);
    return () => {
      stdout.off('resize', resized);
    };
  }, [stdout, least]);
  return (
    <Box ref={frame} flexDirection="column" maxHeight={Math.max(least, rows - 1)}>
      <Box flexDirection="column" flexShrink={1} overflow="hidden" justifyContent="flex-end">
        <Box flexDirection="column" flexShrink={0}>
          {live}
        </Box>
      </Box>
      <Box ref={below} flexDirection="column" flexShrink={0}>
        {children}
      </Box>
    </Box>
  );
}

/** The turn's state as the spinner line shows it. */
export interface TurnStatusState {
  phase: Phase;
  /** Where the turn's bird words start along VERBS: picked at random when the turn starts (see verbAt). */
  verbSeed: number;
  /**
   * Fixed words that stand in for the bird words for the rest of the turn (the big model being called in), or how far a
   * drawing is.
   */
  verbNote?: string;
  /** How far the model has read a long prompt: the line says that in place of the bird word. */
  reading?: Reading;
  turnStart: number;
  turnOut: { tokens: number; tools: number };
}

/** The plan's steps to show while quail works on it: none once all are done, or while a new plan is being made. */
export function openPlan(session: Session, busy: boolean): PlanStep[] {
  return busy && !session.planMode && session.plan.some((p) => p.status !== 'done') ? session.plan : [];
}

/** The spinner line while quail works (hidden while it waits for an approval), and the plan while one is open. */
export function TurnStatus({
  busy,
  waiting,
  plan,
  planRows,
  frame,
  width,
  status,
}: {
  busy: boolean;
  waiting: boolean;
  plan: PlanStep[];
  /** How many of its steps show: none leaves the plan out (see abovePrompt). */
  planRows: number;
  frame: number;
  /** The columns the line has. */
  width: number;
  status: TurnStatusState;
}) {
  const elapsed = busy ? Math.floor((Date.now() - status.turnStart) / 1000) : 0;
  const detail = busyDetail(elapsed, status.turnOut, status.phase);
  const key = stopKey(status.phase);
  const progress =
    status.reading &&
    readingLine(status.reading, { full: detail, timed: `${clock(elapsed)} · ${key}`, key }, width, screenReader());
  const verb = status.verbNote ?? verbAt(status.verbSeed, Date.now() - status.turnStart);
  return (
    <>
      {busy && !waiting ? (
        <BusyLine
          frame={frame}
          label={progress ? READING_LABEL : spinnerLabel(status.phase, verb, status.verbNote)}
          detail={progress?.detail ?? detail}
          progress={progress}
        />
      ) : null}

      {planRows ? <PlanView plan={plan} rows={planRows} /> : null}
    </>
  );
}

/**
 * The plan's steps with a tick, an arrow on the one in progress, and a circle for the rest. When only some fit, they
 * are the ones around the current step, under a line that says which of how many it is.
 */
function PlanView({ plan, rows }: { plan: PlanStep[]; rows: number }) {
  const { at, steps } = planWindow(plan, rows);
  return (
    <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
      {steps.length < plan.length ? <Text color={theme.faint}>{`step ${at} of ${plan.length}`}</Text> : null}
      {steps.map((st, i) => (
        <Text key={i} wrap="truncate-end">
          <Text color={st.status === 'done' ? theme.ok : st.status === 'in_progress' ? theme.accent : theme.faint}>
            {st.status === 'done' ? '✓' : st.status === 'in_progress' ? '▸' : '○'}{' '}
          </Text>
          <Text
            color={st.status === 'done' ? theme.faint : st.status === 'in_progress' ? theme.cream : theme.muted}
            strikethrough={st.status === 'done'}
          >
            {codeSpans(displayText(st.text)).map((s, k) => (
              <Text key={k} color={s.code && st.status !== 'done' ? theme.code : undefined}>
                {s.text}
              </Text>
            ))}
          </Text>
        </Text>
      ))}
    </Box>
  );
}
