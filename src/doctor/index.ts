import type { Config } from '../config';
import { type Surface, surface } from '../util/surface';
import { displayText } from '../util/text';
import type { Check, CheckStatus } from './check';
import { desktopEnvCheck } from './desktop';
import { localChecks } from './local';
import { mcpChecks } from './mcp';
import { modelChecks, thinkingCheck } from './models';
import { picturesCheck } from './pictures';
import { nvidiaCheck, openRouterCheck } from './providers';
import { schedulesCheck } from './schedules';
import { screenCheck } from './screen';
import { configChecks, dataDirCheck, nodeCheck, projectSettingsCheck } from './setup';
import { skillsCheck } from './skills';
import { cloudChecks, gitCheck, sandboxChecks, terminalCheck, webSearchCheck } from './system';
import { voiceCheck, voiceOutputCheck } from './voice';

/**
 * `quail doctor` and /doctor: everything quail depends on, one check per line. Each group of checks is a module under
 * src/doctor/; this one runs them in order and renders the report.
 */

/**
 * Everything quail depends on, checked in order; `cwd` is the project whose settings and skills count, and `progress` hears about a
 * slow step before it starts. The advice names what can be done where it is read (`at`). `tty` is the terminal to
 * check, stdout when left out; null is a page, which has none and needs none, so the check is left out. Never throws.
 */
export async function runDoctor(
  config: Config,
  o: {
    tty?: { isTTY?: boolean; columns?: number } | null;
    cwd?: string;
    progress?: (line: string) => void;
    at?: Surface;
  } = {},
): Promise<Check[]> {
  const at = o.at ?? surface();
  // A page's Health is about no one project.
  const project = o.cwd ?? (at === 'terminal' ? process.cwd() : undefined);
  // First: what a server's tools take decides whether a rule for one of them can apply, which configChecks says.
  const mcp = await mcpChecks(config, at);
  return [
    nodeCheck(),
    ...configChecks(config, at),
    ...[project && projectSettingsCheck(config, project)].filter((c) => !!c),
    dataDirCheck(at),
    ...schedulesCheck(at),
    ...(await localChecks(config, { at })),
    ...(await modelChecks(config, at)),
    ...[thinkingCheck()].filter((c) => c !== undefined),
    await openRouterCheck(at),
    await nvidiaCheck(at),
    ...mcp,
    skillsCheck(o.cwd ?? process.cwd(), at),
    gitCheck(at, o.cwd ?? process.cwd()),
    ...sandboxChecks(config, at),
    webSearchCheck(config, at),
    voiceCheck(config, at),
    voiceOutputCheck(config, at),
    ...[picturesCheck(config, at)].filter((c) => c !== undefined),
    ...[desktopEnvCheck()].filter((c) => c !== undefined),
    await screenCheck(process.platform, o.progress, at),
    // A page has no terminal to draw in, and neither have the app and quail web.
    ...(o.tty === null || at !== 'terminal' ? [] : [terminalCheck(config, o.tty ?? process.stdout)]),
    // The container sets QUAIL_CLOUD: only there do the volume, origin and passkeys decide whether quail works.
    ...(process.env.QUAIL_CLOUD === '1' ? cloudChecks(config) : []),
  ];
}

/** `text` without control characters: a check names files and folders of a project nobody has trusted yet. */
const cleaned = (text: string) => text.split('\n').map(displayText).join('\n');
const shown = (c: Check): Check => ({ ...c, detail: cleaned(c.detail), fix: c.fix && cleaned(c.fix) });

/** Plain-text report for the CLI; `paint` colours the status marks. */
export function doctorReport(checks: Check[], paint: (s: CheckStatus, text: string) => string = (_, t) => t): string {
  const mark = { ok: '✓', warn: '!', fail: '✗' } as const;
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks
    .map(shown)
    .map(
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

/** Markdown for /doctor and for Health, headed by the name it goes by there. */
export function doctorMarkdown(checks: Check[], at = surface()): string {
  const mark = { ok: '✓', warn: '⚠', fail: '✗' } as const;
  return [
    at === 'terminal' ? '**quail doctor**' : '**Health**',
    '',
    ...checks
      .map(shown)
      .map(
        (c) => `- ${mark[c.status]} **${c.name}** — ${c.detail}${c.fix && c.status !== 'ok' ? `  \n  → ${c.fix}` : ''}`,
      ),
  ].join('\n');
}
