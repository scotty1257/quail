import { stripContext } from '../../attachments';
import { isProjectMode } from '../../config';
import { saveThinkLevel } from '../../config/edit';
import { type AgentDef, agentNotes, loadAgents } from '../../custom/agents';
import { doctorMarkdown, runDoctor } from '../../doctor';
import { ignoredThink, levelOf, offeredLevels, onLevel, type ThinkLevel, thinkOf } from '../../llm/thinklevels';
import { mcpReport } from '../../mcp';
import { commandsDir, configPath, userSkillDirs } from '../../paths';
import { PROJECT_SKILL_DIRS, projectProblem, settingsProblems, trustedSummary, trustProject } from '../../settings';
import { contextReport, perfReport } from '../../telemetry/perf';
import { renderPlan } from '../../tools/plan';
import { jobState, killJob, listJobs } from '../../tools/shell';
import { searchProvider } from '../../tools/web';
import { tildify } from '../../util/format';
import { codeSpan, fenceFor } from '../../util/mdtext';
import { inOneLine } from '../../util/text';
import { prepareSpeech, stopSpeaking } from '../../voice';
import { resolveSpeech } from '../../voice/tts';
import { BLANK_TITLE, sessionTitle } from '../text';

import { type CommandContext, wantedOn } from './host';

/** The terminal's keys, as /help lists them. */
const TERMINAL_SHORTCUTS = [
  '- `enter` send · `shift+enter`, `alt+enter`, `ctrl+j` or `\\` + `enter` newline',
  '- `esc` interrupt · `esc esc` clear the input · `ctrl+o` expand / fold code, thinking and tool output · `/output` last tool output in full · `ctrl+l` redraw · `ctrl+c` twice to quit · `shift+tab` cycle ask first → auto → plan mode',
  '- fullscreen: `option+↑`/`↓` or `shift+↑`/`↓` scroll the transcript · `PgUp`/`PgDn` a page · `ctrl+Home`/`ctrl+End` top / bottom · `enter` back to the bottom',
  '- `ctrl+p` find any action, or a conversation by its title: type a few words of either',
  '- `↑`/`↓` history · `ctrl+r` search history · `ctrl+g` write in $EDITOR · `tab` complete a command or `@path` · drag an image in or `ctrl+v` to paste one',
  '- `enter` on the empty box, while a turn runs, sends the oldest waiting message in after the current step · `↑` takes the newest back',
  '- `ctrl+t` voice input: speak, then `ctrl+t` or `enter` to type it in · `esc` cancels',
  '- `@path` attaches a file or folder · `!cmd` runs a shell command and adds its output to the conversation',
];

/**
 * The page's keys (composerKey and watchEscape in web/src), for the clients of the engine: the browser has its own
 * use for most of the terminal's.
 */
export const PAGE_SHORTCUTS: readonly string[] = [
  '- `enter` send · `shift+enter` newline · `cmd+enter` send from inside a code block',
  '- `esc` interrupt · `shift+tab` cycle ask first → auto → plan mode',
  '- `↑` in an empty box, while a reply is running, takes back the last message you queued · **Send now** beside a waiting one sends it in after the current step',
  '- `cmd+p` finds any action',
  '- `/` lists the commands · `tab` completes a command or `@path` · drag an image in or paste one',
  '- `@path` attaches a file or folder',
];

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
      `_Add your own: Markdown prompts in \`${tildify(commandsDir())}/\` or \`.quail/commands/\` (use \`$ARGUMENTS\` and \`\` !\`shell\` \`\`)._`,
      `_Skills: a folder holding a \`SKILL.md\` in ${userSkills}, or a project's ${projectSkills}; run one as \`/name [request]\`._`,
      '',
      '**Shortcuts**',
      ...(host.shortcuts ?? TERMINAL_SHORTCUTS),
    ].join('\n'),
  );
}

export function cmdExit(ctx: CommandContext) {
  void ctx.host.leave();
}

export async function cmdClear(ctx: CommandContext) {
  const { host } = ctx;
  try {
    await host.clearConversation();
  } catch (e) {
    // Nothing was cleared, so the transcript stays as it is.
    return host.notice(`Couldn't clear the conversation: ${(e as Error).message}`, 'error');
  }
  await host.resetTranscript('blank');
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
  // Load Caramel-2 now (a few seconds), so the first answer read aloud doesn't wait for it.
  prepareSpeech(s.config.voice);
  const controls = '/say stop silences one, /say turns it off';
  if (speech.ok) return notice(`Reading answers aloud with Caramel-2 (${speech.plan.voice}) — ${controls}`, 'ok');
  if (s.config.voice.engine === 'say') {
    const voice = s.config.voice.name ? ` (${s.config.voice.name})` : '';
    return notice(`Reading answers aloud with macOS say${voice} — ${controls}`, 'ok');
  }
  notice(`Reading answers aloud with macOS say — ${controls}. For the Caramel-2 voice: ${speech.message}`, 'ok');
}

export function cmdOutput(ctx: CommandContext) {
  ctx.host.open('output');
}

const LEVELS: ThinkLevel[] = ['off', 'low', 'medium', 'high'];
const THINK_USAGE = 'Usage: /think [off|low|medium|high|on]';

/** What a level is called to the user: `on` for the high level of a model that only takes off or on. */
function levelName(level: ThinkLevel, offered: ThinkLevel[]): string {
  return level === 'high' && offered.length === 2 && offered[0] === 'off' ? 'on' : level;
}

/** The words for a list of levels: `low, medium or high`. */
function orList(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

/** The level a `/think` argument asks for; undefined for a word that is none. Bare `/think` toggles. */
function wantedLevel(arg: string, current: ThinkLevel, on: ThinkLevel): ThinkLevel | undefined {
  const word = arg.trim().toLowerCase();
  if (word === '') return current === 'off' ? on : 'off';
  if (word === 'on') return on;
  return LEVELS.find((l) => l === word);
}

/** Whether a `/think` argument asks to turn thinking on: `on`, or a bare `/think` while it is off. */
function turnsOn(arg: string, current: ThinkLevel): boolean {
  const word = arg.trim().toLowerCase();
  return word === 'on' || (word === '' && current === 'off');
}

/**
 * `/think [off|low|medium|high|on]`: sets how much the model thinks and remembers it for that model under
 * `[thinking.models]`. A level the model doesn't offer is refused, never clamped, so the notice can say what it takes.
 */
export function cmdThink(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const offered = offeredLevels(s.config, s.model);
  const current = levelOf(s.think);
  // On a model that offers only off, "on" would clamp to off: say it can't think rather than "already off".
  if (turnsOn(arg, current) && offered.every((l) => l === 'off')) {
    return notice(`${s.model} has no thinking to turn on`, 'warn');
  }
  const level = wantedLevel(arg, current, onLevel(s.config, s.model, s.mode));
  if (level === undefined) return notice(THINK_USAGE, 'warn');
  if (!offered.includes(level)) {
    if (level === 'off' && offered.length > 1) {
      return notice(`${s.model} always thinks: choose ${orList(offered)}`, 'warn');
    }
    return notice(`${s.model} takes ${offered.map((l) => levelName(l, offered)).join(', ')}`, 'warn');
  }
  const name = levelName(level, offered);
  if (level === current) return notice(`Thinking is already ${name}`, 'info');
  s.think = thinkOf(level);
  try {
    saveThinkLevel(configPath(), s.model, level);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return notice(
      `Thinking: ${name} for this conversation only. Couldn't save it to ${tildify(configPath())}: ${why}`,
      'error',
    );
  }
  s.config.thinking.models[s.model] = level;
  notice(`Thinking: ${name} (saved for ${s.model})`, 'ok');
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

/** One agent in /agents: what it is for, its tools, and what quail couldn't use of its file, each on a line. */
function agentRow(a: AgentDef, callable: string[]): string {
  const tools = a.tools.map(codeSpan).join(', ') || 'none (check `tools:` and `disallowedTools:` in its file)';
  const about = `- \`${a.name}\` _(${a.source}${a.model ? ` · ${codeSpan(a.model)}` : ''})_ — ${a.description}`;
  const think = a.badThink ? [ignoredThink(a.badThink, 'its file')] : [];
  return [about, `tools: ${tools}`, ...think, ...agentNotes(a, callable)].join('  \n  ');
}

export function cmdAgents(ctx: CommandContext) {
  const s = ctx.host.session();
  const md = ctx.host.say;
  const agents = loadAgents(s.cwd);
  const callable = s.tools.map((t) => t.name);
  md(
    [
      '**Subagents** — the model hands them jobs with the `task` tool; each works in its own context.',
      '',
      ...agents.map((a) => agentRow(a, callable)),
      '',
      `_Add your own: Markdown files in \`~/.config/quail/agents/\` or \`.quail/agents/\` with \`description\`, \`tools\`, \`model\` frontmatter._`,
    ].join('\n'),
  );
}

/** A command or a rule as Markdown shows it, on one line and with what can't be seen in it written out. */
const asCode = (command: string): string => codeSpan(inOneLine(command));

export function cmdJobs(ctx: CommandContext) {
  const { rest, host } = ctx;
  const notice = host.notice;
  const md = host.say;
  const [sub, n] = rest;
  // This conversation's folder only: the engine may be running other conversations' jobs (see listJobs).
  const { cwd } = host.session();
  if (sub === 'kill') {
    const id = n?.replace('#', '');
    if (id && killJob(Number(id), cwd)) return notice(`Stopped job #${id}`, 'ok');
    if (id) return notice(`No job #${id} is running. /jobs lists them.`, 'warn');
  }
  const all = listJobs(cwd);
  if (sub && /^#?\d+$/.test(sub)) {
    const j = all.find((x) => x.id === Number(sub.replace('#', '')));
    if (!j) return notice(`No job ${sub}`, 'error');
    const out = j.out.trim().split('\n').slice(-40).join('\n') || '(no output)';
    const fence = fenceFor(out);
    md(`**#${j.id}** ${asCode(j.command)} — ${jobState(j)}\n\n${fence}\n${out}\n${fence}`);
    return;
  }
  if (sub) return notice('Usage: /jobs [<n>|kill <n>]', 'warn');
  md(
    all.length
      ? `**Background jobs** _(\`/jobs <n>\` output · \`/jobs kill <n>\`)_\n\n${all.map((j) => `- \`#${j.id}\` ${jobState(j) === 'running' ? '● running' : jobState(j)} · ${asCode(j.command)}`).join('\n')}`
      : '_No background jobs. The model starts them with `run_command background=true`._',
  );
}

export function cmdTrust(ctx: CommandContext) {
  const s = ctx.host.session();
  const files = trustProject(s.cwd);
  s.reloadSettings();
  const said = trustedSummary(files, s.cwd, { config: s.config });
  ctx.host.notice(said, projectProblem(s.settings) ? 'warn' : 'ok');
}

export function cmdPermissions(ctx: CommandContext) {
  const s = ctx.host.session();
  const md = ctx.host.say;
  const st = s.settings;
  const list = (xs: string[]) => (xs.length ? xs.map(asCode).join(', ') : '_none_');
  md(
    [
      '**Permissions** _(deny > ask > allow; dangerous commands always ask)_',
      ...settingsProblems(s).flatMap((text) => ['', `▲ ${text}`, '']),
      `- allow: ${list(st.rules.allow)}`,
      `- ask: ${list(st.rules.ask)}`,
      `- deny: ${list(st.rules.deny)}`,
      '',
      '**Checks**',
      `- after each edit: ${st.checks.afterEdit ? asCode(st.checks.afterEdit) : '_off_'}`,
      `- before finishing: ${st.checks.verify ? `${asCode(st.checks.verify)} (up to ${st.checks.maxRounds} fix rounds)` : '_off_'}`,
      '',
      '**Hooks**',
      ...(st.hooks.length
        ? st.hooks.map((h) => `- ${h.event}${h.match ? ` (${h.match})` : ''}: ${asCode(h.command)}`)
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
  const provider = searchProvider(s.config);
  if (isProjectMode(s.mode)) {
    // Only ask and chat ever search before an answer (beforeTurn in src/modes/index.ts).
    const now = provider ? 'the model searches when it needs to' : 'no search provider is configured; see /config';
    return notice(`/web is only for ask and chat, so nothing changed. In ${s.mode} mode ${now}.`, 'warn');
  }
  s.chooseWeb(arg ? (arg as (typeof order)[number]) : order[(order.indexOf(s.grounding) + 1) % 3]);
  host.refresh();
  if (provider && s.grounding === 'auto' && s.offersSearch === false)
    return notice(
      'Web grounding: auto. This conversation started with web search off, so the model still can’t search in it: /web always searches before each answer, or /clear starts a conversation where the model can.',
      'warn',
    );
  notice(
    `Web grounding: ${s.grounding}${s.grounding === 'auto' ? ' (the model searches when it needs to)' : s.grounding === 'always' ? ' (searches before every answer)' : ' (no web search)'}` +
      (provider || s.grounding === 'off' ? '' : ' — but no search provider is configured; see /config'),
    provider || s.grounding === 'off' ? 'ok' : 'warn',
  );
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
  const title = sessionTitle(args);
  if (!title) return notice(BLANK_TITLE, 'error');
  s.rename(title);
  host.refresh(); // the page's title and its list of conversations name it
  notice(`Renamed to “${title}”`, 'ok');
}

export async function cmdDoctor(ctx: CommandContext) {
  const { host } = ctx;
  const s = host.session();
  host.say(doctorMarkdown(await runDoctor(s.config, { tty: host.tty ?? null, cwd: s.cwd })));
}

export function cmdContext(ctx: CommandContext) {
  const { host } = ctx;
  if (host.showContext) return host.showContext();
  // An estimate before the first turn: reading frozenPrefix here would freeze it with the regex repo map.
  host.say(contextReport(host.session().contextSnapshot(), stripContext));
}
