import { Box, Static, Text, useApp, useInput, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from 'ollama';
import type { ApprovalAnswer, ApprovalRequest, Session } from '../agent/session';
import { CONFIG_PATH, ensureConfigFile, PERSONA_PATH } from '../config';
import { listModels, modelCapabilities } from '../llm/client';
import { createSession } from '../modes';
import * as store from '../store/db';
import { undoLast } from '../tools/edit';
import { searchProvider } from '../tools/web';
import type { Risk, ToolResult } from '../tools/registry';
import { Approval } from './approval';
import { AssistantBlock, Banner, Notice, Select, StatsLine, ThoughtLine, tildify, ToolLine, UserMessage, useTicker, type SelectItem, type Tone } from './components';
import { TextInput } from './input';
import { renderMarkdown, splitStable } from './markdown';
import { SPINNER, theme, VERBS } from './theme';

type Item =
  | { id: number; kind: 'banner' }
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'md'; rendered: string; first: boolean }
  | { id: number; kind: 'thought'; seconds: number }
  | { id: number; kind: 'tool'; name: string; label: string; risk: Risk; result: ToolResult; ms: number }
  | { id: number; kind: 'notice'; text: string; tone: Tone }
  | { id: number; kind: 'stats'; model: string; tokens: number; tps: number; seconds: number };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type NewItem = DistributiveOmit<Item, 'id'>;

type Picker = { title: string; items: SelectItem<string>[]; onSelect: (v: string) => void };

const COMMANDS: [string, string][] = [
  ['/help', 'show commands and shortcuts'],
  ['/model', 'switch model (no argument: pick from a list)'],
  ['/heavy', 'toggle the heavy model for hard problems'],
  ['/think', 'toggle thinking'],
  ['/auto', 'toggle auto mode (approve edits & commands)'],
  ['/clear', 'start a fresh conversation'],
  ['/compact', 'summarize the conversation to free context'],
  ['/resume', 'resume an earlier session'],
  ['/undo', 'revert the last file change'],
  ['/memory', 'list what quail remembers (/memory forget <id>)'],
  ['/todos', 'show open todos'],
  ['/config', 'show config file locations'],
  ['/exit', 'quit'],
];

export interface AppProps {
  session: Session;
  version: string;
  initialPrompt?: string;
  /** Ask mode: answer once, then exit. */
  oneShot?: boolean;
  showBanner?: boolean;
}

let nextId = 1;

export function App({ session: initialSession, version, initialPrompt, oneShot, showBanner = true }: AppProps) {
  const { exit } = useApp();
  const { columns } = useWindowSize();
  const width = Math.max(40, (columns || 80) - 4);
  const sessionRef = useRef(initialSession);
  const session = sessionRef.current;

  const [items, setItems] = useState<Item[]>(() => (showBanner ? [{ id: nextId++, kind: 'banner' }] : []));
  const [busy, setBusy] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [liveThinking, setLiveThinking] = useState('');
  const [phase, setPhase] = useState<'waiting' | 'thinking' | 'streaming' | 'tool' | 'compacting'>('waiting');
  const [runningTool, setRunningTool] = useState<{ name: string; label: string; risk: Risk } | null>(null);
  const [approval, setApproval] = useState<{ req: ApprovalRequest; resolve: (a: ApprovalAnswer) => void } | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [exitArmed, setExitArmed] = useState(false);
  const [, force] = useState(0);
  const rerender = () => force((x) => x + 1);
  const [lastStats, setLastStats] = useState<{ tps: number } | null>(null);
  const [verb, setVerb] = useState(VERBS[0]);
  const [turnStart, setTurnStart] = useState(0);
  const history = useRef<string[]>([]);
  const queue = useRef<string[]>([]);
  const [queued, setQueued] = useState<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const frame = useTicker(80, busy);

  const push = useCallback((...xs: NewItem[]) => {
    setItems((prev) => [...prev, ...xs.map((x) => ({ ...x, id: nextId++ }) as Item)]);
  }, []);
  const notice = useCallback((text: string, tone: Tone = 'info') => push({ kind: 'notice', text, tone }), [push]);

  // Replay a resumed conversation into the transcript.
  const replay = useCallback(
    (messages: Message[]) => {
      const out: NewItem[] = [];
      for (const m of messages) {
        if (m.role === 'user') out.push({ kind: 'user', text: m.content });
        else if (m.role === 'assistant') {
          if (m.content.trim()) out.push({ kind: 'md', rendered: renderMarkdown(m.content, width), first: true });
          for (const call of m.tool_calls ?? [])
            out.push({ kind: 'tool', name: call.function.name, label: JSON.stringify(call.function.arguments).slice(0, 80), risk: 'safe', result: { output: '', summary: 'earlier' }, ms: 0 });
        }
      }
      push(...out);
    },
    [push, width],
  );

  useEffect(() => {
    if (session.messages.length) {
      replay(session.messages);
      notice(`Resumed “${session.title ?? 'session'}”`, 'ok');
    }
    if (initialPrompt) void runTurn(initialPrompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── one conversation turn ─────────────────────────────────────────────────
  async function runTurn(text: string) {
    const s = sessionRef.current;
    if (!oneShot) push({ kind: 'user', text });
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setPhase('waiting');
    setVerb(VERBS[Math.floor(Math.random() * VERBS.length)]);
    setTurnStart(Date.now());

    let text$ = '';
    let thinking$ = '';
    let thinkStart = 0;
    let thoughtCommitted = false;
    let firstBlock = true;
    let tokens = 0;
    let tps = 0;
    let modelSeconds = 0;

    const commitThought = () => {
      if (thinking$ && !thoughtCommitted) {
        thoughtCommitted = true;
        push({ kind: 'thought', seconds: (Date.now() - thinkStart) / 1000 });
        setLiveThinking('');
      }
    };
    const commitText = (all: boolean) => {
      const [stable, rest] = all ? [text$.trim(), ''] : splitStable(text$);
      if (stable) {
        push({ kind: 'md', rendered: renderMarkdown(stable, width), first: firstBlock });
        firstBlock = false;
        text$ = rest;
      } else if (all) text$ = '';
      setLiveText(text$);
    };

    try {
      for await (const ev of s.run(text, {
        signal: ac.signal,
        approve: (req) => new Promise((resolve) => setApproval({ req, resolve })),
      })) {
        switch (ev.type) {
          case 'thinking':
            if (!thinking$) thinkStart = Date.now();
            thinking$ += ev.text;
            setPhase('thinking');
            setLiveThinking(thinking$);
            break;
          case 'text':
            commitThought();
            text$ += ev.text;
            setPhase('streaming');
            commitText(false);
            break;
          case 'assistant':
            commitThought();
            commitText(true);
            tokens += ev.stats.evalTokens;
            modelSeconds += ev.stats.seconds;
            tps = ev.stats.tokensPerSec;
            setLastStats({ tps });
            // Reset per-message state for the next model call in this turn.
            thinking$ = '';
            thoughtCommitted = false;
            firstBlock = true;
            setPhase('waiting');
            break;
          case 'tool_start': {
            const tool = s.tools.find((t) => t.name === ev.name);
            const risk = (typeof tool?.risk === 'string' ? tool.risk : 'exec') as Risk;
            setRunningTool({ name: ev.name, label: ev.label, risk });
            setPhase('tool');
            break;
          }
          case 'tool_end': {
            const tool = s.tools.find((t) => t.name === ev.name);
            const risk = (typeof tool?.risk === 'string' ? tool.risk : ev.name === 'run_command' ? 'exec' : 'safe') as Risk;
            push({ kind: 'tool', name: ev.name, label: ev.label, risk, result: ev.result, ms: ev.ms });
            setRunningTool(null);
            setPhase('waiting');
            break;
          }
          case 'compacting':
            setPhase('compacting');
            break;
          case 'compacted':
            notice(`Context was ${Math.round((ev.before / s.numCtx) * 100)}% full — summarized earlier conversation`, 'info');
            break;
          case 'notice':
            notice(ev.text, 'warn');
            break;
        }
      }
      if (tokens) push({ kind: 'stats', model: s.model, tokens, tps, seconds: modelSeconds });
    } catch (e) {
      commitThought();
      if (text$.trim()) commitText(true);
      const err = e as Error;
      if (err.name === 'AbortError' || ac.signal.aborted) notice('Interrupted', 'warn');
      else notice(err.message, 'error');
    } finally {
      setLiveText('');
      setLiveThinking('');
      setRunningTool(null);
      setApproval(null);
      setBusy(false);
      abortRef.current = null;
      if (oneShot) setTimeout(() => exit(), 0);
      else if (queue.current.length) {
        const next = queue.current.shift()!;
        setQueued([...queue.current]);
        setTimeout(() => void runTurn(next), 0);
      }
    }
  }

  // ── slash commands ────────────────────────────────────────────────────────
  async function command(line: string) {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const arg = rest.join(' ');
    const s = sessionRef.current;
    switch (cmd) {
      case '/help':
      case '/?':
        push({
          kind: 'md',
          first: true,
          rendered: renderMarkdown(
            [
              '**Commands**',
              ...COMMANDS.map(([c, d]) => `- \`${c}\` — ${d}`),
              '',
              '**Shortcuts**',
              '- `enter` send · `shift+enter`, `alt+enter`, `ctrl+j` or `\\` + `enter` newline',
              '- `esc` interrupt · `ctrl+c` twice to quit · `shift+tab` toggle auto mode',
              '- `↑`/`↓` history · `tab` complete a command',
            ].join('\n'),
            width,
          ),
        });
        break;
      case '/exit':
      case '/quit':
        exit();
        break;
      case '/clear':
        s.clear();
        console.clear();
        setItems([{ id: nextId++, kind: 'banner' }]);
        break;
      case '/think':
        s.think = !s.think;
        notice(`Thinking ${s.think ? 'on' : 'off'}`, 'ok');
        break;
      case '/auto':
        toggleAuto();
        break;
      case '/heavy': {
        const heavy = s.config.models.heavy;
        const target = s.model === heavy ? s.config.models[s.mode] : heavy;
        s.model = target;
        notice(`Model → ${target}${target === heavy ? ' (heavy — first reply loads it, may take a moment)' : ''}`, 'ok');
        break;
      }
      case '/model':
        if (arg) {
          s.model = arg;
          notice(`Model → ${arg}`, 'ok');
        } else {
          try {
            const all = await listModels(s.config.host);
            const caps = await Promise.all(all.map((m) => modelCapabilities(s.config.host, m.name)));
            const models = all.filter((_, i) => !caps[i].length || caps[i].includes('completion'));
            setPicker({
              title: 'Choose a model',
              items: models.map((m) => ({
                label: m.name,
                value: m.name,
                hint: [m.params, m.quant, `${(m.size / 1e9).toFixed(1)} GB`, m.name === s.model ? '(current)' : ''].filter(Boolean).join(' · '),
              })),
              onSelect: (v) => {
                s.model = v;
                notice(`Model → ${v}`, 'ok');
              },
            });
          } catch (e) {
            notice((e as Error).message, 'error');
          }
        }
        break;
      case '/compact':
        setBusy(true);
        setPhase('compacting');
        try {
          notice((await s.compact()) ? 'Conversation summarized' : 'Nothing to compact yet', 'ok');
        } catch (e) {
          notice((e as Error).message, 'error');
        } finally {
          setBusy(false);
        }
        break;
      case '/undo': {
        const p = await undoLast();
        notice(p ? `Reverted last change to ${tildify(p)}` : 'Nothing to undo', p ? 'ok' : 'info');
        break;
      }
      case '/resume': {
        const sessions = store.listSessions(s.mode, 20).filter((x) => x.id !== s.id);
        if (!sessions.length) return notice('No earlier sessions', 'info');
        const load = (id: string) => {
          const row = store.loadSession(id);
          if (!row) return notice('Session not found', 'error');
          const next = createSession({ config: s.config, mode: s.mode, cwd: s.cwd, model: row.model, id: row.id, messages: row.messages, title: row.title });
          next.auto = s.auto;
          sessionRef.current = next;
          console.clear();
          setItems([{ id: nextId++, kind: 'banner' }]);
          setTimeout(() => {
            replay(next.messages);
            notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
          }, 0);
        };
        if (arg) load(arg);
        else
          setPicker({
            title: 'Resume a session',
            items: sessions.map((x) => ({ label: x.title ?? '(untitled)', value: x.id, hint: `${ago(x.updated)} · ${tildify(x.cwd)}` })),
            onSelect: load,
          });
        break;
      }
      case '/memory':
      case '/memories': {
        if (rest[0] === 'forget' && rest[1]) {
          const ok = store.deleteMemory(Number(rest[1].replace('#', '')));
          return notice(ok ? `Forgot #${rest[1]}` : `No memory ${rest[1]}`, ok ? 'ok' : 'error');
        }
        const mems = store.allMemories(50);
        push({
          kind: 'md',
          first: true,
          rendered: renderMarkdown(
            mems.length ? `**What I remember** _(\`/memory forget <id>\` to remove)_\n\n${mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n')}` : '_No memories yet. Tell me about yourself and I\'ll remember what matters._',
            width,
          ),
        });
        break;
      }
      case '/todos': {
        const todos = store.listTodos();
        push({
          kind: 'md',
          first: true,
          rendered: renderMarkdown(todos.length ? `**Todos**\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` _(due ${t.due})_` : ''} \`#${t.id}\``).join('\n')}` : '_No open todos._', width),
        });
        break;
      }
      case '/config':
        ensureConfigFile();
        push({
          kind: 'md',
          first: true,
          rendered: renderMarkdown(
            [
              `- Config: \`${tildify(CONFIG_PATH)}\``,
              `- Persona: \`${tildify(PERSONA_PATH)}\` _(free-form notes on how quail should talk to you)_`,
              `- Web search: ${searchProvider(s.config) ?? 'not configured — set `OLLAMA_API_KEY`, `BRAVE_API_KEY`, or `web.searxngUrl`'}`,
            ].join('\n'),
            width,
          ),
        });
        break;
      default:
        notice(`Unknown command ${cmd} — try /help`, 'warn');
    }
  }

  function toggleAuto() {
    const s = sessionRef.current;
    s.auto = !s.auto;
    rerender();
    // If a write/exec approval is waiting and it's not a "dangerous" one, auto mode answers it.
    if (s.auto && approval && !approval.req.reason) {
      approval.resolve('yes');
      setApproval(null);
    }
  }

  const submit = (value: string) => {
    setExitArmed(false);
    const v = value.trim();
    if (!v) return;
    history.current.push(v);
    if (v.startsWith('/')) void command(v);
    else if (busy) {
      queue.current.push(v);
      setQueued([...queue.current]);
    } else void runTurn(v);
  };

  // ── global keys ───────────────────────────────────────────────────────────
  useInput((input, key) => {
    if (key.shift && key.tab) return toggleAuto();
    if (key.escape && busy && !approval && !picker) {
      abortRef.current?.abort();
      return;
    }
    if (key.ctrl && input === 'c') {
      if (busy) {
        approval?.resolve('no');
        setApproval(null);
        abortRef.current?.abort();
        return;
      }
      if (picker) return setPicker(null);
      if (exitArmed) return exit();
      setExitArmed(true);
      setTimeout(() => setExitArmed(false), 2000);
    }
  }, { isActive: !oneShot || !!process.stdin.isTTY });

  // ── render ────────────────────────────────────────────────────────────────
  const elapsed = busy ? Math.floor((Date.now() - turnStart) / 1000) : 0;
  const thinkingTail = useMemo(() => {
    const lines = liveThinking.trim().split('\n').filter(Boolean);
    return lines.slice(-3).map((l) => (l.length > width - 4 ? l.slice(0, width - 5) + '…' : l)).join('\n');
  }, [liveThinking, width]);
  const liveRendered = useMemo(() => (liveText ? renderMarkdown(liveText, width) : ''), [liveText, width]);
  const suggestions = inputValue.startsWith('/') && !inputValue.includes(' ') ? COMMANDS.filter(([c]) => c.startsWith(inputValue)) : [];
  const ctxPct = Math.round(session.contextUsage * 100);

  const spinnerLabel =
    phase === 'thinking' ? 'Thinking' : phase === 'tool' ? 'Working' : phase === 'compacting' ? 'Summarizing earlier conversation' : verb;

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(it) => {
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
                  tip={session.mode === 'code' ? 'shift+tab: auto mode · /help for commands' : '/help for commands · esc to interrupt'}
                />
              );
            case 'user':
              return <UserMessage key={it.id} text={it.text} />;
            case 'md':
              return <AssistantBlock key={it.id} rendered={it.rendered} first={it.first} />;
            case 'thought':
              return <ThoughtLine key={it.id} seconds={it.seconds} />;
            case 'tool':
              return <ToolLine key={it.id} name={it.name} label={it.label} risk={it.risk} result={it.result} ms={it.ms} />;
            case 'notice':
              return <Notice key={it.id} text={it.text} tone={it.tone} />;
            case 'stats':
              return <StatsLine key={it.id} model={it.model} tokens={it.tokens} tps={it.tps} seconds={it.seconds} />;
          }
        }}
      </Static>

      {/* live region */}
      {liveThinking && phase === 'thinking' ? (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={theme.think} italic>
            ✻ Thinking…
          </Text>
          <Box paddingLeft={2}>
            <Text color={theme.faint} italic>
              {thinkingTail}
            </Text>
          </Box>
        </Box>
      ) : null}
      {liveRendered ? <AssistantBlock rendered={liveRendered} first={!items.length || items[items.length - 1].kind !== 'md'} /> : null}
      {runningTool ? <ToolLine name={runningTool.name} label={runningTool.label} risk={runningTool.risk} running frame={frame} /> : null}

      {approval ? (
        <Approval
          req={approval.req}
          autoAvailable={session.mode === 'code'}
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

      {busy && !approval && phase !== 'streaming' ? (
        <Box marginBottom={1}>
          <Text color={theme.accent}>{SPINNER[frame % SPINNER.length]} </Text>
          <Text color={theme.cream}>{spinnerLabel}…</Text>
          <Text color={theme.faint}>
            {' '}
            ({elapsed}s · esc to interrupt)
          </Text>
        </Box>
      ) : null}

      {queued.map((q, i) => (
        <Box key={i}>
          <Text color={theme.faint}>{'⧗ queued: '}</Text>
          <Text color={theme.muted}>{q.length > width - 12 ? q.slice(0, width - 13) + '…' : q}</Text>
        </Box>
      ))}

      {!oneShot ? (
        <Box flexDirection="column">
          <TextInput
            active={!approval && !picker}
            onSubmit={submit}
            onChange={setInputValue}
            history={history.current}
            completions={COMMANDS.map(([c]) => c)}
            placeholder={busy ? 'Type to queue a follow-up… (esc to interrupt)' : session.mode === 'code' ? 'Ask quail to build, fix or explain something' : 'Message quail'}
          />
          {suggestions.length ? (
            <Box flexDirection="column" paddingLeft={2}>
              {suggestions.slice(0, 8).map(([c, d]) => (
                <Text key={c}>
                  <Text color={theme.accent}>{c.padEnd(12)}</Text>
                  <Text color={theme.faint}>{d}</Text>
                </Text>
              ))}
            </Box>
          ) : (
            <StatusBar session={session} ctxPct={ctxPct} tps={lastStats?.tps} exitArmed={exitArmed} />
          )}
        </Box>
      ) : null}
    </Box>
  );
}

function StatusBar({ session, ctxPct, tps, exitArmed }: { session: Session; ctxPct: number; tps?: number; exitArmed: boolean }) {
  if (exitArmed)
    return (
      <Box paddingX={2}>
        <Text color={theme.warn}>Press ctrl+c again to quit</Text>
      </Box>
    );
  const ctxColor = ctxPct > 75 ? theme.err : ctxPct > 50 ? theme.warn : theme.faint;
  return (
    <Box paddingX={2} justifyContent="space-between" gap={2}>
      <Box flexShrink={0}>
      <Text>
        {session.auto ? (
          <Text color={theme.accent2} bold>
            ⏵⏵ auto{' '}
          </Text>
        ) : session.mode === 'code' ? (
          <Text color={theme.faint}>⏸ ask first </Text>
        ) : null}
        <Text color={theme.faint}>{session.auto || session.mode === 'code' ? '· ' : ''}</Text>
        <Text color={theme.muted}>{session.model}</Text>
        <Text color={theme.faint}> · </Text>
        <Text color={session.think ? theme.think : theme.faint}>{session.think ? '✻ think' : 'no think'}</Text>
        {tps ? <Text color={theme.faint}> · {tps.toFixed(0)} tok/s</Text> : null}
        {ctxPct > 0 ? <Text color={ctxColor}> · ctx {ctxPct}%</Text> : null}
      </Text>
      </Box>
      <Box flexShrink={1}>
        <Text color={theme.faint} wrap="truncate-start">
          {tildify(session.cwd)}
        </Text>
      </Box>
    </Box>
  );
}

function ago(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
