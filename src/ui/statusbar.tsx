import { Box, Text } from 'ink';
import { type RefObject, useCallback, useEffect, useState } from 'react';
import type { Session } from '../agent/session';
import { type Glance, glancing } from '../autonomy/glance';
import { clockSaid } from '../autonomy/said';
import { isProjectMode } from '../config';
import type { Think } from '../llm/backend';
import { projectProblem, runShell } from '../settings';
import { planProgress } from '../tools/plan';
import { runningJobs } from '../tools/shell';
import { searchProvider } from '../tools/web';
import { duration, tildify } from '../util/format';
import { displayText } from '../util/text';
import { compactTokens, fitGroups, GROUP_GAP } from './barlayout';
import { meter } from './components';
import { flow } from './gradient';
import { displayWidth, truncateEnd } from './graphemes';
import { riskColor, spinner, theme } from './theme';

/** Colour for the cache-reuse figure: green when most of the prompt was reused, red when little was. */
export const reuseColor = (r: number) => (r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err);

/** Colour for the context meter's percentage: it turns amber past half full and red past three quarters. */
export const contextColor = (pct: number) => (pct > 75 ? theme.err : pct > 50 ? theme.warn : theme.faint);

/** The JSON a custom `statusLine` command reads on stdin: the session's state, with stable snake_case keys. */
export function statusLineInput(s: Session, jobsRunning: number): string {
  return JSON.stringify({
    session_id: s.id,
    mode: s.mode,
    model: s.model,
    cwd: s.cwd,
    auto: s.auto,
    plan_mode: s.planMode,
    context_used: s.contextUsage,
    git_branch: s.gitBranch,
    worktree: s.worktree?.branch,
    jobs_running: jobsRunning,
  });
}

/**
 * The custom status line: the first line a shell command from the config prints, given the session as JSON. Returns
 * the text and a function that runs the command again (after a turn, and once at start).
 */
export function useStatusLine(sessionRef: RefObject<Session>): [string, () => void] {
  const [text, setText] = useState('');
  const refresh = useCallback(() => {
    const s = sessionRef.current;
    if (!s.config.statusLine) return;
    const input = statusLineInput(s, runningJobs().length);
    void runShell(s.config.statusLine, { cwd: s.cwd, input, timeoutSec: 5 }).then((r) =>
      setText(r.code === 0 ? (r.stdout.trim().split('\n')[0] ?? '') : ''),
    );
  }, [sessionRef]);
  return [text, refresh];
}

/**
 * The start of the status bar: which mode this is (chat, code or work, so they can be told apart; /code, /work and
 * /chat switch the conversation between them) and how actions are approved: plan mode wins over auto, and code and
 * work mode otherwise ask first. Ask mode answers once, so it shows neither.
 */
export function modeParts(s: Pick<Session, 'mode' | 'auto' | 'planMode'>): {
  mode?: 'chat' | 'code' | 'work';
  badge?: 'plan' | 'auto' | 'ask first';
} {
  if (s.mode === 'ask') return {};
  if (s.planMode) return { mode: s.mode, badge: 'plan' };
  if (s.auto) return { mode: s.mode, badge: 'auto' };
  return isProjectMode(s.mode) ? { mode: s.mode, badge: 'ask first' } : { mode: s.mode };
}

/** A run of text in the status bar with one style. `text` may already carry colour escapes (the meter, a spinner). */
export interface Seg {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
}

/** One group of the status bar: what it shows, and how long it stays when the terminal narrows (higher stays). */
export interface BarGroup {
  key: string;
  priority: number;
  segs: Seg[];
}

/** What the status bar shows, gathered from the session and the UI so the layout can be tested without either. */
export interface BarState {
  mode?: 'chat' | 'code' | 'work';
  badge?: 'plan' | 'auto' | 'ask first';
  model: string;
  /** The spinner frame while the model loads in the background. */
  loading?: string;
  /** How much the model thinks: a level, or true/false for a model that is only on or off. */
  think: Think;
  /** Web grounding in chat ("auto", "always"), when a search provider is set up. */
  web?: string;
  ctxPct: number;
  tps?: number;
  /** Cache reuse over the session (0–1), once there is more than one request to compare. */
  reuse?: number;
  /** Wall-clock seconds of the last finished turn. */
  lastTurn?: number;
  /** Prompt plus generated tokens over the session. */
  tokens: number;
  plan?: { done: number; total: number };
  jobs: number;
  untrusted: boolean;
  /** The project's settings file has a mistake that keeps something in it from applying (projectProblem). */
  settingsProblem?: boolean;
  /** Network calls ask first: it read a secret (`[permissions] askNetworkAfterSecrets`) or the owner's private data. */
  netAsks: boolean;
  /** The branch, when no header shows it (inline mode, a short terminal). */
  branch?: { name: string; worktree: boolean };
  /** What the assistant has for the owner: how much waits, and when the next one goes out by itself (/assistant). */
  assistant?: Glance;
}

/** How often the bar looks whether anything waits. A look reads the rows only when some quail has written since. */
const GLANCE_MS = 2_000;

/** What the assistant has for the owner now; nothing while it is off, which is not looked for either. */
function useGlance(isOn: boolean): Glance | undefined {
  const [glance, setGlance] = useState<Glance>();
  useEffect(() => {
    if (!isOn) return;
    const look = glancing();
    const tell = () => setGlance(look());
    tell();
    const timer = setInterval(tell, GLANCE_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [isOn]);
  return isOn ? glance : undefined;
}

/** "1 for you", "2 waiting", "1 goes out 14:32", or more of them. */
function glanceSaid({ waiting, next, told }: Glance): string {
  const goesOut = next === undefined ? '' : `1 goes out ${clockSaid(next, Date.now())}`;
  return [told ? `${told} for you` : '', waiting ? `${waiting} waiting` : '', goesOut].filter(Boolean).join(' · ');
}

/** The status bar's state from the session (read at render: nothing here starts a timer or a process). */
export function barState(
  s: Session,
  ui: {
    ctxPct: number;
    tps?: number;
    lastTurn?: number;
    modelReady: boolean;
    frame: number;
    header: boolean;
    assistant?: Glance;
  },
): BarState {
  const plan = s.plan.length ? planProgress(s.plan) : undefined;
  const branch = s.worktree?.branch ?? s.gitBranch;
  return {
    ...modeParts(s),
    model: displayText(s.model),
    loading: ui.modelReady ? undefined : flow(spinner(ui.frame), ui.frame),
    think: s.think,
    web: !isProjectMode(s.mode) && s.grounding !== 'off' && searchProvider(s.config) ? s.grounding : undefined,
    ctxPct: ui.ctxPct,
    tps: ui.tps,
    reuse: s.perf.requests > 1 ? s.perf.reuse : undefined,
    lastTurn: ui.lastTurn,
    tokens: s.perf.promptTokens + s.perf.decodeTokens,
    plan: plan && plan.done < plan.total ? plan : undefined,
    jobs: runningJobs().length,
    untrusted: !!s.settings.untrusted,
    settingsProblem: !!projectProblem(s.settings),
    netAsks: (s.config.permissions.askNetworkAfterSecrets !== false && !!s.egress.taint) || !!s.privateTaint(),
    branch: !ui.header && branch ? { name: displayText(branch), worktree: !!s.worktree } : undefined,
    assistant: ui.assistant,
  };
}

/**
 * The colour of a mode's name, from Covey: its slate-blue accent for chat (quail web has its own accent there, plum),
 * chestnut for code and green for work. Read from `theme` when called, so the light palette applies.
 */
export function modeColor(mode: 'chat' | 'code' | 'work'): string {
  if (mode === 'code') return theme.accent2Text;
  if (mode === 'work') return theme.okText;
  return theme.accent;
}

/** The badge for how actions are approved, as a filled pill. */
function badgeSeg(badge: BarState['badge']): Seg | undefined {
  if (badge === 'plan') return { text: ' ⏸ plan ', bg: theme.think, color: theme.onAccent, bold: true };
  if (badge === 'auto') return { text: ' ⏵⏵ auto ', bg: theme.accent2, color: theme.onAccent, bold: true };
  if (badge === 'ask first') return { text: ' ⏸ ask first ', bg: theme.panel, color: theme.muted };
  return undefined;
}

/** A group from its segments, or none when every segment is absent. */
function group(key: string, priority: number, ...segs: (Seg | undefined | false)[]): BarGroup[] {
  const shown = segs.filter((x): x is Seg => !!x);
  return shown.length ? [{ key, priority, segs: shown }] : [];
}

/** The thinking badge: the level when it is a middle one, plain `✻ think` for high or on, `no think` for off. */
function thinkBadge(think: Think): string {
  if (!think) return 'no think';
  return think === 'low' || think === 'medium' ? `✻ think ${think}` : '✻ think';
}

/**
 * The status bar's two rows of groups, empty ones left out. Row one is about the model: mode and approval, model,
 * thinking, web grounding, context and speed. Row two is about the session: cache reuse, the last turn's time,
 * tokens, plan progress, what the assistant has for the owner, jobs and warnings. Priorities say what stays when the
 * terminal narrows: warnings, the mode and approval badge and the context reading stay longest (the model name is cut
 * to fit them, see `fitRow`), speed and token totals go first.
 */
export function statusGroups(b: BarState): [BarGroup[], BarGroup[]] {
  const badge = badgeSeg(b.badge);
  const ctx = b.ctxPct > 0;
  const first = [
    ...group(
      'mode',
      10,
      b.mode && { text: b.mode, color: modeColor(b.mode), bold: true },
      !!b.mode && !!badge && { text: '  ' },
      badge,
    ),
    ...group(
      'model',
      9,
      { text: b.model, color: theme.mistText },
      !!b.loading && { text: ` ${b.loading} loading`, color: theme.faint },
    ),
    ...group('think', 5, { text: thinkBadge(b.think), color: b.think ? theme.think : theme.faint }),
    ...group('web', 4, !!b.web && { text: `⌕ web ${b.web}`, color: theme.link }),
    ...group(
      'ctx',
      9.5,
      ctx && { text: 'ctx ', color: theme.faint },
      ctx && { text: meter(b.ctxPct) },
      ctx && { text: ` ${b.ctxPct}%`, color: contextColor(b.ctxPct) },
    ),
    ...group('tps', 3, !!b.tps && { text: `${(b.tps ?? 0).toFixed(0)} tok/s`, color: theme.faint }),
  ];
  const second = [
    ...group(
      'branch',
      6,
      !!b.branch && { text: `⎇ ${b.branch.name}`, color: b.branch.worktree ? theme.accent : theme.buffText },
    ),
    ...group(
      'cache',
      4,
      b.reuse !== undefined && { text: `↻ ${Math.round(b.reuse * 100)}% cached`, color: reuseColor(b.reuse) },
    ),
    ...group('turn', 2, b.lastTurn !== undefined && { text: `last turn ${duration(b.lastTurn)}`, color: theme.faint }),
    ...group('tokens', 1, b.tokens > 0 && { text: `${compactTokens(b.tokens)} tokens`, color: theme.faint }),
    ...group('plan', 7, !!b.plan && { text: `▤ ${b.plan.done}/${b.plan.total}`, color: theme.accent }),
    // Like a warning, it stays on a screen with one row for the bar: what goes out by itself can still be stopped.
    ...group('assistant', 9, !!b.assistant && { text: glanceSaid(b.assistant), color: theme.accent }),
    ...group('jobs', 8, b.jobs > 0 && { text: `⚙ ${b.jobs} job${b.jobs === 1 ? '' : 's'}`, color: riskColor.exec }),
    ...group('trust', 9, b.untrusted && { text: '▲ /trust', color: theme.warn }),
    ...group('settings', 9, !!b.settingsProblem && { text: '▲ fix settings.toml', color: theme.warn }),
    ...group('egress', 10, b.netAsks && { text: '⚿ net asks', color: theme.warn }),
  ];
  return [first, second];
}

/** Columns a group takes. */
export const groupWidth = (grp: BarGroup) => grp.segs.reduce((a, s) => a + displayWidth(s.text), 0);

/** A model name cut shorter than this is left out instead. */
const MIN_MODEL = 8;

/**
 * The groups of one row that fit in `width` columns, in their order. Before anything is dropped the model name is
 * cut from the end to the room the higher-priority groups leave, so a long name doesn't push out the approval badge
 * or the context reading on a narrow terminal.
 */
export function fitRow(groups: BarGroup[], width: number): BarGroup[] {
  groups = groups.map((grp) => (grp.key === 'model' ? cutModel(grp, groups, width) : grp));
  const keep = fitGroups(
    groups.map(groupWidth),
    groups.map((grp) => grp.priority),
    width,
  );
  return groups.filter((_, i) => keep[i]);
}

/** The model group with its name cut to the room left by the groups that outrank it (unchanged if it fits). */
function cutModel(model: BarGroup, groups: BarGroup[], width: number): BarGroup {
  const above = groups.filter((g) => g.priority > model.priority && groupWidth(g) > 0);
  const room = width - above.reduce((a, g) => a + groupWidth(g) + GROUP_GAP, 0);
  const extra = groupWidth(model) - displayWidth(model.segs[0].text);
  const nameRoom = room - extra;
  if (groupWidth(model) <= room || nameRoom < MIN_MODEL) return model;
  const [name, ...rest] = model.segs;
  return { ...model, segs: [{ ...name, text: truncateEnd(name.text, nameRoom) }, ...rest] };
}

/** The narrowest the right-hand text (custom status line, folder) is squeezed to before groups make way for it. */
const RIGHT_MIN = 16;

/**
 * One row of the bar: its groups spaced evenly from the left, and optional text right-aligned and cut from the start.
 */
function BarRow({ groups, width, right }: { groups: BarGroup[]; width: number; right?: string }) {
  const rightRoom = right ? Math.min(displayWidth(right), RIGHT_MIN) + GROUP_GAP : 0;
  const shown = fitRow(groups, width - rightRoom);
  return (
    <Box justifyContent="space-between" gap={GROUP_GAP}>
      <Box flexShrink={0} gap={GROUP_GAP}>
        {shown.map((grp) => (
          <Text key={grp.key}>
            {grp.segs.map((s, i) => (
              <Text key={i} color={s.color} backgroundColor={s.bg} bold={s.bold}>
                {s.text}
              </Text>
            ))}
          </Text>
        ))}
      </Box>
      {right ? (
        <Box flexShrink={1}>
          <Text color={theme.faint} wrap="truncate-start">
            {right}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * The bar under the input: two rows on a filled background, wide gaps between groups (see `statusGroups`). On a
 * narrow or short terminal it keeps only the first row, and groups that don't fit drop by priority. The custom status
 * line (or, with no header to show it, the folder) sits at the right of the last row.
 */
export function StatusBar({
  session,
  ctxPct,
  tps,
  lastTurn,
  exitArmed,
  modelReady,
  frame,
  custom,
  columns,
  rows = 2,
  header = false,
}: {
  session: Session;
  ctxPct: number;
  tps?: number;
  lastTurn?: number;
  exitArmed: boolean;
  modelReady: boolean;
  frame: number;
  custom?: string;
  /** The terminal's width. */
  columns: number;
  /** How many rows the bar may use (see chromeLayout). */
  rows?: 1 | 2;
  /** A header shows the folder and branch, so the bar leaves them out. */
  header?: boolean;
}) {
  const assistant = useGlance(session.config.assistant?.on === true);
  // A blank line between the input and the bar keeps the two filled backgrounds apart.
  if (exitArmed)
    return (
      <Box paddingX={2} marginTop={1}>
        <Text color={theme.warn}>Press ctrl+c again to quit</Text>
      </Box>
    );
  const [first, second] = statusGroups(
    barState(session, { ctxPct, tps, lastTurn, modelReady, frame, header, assistant }),
  );
  const width = Math.max(10, columns - 4);
  const right = custom || (header ? '' : tildify(session.cwd));
  return (
    <Box flexDirection="column" paddingX={2} backgroundColor={theme.bar} marginTop={1}>
      <BarRow
        groups={rows === 1 ? [...first, ...second.filter((g) => g.priority >= 9)] : first}
        width={width}
        right={rows === 1 ? right : undefined}
      />
      {rows === 2 ? <BarRow groups={second} width={width} right={right} /> : null}
    </Box>
  );
}
