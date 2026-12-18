import { stripContext } from '../../attachments';
import { loadAgents } from '../../custom/agents';
import { doctorMarkdown, runDoctor } from '../../doctor';
import { mcpReport } from '../../mcp';
import { flushCapture } from '../../memory/capture';
import { commandsDir, configPath, userSkillDirs } from '../../paths';
import { PROJECT_SKILL_DIRS, trustedSummary, trustProject } from '../../settings';
import * as store from '../../store/db';
import { contextReport, perfReport } from '../../telemetry/perf';
import { renderPlan } from '../../tools/plan';
import { jobState, killJob, listJobs } from '../../tools/shell';
import { searchProvider } from '../../tools/web';
import { tildify } from '../../util/format';
import { prepareSpeech, stopSpeaking } from '../../voice';
import { resolveSpeech } from '../../voice/tts';
import { sessionTitle } from '../text';

import { type CommandContext, wantedOn } from './host';

export function cmdHelp(ctx: CommandContext) {
  const { host } = ctx;
  const userSkills = userSkillDirs()
    .map((d) => `\`${tildify(d)}/\``)
    .join(', ');
  const projectSkills = PROJECT_SKILL_DIRS.map((d) => `\`${d}/\``).join(', ');
  host.say(
    [
      '**Commands**',
      ...host.commands().map(([name, d]) => `- \`${name}\` — ${d}`),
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

export function cmdExit(ctx: CommandContext) {
  void ctx.host.leave();
}

export function cmdClear(ctx: CommandContext) {
  const { host } = ctx;
  // What was said so far is captured now, under the conversation it belongs to, rather than lost with it.
  void flushCapture(host.session().id).catch(() => {});
  host.session().clear();
  void host.resetTranscript('blank');
}

export function cmdSay(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  if (arg === 'stop') {
    stopSpeaking();
    return;
  }
  const speech = resolveSpeech(s.config.voice);
  if (!speech.ok && process.platform !== 'darwin') return notice(speech.message, 'warn');
  if (arg && arg !== 'on' && arg !== 'off') return notice('Usage: /say [on|off|stop]', 'warn');
  const want = arg === 'on' ? true : arg === 'off' ? false : !s.config.voice.speak;
  if (want === s.config.voice.speak && arg) return notice(`Reading answers aloud is already ${arg}`, 'info');
  s.config.voice.speak = want;
  if (!s.config.voice.speak) {
    stopSpeaking();
    return notice('Stopped reading answers aloud', 'ok');
  }
  // Load Kokoro now (about half a second), so the first answer read aloud doesn't wait for it.
  prepareSpeech(s.config.voice);
  const controls = '/say stop silences one, /say turns it off';
  if (speech.ok) return notice(`Reading answers aloud with Kokoro (${speech.plan.voice}) — ${controls}`, 'ok');
  if (s.config.voice.engine === 'say') {
    const voice = s.config.voice.name ? ` (${s.config.voice.name})` : '';
    return notice(`Reading answers aloud with macOS say${voice} — ${controls}`, 'ok');
  }
  notice(`Reading answers aloud with macOS say — ${controls}. For the Kokoro voice: ${speech.message}`, 'ok');
}

export function cmdOutput(ctx: CommandContext) {
  ctx.host.open('output');
}

export function cmdThink(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const on = wantedOn(arg, !!s.think);
  if (on === undefined) return notice('Usage: /think [on|off]', 'warn');
  if (on === !!s.think) return notice(`Thinking is already ${s.think ? 'on' : 'off'}`, 'info');
  s.think = on;
  notice(`Thinking ${s.think ? 'on' : 'off'}`, 'ok');
}

export function cmdAuto(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const on = wantedOn(arg, s.auto);
  if (on === undefined) return host.notice('Usage: /auto [on|off]', 'warn');
  if (on === s.auto) return host.notice(`Auto mode is already ${s.auto ? 'on' : 'off'}`, 'info');
  host.setAuto(on);
}

export function cmdPlan(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const busy = host.busy();
  const notice = host.notice;
  const md = host.say;
  const setPlanMode = host.setPlanMode;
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

export function cmdAgents(ctx: CommandContext) {
  const s = ctx.host.session();
  const md = ctx.host.say;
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

export function cmdJobs(ctx: CommandContext) {
  const { rest, host } = ctx;
  const notice = host.notice;
  const md = host.say;
  const [sub, n] = rest;
  // This conversation's folder only: the engine may be running other conversations' jobs (see listJobs).
  const { cwd } = host.session();
  if (sub === 'kill') {
    const id = Number(n?.replace('#', ''));
    return notice(killJob(id, cwd) ? `Stopped job #${id}` : `Job ${n ?? ''} is not running`, 'ok');
  }
  const all = listJobs(cwd);
  if (sub && /^#?\d+$/.test(sub)) {
    const j = all.find((x) => x.id === Number(sub.replace('#', '')));
    if (!j) return notice(`No job ${sub}`, 'error');
    md(
      `**#${j.id}** \`${j.command}\` — ${jobState(j)}\n\n\`\`\`\n${j.out.trim().split('\n').slice(-40).join('\n') || '(no output)'}\n\`\`\``,
    );
    return;
  }
  md(
    all.length
      ? `**Background jobs** _(\`/jobs <n>\` output · \`/jobs kill <n>\`)_\n\n${all.map((j) => `- \`#${j.id}\` ${jobState(j) === 'running' ? '● running' : jobState(j)} · \`${j.command}\``).join('\n')}`
      : '_No background jobs. The model starts them with `run_command background=true`._',
  );
}

export function cmdTrust(ctx: CommandContext) {
  const s = ctx.host.session();
  const files = trustProject(s.cwd);
  s.reloadSettings();
  ctx.host.notice(trustedSummary(files, s.cwd), 'ok');
}

export function cmdPermissions(ctx: CommandContext) {
  const s = ctx.host.session();
  const md = ctx.host.say;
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

export function cmdWeb(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const order = ['off', 'auto', 'always'] as const;
  if (arg && !order.includes(arg as never)) return notice('Usage: /web [off|auto|always]', 'warn');
  s.grounding = arg ? (arg as (typeof order)[number]) : order[(order.indexOf(s.grounding) + 1) % 3];
  const provider = searchProvider(s.config);
  notice(
    `Web grounding: ${s.grounding}${s.grounding === 'auto' ? ' (the model searches when it needs to)' : s.grounding === 'always' ? ' (searches before every answer)' : ' (no web search)'}` +
      (provider || s.grounding === 'off' ? '' : ' — but no search provider is configured; see /config'),
    provider || s.grounding === 'off' ? 'ok' : 'warn',
  );
  host.refresh();
}

export function cmdPerf(ctx: CommandContext) {
  ctx.host.say(perfReport(ctx.host.session()));
}

export function cmdMcp(ctx: CommandContext) {
  ctx.host.say(mcpReport());
}

export function cmdRename(ctx: CommandContext) {
  const { host, args, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  if (!arg) return notice(`This session is “${s.title ?? 'untitled'}” — /rename <title> to change it`, 'info');
  s.title = sessionTitle(args);
  if (s.conversation.view.messages.length) store.renameSession(s.id, s.title);
  notice(`Renamed to “${s.title}”`, 'ok');
}

export async function cmdDoctor(ctx: CommandContext) {
  const { host } = ctx;
  const s = host.session();
  host.say(doctorMarkdown(await runDoctor(s.config, { tty: host.tty, cwd: s.cwd })));
}

export function cmdContext(ctx: CommandContext) {
  const s = ctx.host.session();
  // An estimate before the first turn: reading frozenPrefix here would freeze it with the regex repo map.
  ctx.host.say(contextReport(s.contextSnapshot(), stripContext));
}
