import { Box, Text } from 'ink';
import { type RefObject, useCallback, useState } from 'react';
import type { Session } from '../agent/session';
import { runShell } from '../settings';
import { planProgress } from '../tools/plan';
import { runningJobs } from '../tools/shell';
import { searchProvider } from '../tools/web';
import { tildify } from '../util/format';
import { meter } from './components';
import { flow } from './gradient';
import { riskColor, SPINNER, theme } from './theme';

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
 * The start of the status bar: which mode this is (chat or code, so the two can be told apart; /code and /chat switch
 * the conversation between them) and how actions are approved: plan mode wins over auto, and code mode otherwise asks
 * first. Ask mode answers once, so it shows neither.
 */
export function modeParts(s: Pick<Session, 'mode' | 'auto' | 'planMode'>): {
  mode?: 'chat' | 'code';
  badge?: 'plan' | 'auto' | 'ask first';
} {
  if (s.mode === 'ask') return {};
  if (s.planMode) return { mode: s.mode, badge: 'plan' };
  if (s.auto) return { mode: s.mode, badge: 'auto' };
  return s.mode === 'code' ? { mode: s.mode, badge: 'ask first' } : { mode: s.mode };
}

/** The bar under the input: mode, branch, model, thinking, plan progress, jobs, speed, cache reuse and context. */
export function StatusBar({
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
  const sep = <Text color={theme.faint}> · </Text>;
  const jobs = runningJobs().length;
  const plan = session.plan.length ? planProgress(session.plan) : undefined;
  const parts = modeParts(session);
  const badge =
    parts.badge === 'plan' ? (
      <Text backgroundColor={theme.think} color={theme.onAccent} bold>
        {' ⏸ plan '}
      </Text>
    ) : parts.badge === 'auto' ? (
      <Text backgroundColor={theme.accent2} color={theme.onAccent} bold>
        {' ⏵⏵ auto '}
      </Text>
    ) : parts.badge === 'ask first' ? (
      <Text backgroundColor={theme.panel} color={theme.muted}>
        {' ⏸ ask first '}
      </Text>
    ) : null;
  return (
    <Box paddingX={2} justifyContent="space-between" gap={2} backgroundColor={theme.bar} marginTop={1}>
      <Box flexShrink={0}>
        <Text>
          {parts.mode ? (
            <>
              <Text color={theme.muted} bold>
                {parts.mode}
              </Text>
              {sep}
            </>
          ) : null}
          {badge}
          {badge ? sep : null}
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
              <Text color={contextColor(ctxPct)}> {ctxPct}%</Text>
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
