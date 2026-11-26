import { Box, Text, useInput } from 'ink';
import { fileLink } from './links';
import { useEffect, useState } from 'react';
import { homedir } from 'node:os';
import type { ToolResult, Risk } from '../tools/registry';
import { riskColor, SPINNER, theme, toolVerb } from './theme';

export const tildify = (p: string) => (p.startsWith(homedir()) ? '~' + p.slice(homedir().length) : p);

export function useTicker(ms = 80, active = true) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return n;
}

// ── banner ──────────────────────────────────────────────────────────────────

export function Banner({ mode, model, cwd, version, tip, width }: { mode: string; model: string; cwd: string; version: string; tip?: string; width: number }) {
  const modeLabel = { ask: 'ask', chat: 'assistant', code: 'code' }[mode] ?? mode;
  return (
    <Box borderStyle="round" borderColor={theme.border} paddingX={2} paddingY={0} marginBottom={1} flexDirection="row" gap={3} width={Math.min(width, 72)}>
      <Box flexDirection="column" flexShrink={0} width={6}>
        <Text color={theme.accent2}>{'   ╭╮'}</Text>
        <Text>
          <Text color={theme.accent}>{'  ▟'}</Text>
          <Text color={theme.cream}>{'◉'}</Text>
          <Text color={theme.accent2}>{'▶'}</Text>
        </Text>
        <Text color={theme.accent}>{' ▟██▛'}</Text>
        <Text color={theme.muted}>{'  ╹╹'}</Text>
      </Box>
      <Box flexDirection="column" justifyContent="center" flexShrink={1}>
        <Text wrap="truncate-end">
          <Text bold color={theme.cream}>
            quail
          </Text>
          <Text color={theme.faint}> v{version}</Text>
        </Text>
        <Text>
          <Text color={theme.accent}>{modeLabel}</Text>
          <Text color={theme.faint}> · </Text>
          <Text color={theme.text}>{model}</Text>
        </Text>
        <Text color={theme.muted} wrap="truncate-start">
          {tildify(cwd)}
        </Text>
        {tip ? (
          <Text color={theme.faint} wrap="truncate-end">
            {tip}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

// ── transcript items ────────────────────────────────────────────────────────

export function UserMessage({ text }: { text: string }) {
  return (
    <Box marginTop={1} marginBottom={1}>
      <Text color={theme.accent}>{'› '}</Text>
      <Box flexShrink={1}>
        <Text color={theme.user}>{text}</Text>
      </Box>
    </Box>
  );
}

export function AssistantBlock({ rendered, first }: { rendered: string; first: boolean }) {
  return (
    <Box flexDirection="row" marginBottom={1}>
      <Text color={theme.accent}>{first ? '◆ ' : '  '}</Text>
      <Box flexShrink={1} flexDirection="column">
        <Text>{rendered}</Text>
      </Box>
    </Box>
  );
}

export function ThoughtLine({ seconds, preview }: { seconds: number; preview?: string }) {
  return (
    <Box marginBottom={1} flexDirection="column">
      <Text color={theme.think} italic>
        {'✻ '}Thought for {seconds < 1 ? '<1' : seconds.toFixed(1)}s
      </Text>
      {preview ? (
        <Box paddingLeft={2}>
          <Text color={theme.faint} italic>
            {preview}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

/** Tools whose label starts with the file they touch: make that path clickable. */
const PATH_TOOLS = new Set(['read_file', 'edit_file', 'write_file']);
function linkLabel(tool: string, label: string): string {
  if (!PATH_TOOLS.has(tool)) return label;
  const m = /^(\S+)(.*)$/s.exec(label);
  return m ? fileLink(m[1], m[1]) + m[2] : label;
}

export function ToolLine({
  name,
  label,
  risk,
  result,
  ms,
  running,
  frame = 0,
  since,
  detail,
}: {
  name: string;
  label: string;
  risk: Risk;
  result?: ToolResult;
  ms?: number;
  running?: boolean;
  frame?: number;
  /** When a running tool started: its elapsed time shows after a couple of seconds. */
  since?: number;
  /** Live progress from a running tool (a command's latest output line, a subagent's step). */
  detail?: string;
}) {
  const color = result?.isError ? theme.err : riskColor[risk];
  const dot = running ? SPINNER[frame % SPINNER.length] : '●';
  const verb = toolVerb[name] ?? name;
  const secs = running && since ? Math.floor((Date.now() - since) / 1000) : 0;
  return (
    <Box flexDirection="column" marginBottom={running ? 0 : 1}>
      <Box>
        <Text color={color}>{dot} </Text>
        <Text bold color={theme.cream}>
          {verb}
        </Text>
        {label ? (
          <Box flexShrink={1} marginLeft={1}>
            <Text color={theme.muted} wrap="truncate-middle">
              {linkLabel(name, label.replace(/\n/g, ' ⏎ '))}
            </Text>
          </Box>
        ) : null}
        {secs >= 2 ? (
          <Box flexShrink={0} marginLeft={1}>
            <Text color={theme.faint}>{secs}s</Text>
          </Box>
        ) : null}
      </Box>
      {running && detail ? (
        <Box paddingLeft={2}>
          <Text color={theme.faint} wrap="truncate-end">
            ⎿ {detail.replace(/\s+/g, ' ')}
          </Text>
        </Box>
      ) : null}
      {result ? (
        <Box paddingLeft={2} flexDirection="column">
          <Text>
            <Text color={theme.faint}>⎿ </Text>
            <Text color={result.isError ? theme.err : theme.muted}>{result.summary ?? (result.isError ? firstLine(result.output) : 'done')}</Text>
            {ms && ms > 500 ? <Text color={theme.faint}> · {(ms / 1000).toFixed(1)}s</Text> : null}
          </Text>
          {result.display ? (
            <Box paddingLeft={2}>
              <Text>{result.display}</Text>
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}

const firstLine = (s: string) => s.split('\n')[0].slice(0, 160);

export type Tone = 'info' | 'warn' | 'error' | 'ok';
const toneColor: Record<Tone, string> = { info: theme.muted, warn: theme.warn, error: theme.err, ok: theme.ok };
const toneIcon: Record<Tone, string> = { info: '·', warn: '▲', error: '✗', ok: '✓' };

export function Notice({ text, tone }: { text: string; tone: Tone }) {
  return (
    <Box marginBottom={1}>
      <Text color={toneColor[tone]}>
        {toneIcon[tone]} {text}
      </Text>
    </Box>
  );
}

/** 75 → "1m 15s"; 9.4 → "9.4s". */
export function duration(s: number): string {
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function StatsLine({
  model,
  tokens,
  tps,
  seconds,
  cached,
  prefill,
  wall,
}: {
  model: string;
  tokens: number;
  tps: number;
  seconds: number;
  cached?: number;
  prefill?: number;
  /** Whole turn, tools and approvals included: shown when it differs from model time. */
  wall?: number;
}) {
  return (
    <Box marginBottom={1}>
      <Text color={theme.faint}>
        {'  '}
        {model} · {tokens.toLocaleString()} token{tokens === 1 ? '' : 's'} · {tps.toFixed(0)} tok/s · {seconds.toFixed(1)}s
        {cached !== undefined ? (
          <>
            {' · '}
            <Text color={cached >= 0.8 ? theme.ok : cached >= 0.5 ? theme.warn : theme.err}>⚡{Math.round(cached * 100)}% cached</Text>
            {prefill !== undefined && prefill >= 0.05 ? ` · prefill ${prefill.toFixed(1)}s` : ''}
          </>
        ) : null}
        {wall !== undefined && wall - seconds >= 1 ? ` · ${duration(wall)} total` : ''}
      </Text>
    </Box>
  );
}

// ── select list ─────────────────────────────────────────────────────────────

export interface SelectItem<T> {
  label: string;
  value: T;
  hint?: string;
}

/** Items whose label or hint contains every word of `filter` (any case), in their original order. */
export function filterItems<T>(items: SelectItem<T>[], filter: string): SelectItem<T>[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((it) => {
    const hay = `${it.label} ${it.hint ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function Select<T>({
  title,
  items,
  onSelect,
  onCancel,
  initial = 0,
}: {
  title: string;
  items: SelectItem<T>[];
  onSelect: (v: T) => void;
  onCancel: () => void;
  initial?: number;
}) {
  const [i, setI] = useState(initial);
  // Typing narrows the list. Digits pick an item by number until you start typing a filter.
  const [filter, setFilter] = useState('');
  const shown = filterItems(items, filter);
  const visible = 12;
  const cur = Math.min(i, Math.max(0, shown.length - 1));
  const offset = Math.max(0, Math.min(cur - Math.floor(visible / 2), shown.length - visible));
  useInput((input, key) => {
    const n = shown.length;
    if (key.upArrow || (key.ctrl && input === 'p')) setI(n ? (cur - 1 + n) % n : 0);
    else if (key.downArrow || (key.ctrl && input === 'n')) setI(n ? (cur + 1) % n : 0);
    else if (key.return) {
      if (n) onSelect(shown[cur].value);
    } else if (key.escape) {
      if (filter) {
        setFilter('');
        setI(0);
      } else onCancel();
    } else if (key.backspace || key.delete) {
      setFilter((f) => f.slice(0, -1));
      setI(0);
    } else if (!filter && /^[1-9]$/.test(input) && Number(input) <= n) onSelect(shown[Number(input) - 1].value);
    else if (input && !key.ctrl && !key.meta && !key.tab && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(input)) {
      setFilter((f) => f + input);
      setI(0);
    }
  });
  return (
    <Box borderStyle="round" borderColor={theme.accent} paddingX={1} flexDirection="column">
      <Text bold color={theme.cream}>
        {title}
      </Text>
      {filter ? (
        <Text>
          <Text color={theme.accent}>filter: </Text>
          <Text color={theme.cream}>{filter}</Text>
          <Text color={theme.faint}>{`  ${shown.length} of ${items.length}`}</Text>
        </Text>
      ) : null}
      {!shown.length ? <Text color={theme.faint}>  nothing matches</Text> : null}
      {shown.slice(offset, offset + visible).map((it, k) => {
        const idx = offset + k;
        const sel = idx === cur;
        return (
          <Text key={idx}>
            <Text color={sel ? theme.accent : theme.faint}>{sel ? '❯ ' : '  '}</Text>
            <Text color={sel ? theme.cream : theme.text}>{it.label}</Text>
            {it.hint ? <Text color={theme.faint}> {it.hint}</Text> : null}
          </Text>
        );
      })}
      <Text color={theme.faint}>{filter ? '↑↓ select · enter confirm · esc clear filter' : '↑↓ select · type to filter · enter confirm · esc cancel'}</Text>
    </Box>
  );
}

// ── memory review (end of chat) ─────────────────────────────────────────────

export function MemoryReview({ facts, onDone }: { facts: string[]; onDone: (keep: string[]) => void }) {
  const [i, setI] = useState(0);
  const [on, setOn] = useState<boolean[]>(() => facts.map(() => true));
  useInput((input, key) => {
    if (key.upArrow) setI((x) => (x - 1 + facts.length) % facts.length);
    else if (key.downArrow) setI((x) => (x + 1) % facts.length);
    else if (input === ' ') setOn((xs) => xs.map((v, k) => (k === i ? !v : v)));
    else if (key.return) onDone(facts.filter((_, k) => on[k]));
    else if (key.escape) onDone([]);
  });
  return (
    <Box borderStyle="round" borderColor={theme.accent} paddingX={1} flexDirection="column" marginBottom={1}>
      <Text bold color={theme.cream}>
        Remember these for next time?
      </Text>
      {facts.map((f, k) => (
        <Text key={k}>
          <Text color={k === i ? theme.accent : theme.faint}>{k === i ? '❯ ' : '  '}</Text>
          <Text color={on[k] ? theme.ok : theme.faint}>{on[k] ? '◉ ' : '○ '}</Text>
          <Text color={on[k] ? theme.text : theme.faint}>{f}</Text>
        </Text>
      ))}
      <Text color={theme.faint}>space toggle · enter save selected · esc skip</Text>
    </Box>
  );
}
