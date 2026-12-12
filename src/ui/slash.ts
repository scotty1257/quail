import { writeFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { compactNotice } from '../agent/compaction';
import type { Session } from '../agent/session';
import { loadAgents } from '../agents';
import { isHarnessMessage, stripContext, toMarkdown } from '../attachments';
import { type Checkpoint, type Checkpoints, RestoreError } from '../checkpoints';
import { type CustomCommand, expandCommand, loadCommands, parseSlash } from '../commands';
import { ensureConfigFile } from '../config';
import { saveModelChoice } from '../configedit';
import { doctorMarkdown, runDoctor } from '../doctor';
import { type Conflict, sameConflicts } from '../fileside';
import { COMMAND_DESCRIPTORS } from '../interaction/commands';
import { managedLocal } from '../llamastart';
import { listModels, makeRoomFor, modelCapabilities } from '../llm/client';
import { isRemote, KEY_PAGES, listProviders, missingKey, remoteModel } from '../llm/providers';
import { listLocalModels } from '../localmodels';
import { mcpReport } from '../mcp';
import { fitHint } from '../memfit';
import { commandsDir, configPath, personaPath, userSkillDirs } from '../paths';
import { resolvePath } from '../pathutil';
import { contextReport, perfReport } from '../perf';
import { PROJECT_SKILL_DIRS, runShell, trustedSummary, trustProject } from '../settings';
import { skillMessage, skillSlashName, slashSkills, waitingSkillNotice } from '../skillcommand';
import { loadSkills, type Skill, scanSkills } from '../skills';
import * as store from '../store/db';
import { type UndoConflict, undoLast, undoOverwrite } from '../tools/edit';
import { renderPlan } from '../tools/plan';
import { killJob, listJobs } from '../tools/shell';
import { searchProvider } from '../tools/web';
import { ago, tildify } from '../util/format';
import { stopSpeaking } from '../voice';
import { copyToClipboard, pickCopy } from './clipboard';
import type { SelectItem } from './components';
import { type ConflictPrompt, conflictOptions, renderConflicts } from './conflict';
import { renderDiff } from './diffview';
import type { Followup } from './followups';
import { sessionTitle } from './graphemes';
import { resumeSession, switchMode } from './lifecycle';
import { browserDeps, ModelBrowser } from './modelbrowser';
import { listEntries } from './modelpicker';
import type { Transcript } from './transcript';
import type { Phase, TurnOptions } from './turn';

/** A list to choose from, shown in place of the input until something is picked or esc cancels. */
export type Picker = { title: string; items: SelectItem<string>[]; onSelect: (v: string) => void };

/** What a slash command can see and change: the session, the transcript, and the parts of the App it drives. */
export interface SlashContext {
  /** The session as it is when the command runs. */
  s: Session;
  /** The command word as typed (`/model`). */
  cmd: string;
  /** The arguments as typed, for free text (`/rename`, custom commands). */
  args: string;
  /** The arguments trimmed, for keyword commands. */
  arg: string;
  /** The trimmed arguments split on whitespace. */
  rest: string[];
  busy: boolean;
  /** Every command for /help: the built-ins, then the custom ones and skills that don't shadow one. */
  commands: [string, string][];
  notice: Transcript['notice'];
  md: Transcript['md'];
  push: Transcript['push'];
  reset: Transcript['reset'];
  replay: Transcript['replay'];
  setPicker: (p: Picker | null) => void;
  /** Open the /model picker: models, Find on Hugging Face, downloads. */
  openModelBrowser: (b: ModelBrowser) => void;
  /** Ask before overwriting changes made outside quail (/undo, /rewind); nothing is written until a choice. */
  setConflict: (c: ConflictPrompt | null) => void;
  setConnect: (c: { provider: string }) => void;
  /** Open the settings page (/settings). */
  openSettings: () => void;
  requestExit: () => Promise<void>;
  showLastOutput: () => void;
  toggleAuto: () => void;
  setPlanMode: (on: boolean) => void;
  rerender: () => void;
  setBusy: (busy: boolean) => void;
  setPhase: (phase: Phase) => void;
  drainQueue: () => void;
  enqueue: (f: Followup) => void;
  runTurn: (text: string, opts?: TurnOptions) => Promise<void>;
  submitMessage: (text: string) => Promise<void>;
  stdout: NodeJS.WriteStream;
  /** Make another session the current one (/resume), telling the caller so it saves that one on the way out. */
  switchSession: (next: Session) => void;
}

/** What the App hands `runSlash`: the context without the parts parsed from the typed line. */
export type SlashHost = Omit<SlashContext, 'cmd' | 'args' | 'arg' | 'rest'>;

/** A built-in slash command. */
export interface SlashCommand {
  name: string;
  /** The line /help shows for it. */
  help: string;
  /** Other names that run it; /help lists only `name`, and a custom command can't take an alias's place. */
  aliases?: string[];
  /** It changes the conversation or files under the agent's feet, so it waits until quail is idle. */
  waitsForIdle?: boolean;
  run: (c: SlashContext) => void | Promise<void>;
}

/** The handler for each built-in command, by name. The metadata (names, help, aliases) lives in src/interaction. */
const HANDLERS: Record<string, SlashCommand['run']> = {
  '/help': cmdHelp,
  '/code': cmdSwitchMode,
  '/chat': cmdSwitchMode,
  '/model': cmdModel,
  '/connect': cmdConnect,
  '/heavy': cmdHeavy,
  '/think': cmdThink,
  '/output': cmdOutput,
  '/auto': cmdAuto,
  '/plan': cmdPlan,
  '/agents': cmdAgents,
  '/mcp': cmdMcp,
  '/jobs': cmdJobs,
  '/permissions': cmdPermissions,
  '/trust': cmdTrust,
  '/web': cmdWeb,
  '/say': cmdSay,
  '/retry': cmdRetry,
  '/rewind': cmdRewind,
  '/undo': cmdUndo,
  '/diff': cmdDiff,
  '/clear': cmdClear,
  '/compact': cmdCompact,
  '/perf': cmdPerf,
  '/context': cmdContext,
  '/resume': cmdResume,
  '/sessions': cmdResume,
  '/rename': cmdRename,
  '/copy': cmdCopy,
  '/export': cmdExport,
  '/memory': cmdMemory,
  '/todos': cmdTodos,
  '/config': cmdConfig,
  '/settings': (c) => c.openSettings(),
  '/doctor': cmdDoctor,
  '/exit': cmdExit,
};

/** The handler for a catalogue command. Every catalogue entry needs one, so a gap fails at load, not when typed. */
function handlerFor(name: string): SlashCommand['run'] {
  const run = HANDLERS[name];
  if (!run) throw new Error(`no handler for ${name}`);
  return run;
}

/** The built-in commands, in the order /help lists them: the catalogue's metadata paired with each handler. */
export const SLASH_COMMANDS: SlashCommand[] = COMMAND_DESCRIPTORS.map((d) => ({
  name: d.name,
  help: d.help,
  ...(d.aliases.length ? { aliases: [...d.aliases] } : {}),
  ...(d.waitsForIdle ? { waitsForIdle: true } : {}),
  run: handlerFor(d.name),
}));

/**
 * What an `on`/`off` argument asks for: '' toggles, 'on' and 'off' name the state, and any other word is undefined so
 * the command can say how to use it. Commands compare the result with their current state, so `/auto off` while auto
 * mode is already off does nothing, where a bare toggle would turn it on.
 */
export function onOff(arg: string): 'on' | 'off' | 'toggle' | undefined {
  if (arg === '') return 'toggle';
  if (arg === 'on' || arg === 'off') return arg;
  return undefined;
}

/** The state an `on`/`off` argument wants, given the current one; undefined for any other word. */
function wantedOn(arg: string, current: boolean): boolean | undefined {
  const want = onOff(arg);
  if (want === undefined) return undefined;
  return want === 'toggle' ? !current : want === 'on';
}

/** The built-in commands' names and help lines, in /help order. */
export const BUILTIN: [string, string][] = SLASH_COMMANDS.map((c) => [c.name, c.help]);

/** The built-in command a typed word runs (by its name or an alias, case as typed), if any. */
export function findCommand(cmd: string): SlashCommand | undefined {
  return SLASH_COMMANDS.find((c) => c.name === cmd || c.aliases?.includes(cmd));
}

/**
 * Every command /help and the completer list: the built-ins, then each custom command that doesn't shadow one, then
 * each skill that neither a built-in nor a custom command hides, marked `(skill)`.
 */
export function helpList(custom: CustomCommand[], skills: Skill[] = []): [string, string][] {
  return [
    ...BUILTIN,
    ...custom
      .filter((c) => !findCommand(c.name))
      .map((c) => [c.name, `${c.description} (${c.source})`] as [string, string]),
    ...slashSkills(skills, custom).map((k) => [skillSlashName(k), `${k.description} (skill)`] as [string, string]),
  ];
}

/**
 * Run a typed slash command. A custom command (a Markdown prompt) is read again from disk so it runs as it is now,
 * since its trust is checked against that text, and becomes a turn (queued while busy). A skill no built-in or custom
 * command hides does the same: its SKILL.md is read again and sent with the arguments. A built-in that would change
 * things under a running turn waits; an unknown word says so.
 */
export async function runSlash(line: string, host: SlashHost): Promise<void> {
  const { cmd, args } = parseSlash(line);
  // Keyword commands compare a trimmed word; free text (custom commands, /rename) gets `args` as typed.
  const arg = args.trim();
  const rest = arg ? arg.split(/\s+/) : [];
  const { s, busy, notice } = host;

  const customCmd = loadCommands(s.cwd).find((c) => c.name === cmd.toLowerCase());
  // A built-in name or alias wins over a custom command file of the same name (quit.md can't replace /quit).
  if (customCmd && !findCommand(cmd)) {
    const expanded = await expandCommand(customCmd, args, s.cwd);
    if (expanded.notice) notice(expanded.notice, 'warn');
    const run = { text: expanded.text, display: line, typed: line, model: customCmd.model, think: customCmd.think };
    if (busy) host.enqueue(run);
    else void host.runTurn(run.text, run);
    return;
  }
  const skill = slashSkill(cmd, s.cwd);
  if (skill) {
    const run = { text: skillMessage(skill, args), display: line, typed: line };
    if (busy) host.enqueue(run);
    else void host.runTurn(run.text, run);
    return;
  }

  const command = findCommand(cmd);
  if (busy && command?.waitsForIdle) {
    notice(`${cmd} has to wait until quail is done — press esc to interrupt first`, 'warn');
    return;
  }
  if (!command) {
    notice(waitingSkillNotice(cmd, scanSkills(s.cwd).waiting, s.cwd) ?? `Unknown command ${cmd} — try /help`, 'warn');
    return;
  }
  await command.run({ ...host, cmd, args, arg, rest });
}

/** The skill a typed word runs, unless a built-in or custom command takes its name. */
function slashSkill(cmd: string, cwd: string): Skill | undefined {
  const word = cmd.toLowerCase();
  return slashSkills(loadSkills(cwd), loadCommands(cwd)).find((k) => skillSlashName(k) === word);
}

function cmdHelp(ctx: SlashContext) {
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

function cmdExit(ctx: SlashContext) {
  const { requestExit } = ctx;
  void requestExit();
}

function cmdClear(ctx: SlashContext) {
  const { s, reset } = ctx;
  s.clear();
  console.clear();
  reset();
}

function cmdSay(ctx: SlashContext) {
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

function cmdOutput(ctx: SlashContext) {
  const { showLastOutput } = ctx;
  showLastOutput();
}

function cmdThink(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  const on = wantedOn(arg, s.think);
  if (on === undefined) return notice('Usage: /think [on|off]', 'warn');
  if (on === s.think) return notice(`Thinking is already ${s.think ? 'on' : 'off'}`, 'info');
  s.think = on;
  notice(`Thinking ${s.think ? 'on' : 'off'}`, 'ok');
}

function cmdAuto(ctx: SlashContext) {
  const { s, arg, notice, toggleAuto } = ctx;
  const on = wantedOn(arg, s.auto);
  if (on === undefined) return notice('Usage: /auto [on|off]', 'warn');
  if (on === s.auto) return notice(`Auto mode is already ${s.auto ? 'on' : 'off'}`, 'info');
  toggleAuto();
}

function cmdPlan(ctx: SlashContext) {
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

function cmdAgents(ctx: SlashContext) {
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

function cmdJobs(ctx: SlashContext) {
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

function cmdTrust(ctx: SlashContext) {
  const { s, notice } = ctx;
  const files = trustProject(s.cwd);
  s.reloadSettings();
  notice(trustedSummary(files, s.cwd), 'ok');
}

function cmdPermissions(ctx: SlashContext) {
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

function cmdWeb(ctx: SlashContext) {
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

async function cmdHeavy(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  const heavy = s.config.models.heavy;
  const onHeavy = s.model === heavy;
  const on = wantedOn(arg, onHeavy);
  if (on === undefined) return notice('Usage: /heavy [on|off]', 'warn');
  if (on === onHeavy) return notice(`Heavy model is already ${onHeavy ? 'on' : 'off'}`, 'info');
  const target = on ? heavy : s.config.models[s.mode];
  if (target === heavy) await makeRoomFor(s.config.host, heavy); // the big model needs the GPU to itself
  s.model = target;
  notice(`Model → ${target}${target === heavy ? ' (heavy — first reply loads it, may take a moment)' : ''}`, 'ok');
}

async function cmdModel(ctx: SlashContext) {
  const { s, arg, notice, openModelBrowser, setConnect } = ctx;
  if (arg === 'save') {
    // The heavy model is a one-off: saving it would make it the mode's default for every later session.
    if (s.model === s.config.models.heavy && s.config.models.heavy !== s.config.models[s.mode])
      return notice("You're on the heavy model; /heavy to switch back, then /model save", 'warn');
    // Make the current model this mode's default, editing only that line of config.toml.
    try {
      saveModelChoice(configPath(), s.mode, s.model);
      s.config.models[s.mode] = s.model;
      notice(`Saved: ${s.mode} mode now starts with ${s.model} (${tildify(configPath())}, [models] ${s.mode})`, 'ok');
    } catch (e) {
      notice(`Couldn't save to ${tildify(configPath())}: ${(e as Error).message}`, 'error');
    }
    return;
  }
  if (arg) {
    s.model = arg;
    const r = remoteModel(arg);
    if (r && missingKey(r))
      notice(`Model → ${arg}, but ${r.provider} isn't connected yet — /connect ${r.provider} to add your key`, 'warn');
    else notice(`Model → ${arg}`, 'ok');
  } else {
    try {
      const providers = listProviders().filter((p) => p.ready);
      // quail's llama-server: every model in its folder (asking the router, on this machine, which is loaded).
      const managed = !!managedLocal(s.config, 'local/x');
      const local = managed
        ? await listLocalModels(s.config).catch((e: Error) => {
            notice(e.message, 'warn');
            return [];
          })
        : [];
      // With a hosted provider set up, a stopped Ollama shouldn't block the picker.
      const all = await listModels(s.config.host).catch((e) => (providers.length ? [] : Promise.reject(e)));
      const caps = await Promise.all(all.map((m) => modelCapabilities(s.config.host, m.name)));
      const models = all
        .map((m, i) => ({ ...m, caps: caps[i] }))
        .filter((m) => !m.caps.length || m.caps.includes('completion'));
      const remote = providers.flatMap((p) =>
        [...p.models, ...(s.model.startsWith(`${p.name}/`) && !p.models.includes(s.model) ? [s.model] : [])].map(
          (name) => ({ name, provider: p.name, hint: 'hosted' }),
        ),
      );
      // OpenRouter and NVIDIA: the whole catalog once connected (tool callers first); otherwise a way to connect.
      const catalogItems = async (
        provider: string,
        label: string,
        load: () => Promise<{ id: string; hint: string }[]>,
      ): Promise<{ label: string; value: string; hint: string }[]> => {
        if (!providers.some((p) => p.name === provider)) return [];
        try {
          const items = (await load()).map((m) => ({
            label: `${provider}/${m.id}`,
            value: `${provider}/${m.id}`,
            hint: `${m.hint}${`${provider}/${m.id}` === s.model ? ' · (current)' : ''}`,
          }));
          // Configured models that are in the catalog are listed from it, with its details.
          const listed = new Set(items.map((i) => i.value));
          for (let i = remote.length - 1; i >= 0; i--) if (listed.has(remote[i].name)) remote.splice(i, 1);
          return items;
        } catch (e) {
          notice(`${(e as Error).message} — showing the configured ${label} models only`, 'warn');
          return [];
        }
      };
      const orItems = await catalogItems('openrouter', 'OpenRouter', async () => {
        const { openRouterModels, modelHint, sortForPicker } = await import('../llm/openrouter');
        return sortForPicker(await openRouterModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
      });
      const nvItems = await catalogItems('nvidia', 'NVIDIA', async () => {
        const { nvidiaModels, modelHint, sortForPicker } = await import('../llm/nvidia');
        return sortForPicker(await nvidiaModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
      });
      const connectItems = listProviders()
        .filter((p) => !p.ready && KEY_PAGES[p.name])
        .map((p) => ({
          label: `Connect ${p.name}…`,
          value: `__connect:${p.name}`,
          hint:
            p.name === 'nvidia'
              ? 'hosted NIM models, free quota — paste an API key'
              : 'hosted models — paste an API key',
        }));
      const others: SelectItem<string>[] = [
        ...models.map((m) => ({
          label: m.name,
          value: m.name,
          hint: [
            m.params,
            `${(m.size / 1e9).toFixed(1)} GB`,
            fitHint(m.size),
            m.caps.includes('vision') ? 'vision' : '',
            m.caps.includes('tools') ? '' : 'no tools',
            m.name === s.model ? '(current)' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        })),
        // The installed local models are listed above these, from the folder.
        ...remote
          .filter((m) => !(managed && m.provider === 'local'))
          .map((m) => ({
            label: m.name,
            value: m.name,
            hint: [m.hint, m.name === s.model ? '(current)' : ''].filter(Boolean).join(' · '),
          })),
        ...orItems,
        ...nvItems,
        ...connectItems,
      ];
      const select = (v: string) => {
        if (v.startsWith('__connect:')) return setConnect({ provider: v.slice('__connect:'.length) });
        s.model = v;
        notice(
          `Model → ${v}${isRemote(v) && !managedLocal(s.config, v) ? ' (hosted: your messages go to the provider)' : ''} · /model save keeps it for ${s.mode} mode`,
          'ok',
        );
      };
      const deps = browserDeps(s.config, { select, notice: (m) => notice(m.text, m.tone) });
      openModelBrowser(new ModelBrowser(listEntries(local, others, s.model), deps));
    } catch (e) {
      notice((e as Error).message, 'error');
    }
  }
}

function cmdConnect(ctx: SlashContext) {
  const { arg, busy, notice, setConnect } = ctx;
  const provider = arg || 'openrouter';
  if (!listProviders().some((p) => p.name === provider))
    return notice(
      `No provider "${provider}" — known: ${listProviders()
        .map((p) => p.name)
        .join(', ')}`,
      'warn',
    );
  if (busy) return notice('/connect has to wait until quail is done', 'warn');
  setConnect({ provider });
}

function cmdPerf(ctx: SlashContext) {
  const { s, md } = ctx;
  md(perfReport(s));
}

function cmdMcp(ctx: SlashContext) {
  const { md } = ctx;
  md(mcpReport());
}

function cmdRename(ctx: SlashContext) {
  const { s, args, arg, notice } = ctx;
  if (!arg) return notice(`This session is “${s.title ?? 'untitled'}” — /rename <title> to change it`, 'info');
  s.title = sessionTitle(args);
  if (s.messages.length) store.renameSession(s.id, s.title);
  notice(`Renamed to “${s.title}”`, 'ok');
}

async function cmdDoctor(ctx: SlashContext) {
  const { s, md, stdout } = ctx;
  md(doctorMarkdown(await runDoctor(s.config, { tty: stdout, cwd: s.cwd })));
}

function cmdContext(ctx: SlashContext) {
  const { s, md } = ctx;
  // An estimate before the first turn: reading frozenPrefix here would freeze it with the regex repo map.
  md(contextReport(s.contextSnapshot(), stripContext));
}

async function cmdCompact(ctx: SlashContext) {
  const { s, notice, setBusy, setPhase, drainQueue } = ctx;
  setBusy(true);
  setPhase('compacting');
  try {
    const { text, tone } = compactNotice(await s.compact());
    notice(text, tone);
  } catch (e) {
    notice((e as Error).message, 'error');
  } finally {
    setBusy(false);
    drainQueue();
  }
}

async function cmdUndo(ctx: SlashContext) {
  const { notice } = ctx;
  try {
    const r = await undoLast();
    if (!r) notice('Nothing to undo', 'info');
    else if (r.ok) await undone(ctx, r.path);
    else if (r.conflict) askUndoOverwrite(ctx, r.conflict);
    else notice(`Didn't undo ${tildify(r.path)}: ${r.reason}`, 'warn');
  } catch (e) {
    notice(`Undo failed: ${(e as Error).message}`, 'error');
  }
}

/**
 * Report a revert. That one file changed on quail's say-so, so a later /rewind needn't ask about it; only its path
 * is settled, so edits made elsewhere since the turn still get asked about.
 */
async function undone(ctx: SlashContext, path: string) {
  await ctx.s.checkpoints?.settlePath(path);
  ctx.notice(`Reverted last change to ${tildify(path)}`, 'ok');
}

/** The file changed after quail's edit: show what undoing would lose, and undo only if the user says overwrite. */
function askUndoOverwrite(ctx: SlashContext, conflict: UndoConflict) {
  const { s, notice, setConflict } = ctx;
  const shown = relative(s.cwd, conflict.path);
  const path = shown.startsWith('..') || isAbsolute(shown) ? tildify(conflict.path) : shown;
  setConflict({
    title: `${path} changed after quail's edit, so /undo would overwrite those changes`,
    preview: renderConflicts([{ ...conflict, path }], s.cwd),
    options: conflictOptions({
      cancel: 'Cancel — leave the file as it is',
      overwrite: 'Overwrite — undo anyway, losing the changes shown',
    }),
    onChoose: async (choice) => {
      if (choice !== 'overwrite')
        return notice(`Left ${path} as it is. /undo again goes on to the change before it, if there is one.`, 'info');
      try {
        const r = await undoOverwrite(conflict);
        if (r.ok) await undone(ctx, r.path);
        else notice(`Didn't undo ${path}: ${r.reason}`, 'warn');
      } catch (e) {
        notice(`Undo failed: ${(e as Error).message}`, 'error');
      }
    },
  });
}

async function cmdDiff(ctx: SlashContext) {
  const { s, arg, notice, push } = ctx;
  const cps = s.checkpoints;
  const which = arg === 'turn' || arg === 'git' ? arg : 'session';
  const cp = which === 'turn' ? cps?.list.at(-1) : cps?.list[0];
  let patch: string;
  let what: string;
  try {
    if (which !== 'git' && cps && cp) {
      patch = await cps.diffSince(cp);
      what = which === 'turn' ? `since the start of “${cp.label}”` : 'this session';
    } else {
      const r = await runShell('git diff --no-color --no-ext-diff --find-renames HEAD', {
        cwd: s.cwd,
        timeoutSec: 20,
      });
      if (r.code !== 0)
        return notice(
          which === 'git'
            ? 'Not a git repository (or no commits yet)'
            : 'Nothing to compare against: no checkpoints yet and this is not a git repository',
          'info',
        );
      patch = r.stdout;
      what = 'in the working tree (vs. HEAD; new untracked files are not shown)';
    }
  } catch (e) {
    return notice(`Couldn't get the diff: ${(e as Error).message}`, 'error');
  }
  if (!patch.trim()) return notice(`No changes ${what}`, 'info');
  notice(`Changes ${what}`, 'info');
  push({ kind: 'md', first: true, rendered: renderDiff(patch, 400, s.cwd) });
}

async function cmdRetry(ctx: SlashContext) {
  const { s, notice, reset, replay, runTurn, submitMessage } = ctx;
  // The last message you typed (not a !shell run), and the turn it started.
  const at = s.messages.findLastIndex(
    (m) => m.role === 'user' && !m.content.startsWith('<user_shell') && !isHarnessMessage(m.content),
  );
  if (at < 0) return notice('Nothing to retry yet', 'info');
  const last = s.messages[at];
  const text = stripContext(last.content);
  const images = (last as { images?: string[] }).images;
  const cp = s.checkpoints?.list.findLast((c) => c.messageCount === s.position(at));
  let changed: string[] = [];
  if (cp) {
    try {
      // /retry has no dialog: changes made outside quail since are never overwritten here; /rewind asks about them.
      const { conflicts } = await s.checkpoints!.planRestore(cp);
      if (conflicts.length)
        return notice(
          `Didn't retry: ${plural(conflicts.length, 'file')} changed outside quail during or since the turn (${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? ', …' : ''}), and retrying would overwrite them. /rewind shows what would be lost and can keep them.`,
          'warn',
        );
      changed = await s.checkpoints!.restore(cp);
    } catch (e) {
      return notice(`Retry failed: couldn't restore files — ${(e as Error).message}`, 'error');
    }
  }
  s.truncate(at);
  s.lastPromptTokens = 0;
  s.save();
  console.clear();
  reset();
  setTimeout(() => {
    replay(s);
    notice(
      `Retrying${changed.length ? ` — restored ${changed.length} file${changed.length === 1 ? '' : 's'} first` : ''}`,
      'info',
    );
    // Through the normal path, so @file mentions are attached again; pasted images ride along as they were.
    if (images?.length) void runTurn(text, { images });
    else void submitMessage(text);
  }, 0);
}

async function cmdRewind(ctx: SlashContext) {
  const { s, notice, setPicker, setConflict } = ctx;
  const cps = s.checkpoints;
  if (!cps)
    return notice(
      s.mode === 'code' ? 'Checkpoints are off (config: checkpoints = true)' : 'Rewind is for code mode',
      'info',
    );
  if (!cps.list.length) return notice('No checkpoints yet — one is taken at the start of every turn', 'info');
  setPicker({
    title: 'Rewind to before…',
    items: [...cps.list].reverse().map((cp) => ({ label: cp.label, value: cp.sha, hint: ago(cp.time) })),
    onSelect: async (sha) => {
      const cp = cps.list.find((c) => c.sha === sha)!;
      let shown: Conflict[];
      try {
        const { conflicts } = await cps.planRestore(cp);
        if (!conflicts.length) return rewindTo(ctx, cps, cp);
        shown = await cps.conflicts(cp, conflicts);
      } catch (e) {
        return notice(`Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`, 'error');
      }
      const n = shown.length;
      setConflict({
        title: `${plural(n, 'file')} changed outside quail during or since that turn, and rewinding to before “${cp.label}” would overwrite ${n === 1 ? 'it' : 'them'}`,
        preview: renderConflicts(shown, s.cwd),
        options: conflictOptions({
          cancel: 'Cancel — leave the files and the conversation as they are',
          skip: `Rewind, but keep ${n === 1 ? 'that file as it is' : `those ${n} files as they are`}`,
          overwrite: 'Overwrite — rewind everything, losing the changes shown',
        }),
        onChoose: async (choice) => {
          if (choice === 'cancel') return notice('Rewind cancelled — nothing changed', 'info');
          try {
            // Fail closed: what is on disk must still be what the dialog showed.
            const again = await cps.conflicts(cp, (await cps.planRestore(cp)).conflicts);
            if (!sameConflicts(shown, again))
              return notice(
                'Files changed again while you were deciding, so nothing was rewound. Run /rewind again to see them.',
                'warn',
              );
          } catch (e) {
            return notice(
              `Rewind failed: couldn't compare files (${(e as Error).message}). Nothing was changed.`,
              'error',
            );
          }
          await rewindTo(ctx, cps, cp, choice === 'skip' ? shown.map((c) => c.path) : []);
        },
      });
    },
  });
}

/** `n thing` or `n things`. */
const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`;

/**
 * Restore the files to `cp`, leaving the paths in `keep` as they are, and trim the conversation to match. The
 * conversation is only touched once the files are back, so a failed restore leaves both as they were.
 */
async function rewindTo(ctx: SlashContext, cps: Checkpoints, cp: Checkpoint, keep: string[] = []) {
  const { s, notice, md, reset, replay } = ctx;
  try {
    const kept = new Set(keep);
    const changed = (await cps.restore(cp, { keep })).filter((c) => !kept.has(c.split('\t').at(-1) ?? ''));
    // A turn compaction summarised away has no index any more: the files go back, the conversation stays.
    const at = s.indexAt(cp.messageCount);
    if (at !== undefined) {
      s.truncate(at);
      s.lastPromptTokens = 0;
    }
    s.save();
    console.clear();
    reset();
    setTimeout(() => {
      replay(s);
      const files = changed.length ? `restored ${plural(changed.length, 'file')}` : 'no file changes';
      const left = keep.length
        ? `, kept ${plural(keep.length, 'file')} as ${keep.length === 1 ? 'it was' : 'they were'}`
        : '';
      const conversation =
        at === undefined
          ? 'the conversation from before that turn was already summarised, so it was left as it is'
          : 'conversation trimmed';
      notice(`Rewound to before “${cp.label}” — ${files}${left}, ${conversation}`, 'ok');
      if (changed.length)
        md(
          changed
            .slice(0, 15)
            .map((c) => `- \`${c.replace(/\t/, '` `')}\``)
            .join('\n'),
        );
    }, 0);
  } catch (e) {
    // A RestoreError says itself what was and wasn't restored and where the pre-rewind files are.
    notice(e instanceof RestoreError ? e.message : `Rewind failed: ${(e as Error).message}`, 'error');
  }
}

/** /code and /chat: carry on this conversation in the other mode, with its prompt, tools and default model. */
function cmdSwitchMode(ctx: SlashContext) {
  const { s, cmd, notice, rerender, switchSession } = ctx;
  const mode = cmd === '/code' ? 'code' : 'chat';
  if (s.mode === mode) return notice(`Already in ${mode} mode`, 'info');
  const next = switchMode(s, mode);
  switchSession(next);
  const model = next.model === s.model ? '' : ` Model → ${next.model}.`;
  notice(
    mode === 'code'
      ? `Code mode: quail can now edit files and run commands in this folder.${model} Type /chat to go back.`
      : `Chat mode: the personal assistant, with no file edits or commands.${model} Type /code to go back.`,
    'ok',
  );
  rerender();
}

function cmdResume(ctx: SlashContext) {
  const { s, cmd, arg, notice, reset, replay, setPicker, switchSession } = ctx;
  store.repairTitles(stripContext);
  const sessions = (cmd === '/sessions' && arg ? store.searchSessions(arg, 20) : store.listSessions(s.mode, 20)).filter(
    (x) => x.id !== s.id,
  );
  if (!sessions.length) return notice(arg ? `No sessions mention “${arg}”` : 'No earlier sessions', 'info');
  const load = (id: string) => {
    const row = store.loadSession(id);
    if (!row) return notice('Session not found', 'error');
    const next = resumeSession(s, row);
    switchSession(next);
    console.clear();
    reset();
    setTimeout(() => {
      replay(next);
      notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
    }, 0);
  };
  if (cmd === '/resume' && arg) load(arg);
  else
    setPicker({
      title: arg ? `Sessions mentioning “${arg}”` : 'Resume a session',
      items: sessions.map((x) => ({
        label: x.title ?? '(untitled)',
        value: x.id,
        hint: `${x.mode} · ${ago(x.updated)} · ${tildify(x.cwd)}`,
      })),
      onSelect: load,
    });
}

function cmdCopy(ctx: SlashContext) {
  const { s, arg, notice, md } = ctx;
  const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
  if (!last) return notice('Nothing to copy yet', 'info');
  const pick = pickCopy(last.content, arg);
  if (pick.kind === 'info') return notice(pick.text, 'info');
  if (pick.kind === 'list') {
    md(pick.md);
    return;
  }
  const { text, what } = pick;
  notice(
    copyToClipboard(text) ? `Copied ${what} (${text.length.toLocaleString()} chars)` : 'Clipboard unavailable',
    'ok',
  );
}

function cmdExport(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  if (!s.messages.length) return notice('Nothing to export yet', 'info');
  // `~/notes.md` and `notes.md` mean what they would in the shell: under HOME, or in the session's folder.
  const file = resolvePath(s.cwd, arg || `quail-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`);
  try {
    writeFileSync(file, toMarkdown(s.title ?? 'quail conversation', s.model, s.messages));
    notice(`Saved ${tildify(file)}`, 'ok');
  } catch (e) {
    notice((e as Error).message, 'error');
  }
}

function cmdMemory(ctx: SlashContext) {
  const { rest, notice, md } = ctx;
  if (rest[0] === 'forget' && rest[1]) {
    const ok = store.deleteMemory(Number(rest[1].replace('#', '')));
    return notice(ok ? `Forgot #${rest[1]}` : `No memory ${rest[1]}`, ok ? 'ok' : 'error');
  }
  const mems = store.allMemories(50);
  md(
    mems.length
      ? `**What I remember** _(\`/memory forget <id>\` to remove)_\n\n${mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n')}`
      : "_No memories yet. Tell me about yourself and I'll remember what matters._",
  );
}

function cmdTodos(ctx: SlashContext) {
  const { md } = ctx;
  const todos = store.listTodos();
  md(
    todos.length
      ? `**Todos**\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` _(due ${t.due})_` : ''} \`#${t.id}\``).join('\n')}`
      : '_No open todos._',
  );
}

function cmdConfig(ctx: SlashContext) {
  const { s, md } = ctx;
  ensureConfigFile();
  md(
    [
      `- Config: \`${tildify(configPath())}\``,
      `- Persona: \`${tildify(personaPath())}\` _(free-form notes on how quail should talk to you)_`,
      `- Change settings: \`/settings\``,
      `- Custom commands: \`${tildify(commandsDir())}/*.md\` and \`.quail/commands/*.md\``,
      `- Web search: ${searchProvider(s.config) ?? 'not configured — run `quail setup search`'}`,
      `- Grounding: ${s.grounding} · escalation after ${s.escalateAfter || 'never'} failures → \`${s.config.models.heavy}\``,
    ].join('\n'),
  );
}
