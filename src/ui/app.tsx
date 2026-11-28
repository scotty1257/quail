import { Box, Static, Text, useApp, useInput, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '../agent/session';
import { type CustomCommand, loadCommands } from '../commands';
import { credentialsPath, saveKey } from '../credentials';
import { modelCapabilities } from '../llm/client';
import { KEY_PAGES } from '../llm/providers';
import { mcpClients } from '../mcp';
import { saveMemory, suggestMemories } from '../memory';
import { autoModeWarning } from '../startup';
import { tildify } from '../util/format';
import { stopSpeaking } from '../voice';
import { Approval } from './approval';
import { useTerminalChrome } from './chrome';
import { pasteClipboardImage } from './clipboard';
import { complete } from './complete';
import {
  AssistantBlock,
  Banner,
  MemoryReview,
  Notice,
  Select,
  StatsLine,
  ThoughtLine,
  ToolLine,
  UserMessage,
  useTicker,
} from './components';
import { drainNext, type Followup, FollowupQueue } from './followups';
import { pulse } from './gradient';
import { truncateEnd } from './graphemes';
import { appendHistory, loadHistory } from './history';
import { TextInput } from './input';
import { exitSteps } from './lifecycle';
import { renderMarkdown } from './markdown';
import { createPathCache } from './mentionpaths';
import { mentionCandidates, prepareMessage } from './mentions';
import { ScrollHint, useViewport } from './scroll';
import { helpList, type Picker, runSlash, type SlashHost } from './slash';
import { StatusBar, useStatusLine } from './statusbar';
import { theme } from './theme';
import { type Item, lastToolOutput, useTranscript } from './transcript';
import { TurnStatus, TurnView, useTurn } from './turn';
import { scrollMove, transcriptKey } from './viewport';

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
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const width = Math.max(40, (columns || 80) - 4);
  const sessionRef = useRef(initialSession);
  const session = sessionRef.current;

  const { items, push, notice, md, replay, reset } = useTranscript(showBanner, width);
  const [picker, setPicker] = useState<Picker | null>(null);
  // /connect <provider>: asking for an API key.
  const [connect, setConnect] = useState<{ provider: string; checking?: boolean; error?: string } | null>(null);
  const [review, setReview] = useState<string[] | null>(null);
  const [, setInputValue] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  // @mention paths per folder, re-listed at most every few seconds so new files show up.
  const mentionPaths = useMemo(() => createPathCache(), []);
  const [exitArmed, setExitArmed] = useState(false);

  const {
    busy,
    setBusy,
    phase,
    setPhase,
    approval,
    setApproval,
    abortRef,
    turnStart,
    lastStats,
    runTurn,
    runBang,
    live,
    status,
  } = useTurn({
    sessionRef,
    oneShot,
    width,
    transcript: { push, notice },
    rerender: () => rerender(),
    finished: (wall, answer) => finished(wall, answer),
    refreshStatus: () => refreshStatus(),
    onIdle: () => drainQueue(),
    exit,
  });
  const { stdout, staticKey, reprint, redraw, finished, suspend } = useTerminalChrome({
    cwd: session.cwd,
    ui: session.config.ui,
    enabled: !oneShot,
    fullscreen,
    busy,
    approval: approval?.req,
    turnStart,
    onResize: () => setScroll(0),
  });

  // ctrl+o: show code blocks, thinking and tool output in full instead of folded.
  const [expanded, setExpanded] = useState(false);
  const [modelReady, setModelReady] = useState(!warm);
  const [, force] = useState(0);
  const rerender = () => force((x) => x + 1);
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
  const exiting = useRef(false);
  const custom = useMemo<CustomCommand[]>(() => loadCommands(session.cwd), [session.cwd]);
  const commands = useMemo(() => helpList(custom), [custom]);

  const frame = useTicker(120, busy || !modelReady); // each tick redraws the frame: ~8 fps is smooth enough

  // Refresh the status line now and then (background jobs finish on their own).
  useTicker(2000, !busy && !oneShot);

  useEffect(() => {
    warm?.then(() => setModelReady(true));
  }, [warm]);

  // Custom status line: a shell command from the config, given the session as JSON.
  const [statusText, refreshStatus] = useStatusLine(sessionRef);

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
  }, [runTurn, notice, session, refreshStatus, oneShot, replay, initialPrompt]);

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
  const slashHost = (): SlashHost => ({
    s: sessionRef.current,
    busy,
    commands,
    notice,
    md,
    push,
    reset,
    replay,
    setPicker,
    setConnect,
    requestExit,
    showLastOutput,
    toggleAuto,
    setPlanMode,
    rerender,
    setBusy,
    setPhase,
    drainQueue,
    enqueue,
    runTurn,
    submitMessage: (text) => submitMessage(text),
    stdout,
    switchSession: (next) => {
      sessionRef.current = next;
      onSession?.(next);
    },
  });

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

  async function submitMessage(v: string, typed?: string) {
    const s = sessionRef.current;
    const { text, display, images } = prepareMessage(v, typed, s.cwd, s.settings.rules);
    if (images) {
      const caps = await modelCapabilities(s.config.host, s.model);
      if (!caps.includes('vision')) {
        notice(`${s.model} can't see images — switch with /model to one marked “vision” (e.g. qwen3.5:4b)`, 'warn');
        return;
      }
    }
    if (busy) enqueue({ text, display, typed: typed ?? v, images });
    else void runTurn(text, { display, images });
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
      void runSlash(value.trimStart(), slashHost());
    else void submitMessage(v, typed?.trim());
  };

  function toggleExpanded() {
    setExpanded((x) => !x);
    setScroll(0);
    // Inline mode printed the transcript into scrollback: wipe the screen and reprint it folded / unfolded.
    if (!fullscreen) reprint(true);
  }

  /** /output: the last tool's whole output (the transcript shows only a summary). */
  function showLastOutput() {
    const out = lastToolOutput(items);
    if ('notice' in out) return notice(out.notice, 'info');
    push({ kind: 'md', first: true, rendered: out.rendered });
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
      if (key.ctrl && input === 'l') return redraw();
      if (fullscreen && !picker && !approval) {
        const m = scrollMove(key, page());
        if (m) return move(m);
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
  // The file list is cached per folder for a few seconds and `complete` memoises its ranking per query, so the
  // renders between keystrokes (and spinner ticks) don't rescan or re-rank.
  const completer = useCallback(
    (value: string, cursor: number) =>
      complete(value, cursor, commands, mentionCandidates(value, session.cwd, mentionPaths)),
    [commands, mentionPaths, session.cwd],
  );
  const ctxPct = Math.round(session.contextUsage * 100);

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
  const { scroll, setScroll, move, page, viewportRef, contentRef, transcript } = useViewport({
    enabled: fullscreen,
    items,
    rows,
    columns,
    keyOf: (it) => `${it.id}:${columns}:${expanded ? 1 : 0}:${it.kind === 'banner' ? session.model : ''}`,
    render: renderItem,
  });

  const turnView = (
    <TurnView
      {...live}
      phase={phase}
      frame={frame}
      width={width}
      expanded={expanded}
      first={!items.length || items[items.length - 1].kind !== 'md'}
    />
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

      <TurnStatus busy={busy} waiting={!!approval} frame={frame} status={status} session={session} />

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
            {transcript()}
            {turnView}
          </Box>
        </Box>
        <Box flexDirection="column" flexShrink={0}>
          <ScrollHint scroll={scroll} />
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
      {turnView}
      {bottom}
    </Box>
  );
}
