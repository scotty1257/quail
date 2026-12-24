import type { Config } from '../config';
import { inDesktopApp } from '../util/inapp';
import type { Check, CheckStatus } from './check';
import { desktopEnvCheck } from './desktop';
import { localChecks } from './local';
import { mcpChecks } from './mcp';
import { modelChecks, thinkingCheck } from './models';
import { nvidiaCheck, openRouterCheck } from './providers';
import { screenCheck } from './screen';
import { configChecks, dataDirCheck, nodeCheck } from './setup';
import { skillsCheck } from './skills';
import { cloudChecks, gitCheck, sandboxChecks, terminalCheck, webSearchCheck } from './system';
import { voiceCheck, voiceOutputCheck } from './voice';

/**
 * `quail doctor` and /doctor: everything quail depends on, one check per line. Each group of checks is a module under
 * src/doctor/; this one runs them in order and renders the report.
 */

/**
 * Everything quail depends on, checked in order; `cwd` is the project whose skills count, and `progress` hears about a
 * slow step before it starts. In the desktop app (`inApp`) the advice names what can be done there. `tty` is the
 * terminal to check, stdout when left out; null is a page, which has none and needs none, so the check is left out.
 * Never throws.
 */
export async function runDoctor(
  config: Config,
  o: {
    tty?: { isTTY?: boolean; columns?: number } | null;
    cwd?: string;
    progress?: (line: string) => void;
    inApp?: boolean;
  } = {},
): Promise<Check[]> {
  const inApp = o.inApp ?? inDesktopApp();
  return [
    nodeCheck(),
    ...configChecks(config, inApp),
    dataDirCheck(inApp),
    ...(await localChecks(config, { inApp })),
    ...(await modelChecks(config, inApp)),
    ...[thinkingCheck()].filter((c) => c !== undefined),
    await openRouterCheck(inApp),
    await nvidiaCheck(inApp),
    ...(await mcpChecks(config, inApp)),
    skillsCheck(o.cwd ?? process.cwd(), inApp),
    gitCheck(inApp),
    ...sandboxChecks(config, inApp),
    webSearchCheck(config, inApp),
    voiceCheck(config, inApp),
    voiceOutputCheck(config, inApp),
    ...[desktopEnvCheck()].filter((c) => c !== undefined),
    await screenCheck(process.platform, o.progress, inApp),
    // A page has no terminal to draw in, and neither has the app's engine.
    ...(o.tty === null || inApp ? [] : [terminalCheck(config, o.tty ?? process.stdout)]),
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
