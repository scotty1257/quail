import { loadAgents } from '../../agents';
import { stripContext } from '../../attachments';
import { doctorMarkdown, runDoctor } from '../../doctor';
import { mcpReport } from '../../mcp';
import { commandsDir, configPath, userSkillDirs } from '../../paths';
import { contextReport, perfReport } from '../../perf';
import { PROJECT_SKILL_DIRS, trustedSummary, trustProject } from '../../settings';
import * as store from '../../store/db';
import { renderPlan } from '../../tools/plan';
import { killJob, listJobs } from '../../tools/shell';
import { searchProvider } from '../../tools/web';
import { tildify } from '../../util/format';
import { stopSpeaking } from '../../voice';
import { sessionTitle } from '../graphemes';

import { type SlashContext, wantedOn } from './context';

export function cmdHelp(ctx: SlashContext) {
  const { md, commands } = ctx;
  const userSkills = userSkillDirs()
    .map((d) => `\`${tildify(d)}/\``)
    .join(', ');
  const projectSkills = PROJECT_SKILL_DIRS.map((d) => `\`${d}/\``).join(', ');
  md(
    [
      '**Commands**',
      ...commands.map(([name, d]) => `- \`${name}\` — ${d}`),
      '',
      `_Add your own: Markdown prompts in \`${tildify(commandsDir())}/\` or \`.quail/commands/\` (use \`$ARGUMENTS\` and \`!\\\`shell\\\`\`)._`,
      `_Skills: a folder holding a \`SKILL.md\` in ${userSkills}, or a project's ${projectSkills}; run one as \`/name [request]\`._`,
      '',
      '**Shortcuts**',
      '- `enter` send · `shift+enter`, `alt+enter`, `ctrl+j` or `\\` + `enter` newline',
      '- `esc` interrupt · `esc esc` clear the input · `ctrl+o` expand / fold code, thinking and tool output · `/output` last tool output in full · `ctrl+l` redraw · `ctrl+c` twice to quit · `shift+tab` cycle ask first → auto → plan mode',
      '- fullscreen: `option+↑`/`↓` or `shift+↑`/`↓` scroll the transcript · `PgUp`/`PgDn` a page · `ctrl+Home`/`ctrl+End` top / bottom · `enter` back to the bottom',
      '- `↑`/`↓` history · `ctrl+r` search history · `ctrl+g` write in $EDITOR · `tab` complete a command or `@path` · drag an image in or `ctrl+v` to paste one',
      '- `ctrl+t` voice input: speak, then `ctrl+t` or `enter` to type it in · `esc` cancels',
      '- `@path` attaches a file or folder · `!cmd` runs a shell command and adds its output to the conversation',
    ].join('\n'),
  );
}

export function cmdExit(ctx: SlashContext) {
  const { requestExit } = ctx;
  void requestExit();
}

export function cmdClear(ctx: SlashContext) {
  const { s, clear, clearScreen } = ctx;
  s.clear();
  clearScreen();
  clear();
}

export function cmdSay(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  if (arg === 'stop') {
    stopSpeaking();
    return;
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
}

export function cmdOutput(ctx: SlashContext) {
  const { showLastOutput } = ctx;
  showLastOutput();
}

export function cmdThink(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  const on = wantedOn(arg, s.think);
  if (on === undefined) return notice('Usage: /think [on|off]', 'warn');
  if (on === s.think) return notice(`Thinking is already ${s.think ? 'on' : 'off'}`, 'info');
  s.think = on;
  notice(`Thinking ${s.think ? 'on' : 'off'}`, 'ok');
}

export function cmdAuto(ctx: SlashContext) {
  const { s, arg, notice, toggleAuto } = ctx;
  const on = wantedOn(arg, s.auto);
  if (on === undefined) return notice('Usage: /auto [on|off]', 'warn');
  if (on === s.auto) return notice(`Auto mode is already ${s.auto ? 'on' : 'off'}`, 'info');
  toggleAuto();
}

export function cmdPlan(ctx: SlashContext) {
  const { s, arg, busy, notice, md, setPlanMode } = ctx;
  if (arg === 'clear') {
    s.plan = [];
    notice('Plan cleared', 'ok');
    return;
  }
  if (arg === 'show' || (busy && !arg)) {
    md(s.plan.length ? `**Plan**\n\n\`\`\`\n${renderPlan(s.plan)}\n\`\`\`` : '_No plan yet._');
    return;
  }
  if (s.mode !== 'code') return notice('Plan mode is for code mode', 'info');
  const on = wantedOn(arg, s.planMode);
  if (on === undefined) return notice('Usage: /plan [on|off|clear|show]', 'warn');
  if (on === s.planMode) return notice(`Plan mode is already ${s.planMode ? 'on' : 'off'}`, 'info');
  setPlanMode(on);
}

export function cmdAgents(ctx: SlashContext) {
  const { s, md } = ctx;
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
}

export function cmdJobs(ctx: SlashContext) {
  const { rest, notice, md } = ctx;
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
    return;
  }
  md(
    all.length
      ? `**Background jobs** _(\`/jobs <n>\` output · \`/jobs kill <n>\`)_\n\n${all.map((j) => `- \`#${j.id}\` ${j.exitCode === undefined ? '● running' : `exited ${j.exitCode}`} · \`${j.command}\``).join('\n')}`
      : '_No background jobs. The model starts them with `run_command background=true`._',
  );
}

export function cmdTrust(ctx: SlashContext) {
  const { s, notice } = ctx;
  const files = trustProject(s.cwd);
  s.reloadSettings();
  notice(trustedSummary(files, s.cwd), 'ok');
}

export function cmdPermissions(ctx: SlashContext) {
  const { s, md } = ctx;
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
}

export function cmdWeb(ctx: SlashContext) {
  const { s, arg, notice, rerender } = ctx;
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
}

export function cmdPerf(ctx: SlashContext) {
  const { s, md } = ctx;
  md(perfReport(s));
}

export function cmdMcp(ctx: SlashContext) {
  const { md } = ctx;
  md(mcpReport());
}

export function cmdRename(ctx: SlashContext) {
  const { s, args, arg, notice } = ctx;
  if (!arg) return notice(`This session is “${s.title ?? 'untitled'}” — /rename <title> to change it`, 'info');
  s.title = sessionTitle(args);
  if (s.messages.length) store.renameSession(s.id, s.title);
  notice(`Renamed to “${s.title}”`, 'ok');
}

export async function cmdDoctor(ctx: SlashContext) {
  const { s, md, stdout } = ctx;
  md(doctorMarkdown(await runDoctor(s.config, { tty: stdout, cwd: s.cwd })));
}

export function cmdContext(ctx: SlashContext) {
  const { s, md } = ctx;
  // An estimate before the first turn: reading frozenPrefix here would freeze it with the regex repo map.
  md(contextReport(s.contextSnapshot(), stripContext));
}
