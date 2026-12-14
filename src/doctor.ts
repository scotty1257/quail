import type { Config } from './config';
import type { Check, CheckStatus } from './doctor/check';
import { desktopEnvCheck } from './doctor/desktop';
import { localChecks } from './doctor/local';
import { mcpChecks } from './doctor/mcp';
import { modelChecks, thinkingCheck } from './doctor/models';
import { nvidiaCheck, openRouterCheck } from './doctor/providers';
import { screenCheck } from './doctor/screen';
import { configChecks, dataDirCheck, nodeCheck } from './doctor/setup';
import { skillsCheck } from './doctor/skills';
import { cloudChecks, gitCheck, sandboxChecks, terminalCheck, webSearchCheck } from './doctor/system';
import { voiceCheck, voiceOutputCheck } from './doctor/voice';

/**
 * `quail doctor` and /doctor: everything quail depends on, one check per line. Each group of checks is a module under
 * src/doctor/; this one runs them in order and renders the report.
 */

/**
 * Everything quail depends on, checked in order; `cwd` is the project whose skills count, and `progress` hears about a
 * slow step before it starts. Never throws.
 */
export async function runDoctor(
  config: Config,
  o: { tty?: { isTTY?: boolean; columns?: number }; cwd?: string; progress?: (line: string) => void } = {},
): Promise<Check[]> {
  return [
    nodeCheck(),
    ...configChecks(config),
    dataDirCheck(),
    ...(await localChecks(config)),
    ...(await modelChecks(config)),
    ...[thinkingCheck()].filter((c) => c !== undefined),
    await openRouterCheck(),
    await nvidiaCheck(),
    ...(await mcpChecks(config)),
    skillsCheck(o.cwd ?? process.cwd()),
    gitCheck(),
    ...sandboxChecks(config),
    webSearchCheck(config),
    voiceCheck(config),
    voiceOutputCheck(config),
    ...[desktopEnvCheck()].filter((c) => c !== undefined),
    await screenCheck(process.platform, o.progress),
    terminalCheck(config, o.tty ?? process.stdout),
    // The container sets QUAIL_CLOUD: only there do the volume, origin and passkeys decide whether quail works.
    ...(process.env.QUAIL_CLOUD === '1' ? cloudChecks(config) : []),
  ];
}

/** Plain-text report for the CLI; `paint` colours the status marks. */
export function doctorReport(checks: Check[], paint: (s: CheckStatus, text: string) => string = (_, t) => t): string {
  const mark = { ok: '✓', warn: '!', fail: '✗' } as const;
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map(
    (c) =>
      `  ${paint(c.status, mark[c.status])} ${c.name.padEnd(width)}  ${c.detail}${c.fix && c.status !== 'ok' ? `\n    ${' '.repeat(width)}→ ${c.fix}` : ''}`,
  );
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  lines.push(
    '',
    fails
      ? `  ${paint('fail', `${fails} problem${fails === 1 ? '' : 's'}`)}${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}`
      : warns
        ? `  ${paint('warn', `${warns} warning${warns === 1 ? '' : 's'}`)}`
        : `  ${paint('ok', 'All good.')}`,
  );
  return lines.join('\n');
}

/** Markdown for /doctor inside the app. */
export function doctorMarkdown(checks: Check[]): string {
  const mark = { ok: '✓', warn: '⚠', fail: '✗' } as const;
  return [
    '**quail doctor**',
    '',
    ...checks.map(
      (c) => `- ${mark[c.status]} **${c.name}** — ${c.detail}${c.fix && c.status !== 'ok' ? `  \n  → ${c.fix}` : ''}`,
    ),
  ].join('\n');
}
