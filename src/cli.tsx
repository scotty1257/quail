import { parseArgs } from 'node:util';
import chalk from 'chalk';
import { render } from 'ink';
import pkg from '../package.json';
import type { AgentEvent, Session } from './agent/session';
import { stripContext } from './attachments';
import {
  type Config,
  DEFAULTS,
  ensureConfigFile,
  keepAlive,
  loadConfig,
  type Mode,
  requestCtx,
  routeModel,
} from './config';
import { loadEvalHistory, runEval, saveResults, suggestionReport, suggestModels, summarize } from './eval';
import { listModels, loadedModels, OllamaUnavailable, warmup } from './llm/client';
import { listProviders, remoteModel } from './llm/providers';
import { killAllLsp } from './lsp';
import { stopMcp } from './mcp';
import { fitHint, modelFit } from './memfit';
import { backfillEmbeddings } from './memory';
import { createSession } from './modes';
import { configPath } from './paths';
import { tightenPermissions } from './privatefs';
import { shellInit, suggestCommand } from './shellcmd';
import { shutdown, signalExitCode } from './shutdown';
import { autoModeWarning, chooseFrontEnd } from './startup';
import * as store from './store/db';
import { briefingPrompt } from './today';
import { killAllJobs } from './tools/shell';
import { searchProvider } from './tools/web';
import { App } from './ui/app';
import { tildify } from './ui/components';
import { setLinks } from './ui/links';
import { renderMarkdown } from './ui/markdown';
import { captureMouse, setMouseReporting } from './ui/mouse';
import { applyLightPalette, setAccent, theme } from './ui/theme';
import { createWorktree, finishWorktree, type Worktree } from './worktree';

const HELP = `
${chalk.hex(theme.accent).bold('quail')} ${chalk.hex(theme.faint)(`v${pkg.version}`)} — a terminal harness for local LLMs

${chalk.bold('Usage')}
  quail [prompt]                 chat with your assistant (memory, notes, todos, web)
  quail code [prompt]            coding agent in the current directory
  quail ask <question>           one-shot answer; pipe input in: ${chalk.dim('git diff | quail ask "review this"')}
  quail today                    morning briefing: calendar, reminders, todos, weather
  quail cmd <what you want>      suggest a shell command (see: quail shell-init)
  quail eval [--models a,b]      benchmark models on quail's own tasks (--suite code,assistant,ask)
  quail eval --suggest           recommend a model per mode from past eval runs
  quail stats [--days 7]         cache reuse, prefill, reloads and tool-call failures per model
  quail profile [pin|check|use…]  pin model build, template and server settings (quail profile help)
  quail bench [run|forced|live…]  measure cache reuse, prefill and success (quail bench help)
  quail serve [port]             local HTTP API over the agent (127.0.0.1, default port 4317, needs the token it prints)
  quail models                   list local models and quail's defaults
  quail models openrouter [words]  OpenRouter models: context, price, tool calling
  quail models nvidia [words]    NVIDIA NIM models: context, vision, tool calling
  quail memory [list|add|rm]     manage long-term memory
  quail sessions [list|rm|prune]  list, delete or prune saved sessions
  quail config                   create/show the config file
  quail doctor                   check Ollama, models, config, git, sandbox and terminal
  quail trust                    trust this project: settings.toml, shell in .quail/commands, its language servers
  quail setup search             set up web search for grounding
  quail setup openrouter         connect OpenRouter: paste a key (checked, saved privately); --remove forgets it
  quail setup nvidia             connect NVIDIA NIM (build.nvidia.com, free quota); --remove forgets it
  quail shell-init [zsh|bash]    print the "?? <request>" shell widget (add to your rc file)

${chalk.bold('Options')}
  -m, --model <name>             use a specific model
  -c, --continue                 continue the latest session here
  -r, --resume <id>              resume a session by id
  -p, --print <prompt>           run one turn headless and print the answer (scripts, cron, hooks)
      --auto                     code mode: approve edits & commands automatically; serve: allow auto: true sessions
      --token <t>                serve: the API token (default: QUAIL_SERVE_TOKEN, else a random one)
      --plan                     code mode: start in plan mode (read-only, then approve a plan)
  -w, --worktree[=name]          code mode: work in an isolated git worktree on branch quail/<name>
      --allow <rule>             add a permission rule, e.g. "run_command(npm test*)" (repeatable)
      --deny <rule>              add a deny rule (repeatable)
      --output-format <fmt>      with -p: text (default) | json | stream-json
      --think / --no-think       toggle model thinking
      --inline                   draw below the prompt (transcript stays in scrollback) instead of fullscreen
  -h, --help                     show this help
  -v, --version                  show version
`;

function fail(msg: string): never {
  process.stderr.write(`${chalk.hex(theme.err)('✗')} ${msg}\n`);
  process.exit(1);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function checkModel(config: Config, model: string) {
  const remote = remoteModel(model);
  if (remote) {
    if (!remote.apiKey) fail(`No API key for ${remote.provider}. Set it with ${chalk.bold(remote.keyHint)}`);
    return;
  }
  let models;
  try {
    models = await listModels(config.host);
  } catch (e) {
    // Not running: start it, as you would have (local servers only; config startOllama = false turns this off).
    const { startOllama } = await import('./ollamastart');
    const log = (s: string) => process.stderr.write(chalk.hex(theme.faint)(`  ${s}\n`));
    if (e instanceof OllamaUnavailable && config.startOllama && (await startOllama(config.host, { log })))
      models = await listModels(config.host);
    else fail(e instanceof OllamaUnavailable ? e.message : `Ollama error: ${(e as Error).message}`);
  }
  const names = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
  if (!names.has(model) && !names.has(`${model}:latest`)) {
    // At a terminal, offer to pull it rather than stopping.
    if (process.stdin.isTTY && process.stderr.isTTY) {
      const { confirm, pullModel } = await import('./ollamastart');
      if (await confirm(`Model ${chalk.bold(model)} isn't installed. Pull it now?`)) {
        try {
          await pullModel(config.host, model, (line) =>
            process.stderr.write(`\r\x1b[2K  ${chalk.hex(theme.accent)(line)}`),
          );
          process.stderr.write(`\r\x1b[2K  ${chalk.hex(theme.ok)('✓')} ${model} is ready\n`);
          return;
        } catch (e) {
          process.stderr.write('\n');
          fail(`Couldn't pull ${model}: ${(e as Error).message}`);
        }
      }
    }
    fail(
      `Model ${chalk.bold(model)} isn't installed. Pull it with ${chalk.bold(`ollama pull ${model}`)}, or pick one with -m:\n` +
        models.map((m) => `    ${m.name}`).join('\n'),
    );
  }
}

/** Start configured MCP servers before the session exists (their tools are part of the prompt prefix). */
async function startMcpServers(config: Config, interactive: boolean) {
  if (!Object.keys(config.mcp?.servers ?? {}).length) return;
  const { startMcp } = await import('./mcp');
  const { failed } = await startMcp(config);
  // The app shows failures as notices; elsewhere they go to stderr.
  if (!interactive)
    for (const f of failed) process.stderr.write(chalk.hex(theme.warn)(`quail: MCP server ${f.name}: ${f.error}\n`));
}

async function main() {
  // --worktree takes an optional value (--worktree=name), which parseArgs can't express.
  let worktreeName: string | undefined;
  const argv = process.argv.slice(2).map((a) => {
    const m = a.match(/^--worktree=(.+)$/);
    if (!m) return a;
    worktreeName = m[1];
    return '--worktree';
  });
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      plan: { type: 'boolean' },
      worktree: { type: 'boolean', short: 'w' },
      allow: { type: 'string', multiple: true },
      deny: { type: 'string', multiple: true },
      'output-format': { type: 'string' },
      model: { type: 'string', short: 'm' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      auto: { type: 'boolean' },
      think: { type: 'boolean' },
      'no-think': { type: 'boolean' },
      inline: { type: 'boolean' },
      print: { type: 'string', short: 'p' },
      models: { type: 'string' },
      suite: { type: 'string' },
      suggest: { type: 'boolean' },
      remove: { type: 'boolean' },
      refresh: { type: 'boolean' },
      raw: { type: 'boolean' },
      out: { type: 'string' },
      label: { type: 'string' },
      fixtures: { type: 'string' },
      reasoning: { type: 'string' },
      tasks: { type: 'string' },
      record: { type: 'string' },
      ctx: { type: 'string' },
      id: { type: 'string' },
      kv: { type: 'string' },
      parallel: { type: 'string' },
      'keep-alive': { type: 'string' },
      'no-draft': { type: 'boolean' },
      url: { type: 'string' },
      token: { type: 'string' },
      days: { type: 'string' },
      depths: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });

  if (values.version) return console.log(pkg.version);
  if (values.help) return console.log(HELP);

  let config: Config;
  try {
    config = loadConfig();
  } catch (e) {
    // doctor still runs (on the defaults) so it can show what else is wrong.
    if (positionals[0] !== 'doctor') fail((e as Error).message);
    config = { ...structuredClone(DEFAULTS), configError: (e as Error).message };
  }
  setAccent(config.theme.accent, config.theme.accent2);
  setLinks(config.ui.links);

  const sub = positionals[0];
  // Config problems: the app shows them as notices; everything else prints them here.
  const tui =
    (!sub || sub === 'code' || sub === 'chat') &&
    values.print === undefined &&
    !!process.stdin.isTTY &&
    !!process.stdout.isTTY;
  if (config.configIssues?.length && !tui && sub !== 'doctor')
    for (const i of config.configIssues)
      process.stderr.write(chalk.hex(theme.warn)(`quail: config ${i.path} ${i.message}\n`));
  let cwd = process.cwd();
  if (config.profileError && sub !== 'profile' && sub !== 'config' && sub !== 'help' && sub !== 'doctor')
    fail(config.profileError);

  switch (sub) {
    case 'models':
      if (positionals[1] === 'openrouter' || positionals[1] === 'nvidia')
        return catalogModelsCommand(config, positionals[1], positionals.slice(2).join(' '), !!values.refresh);
      return modelsCommand(config);
    case 'memory':
    case 'memories':
      return memoryCommand(positionals.slice(1));
    case 'config':
      console.log(ensureConfigFile());
      return;
    case 'help':
      return console.log(HELP);
    case 'cmd':
      return cmdCommand(config, positionals.slice(1).join(' '), !!values.raw, cwd);
    case 'shell-init':
      return console.log(shellInit(positionals[1] ?? (process.env.SHELL?.endsWith('bash') ? 'bash' : 'zsh')));
    case 'eval':
      return evalCommand(config, values.models, values.suite, !!values.suggest);
    case 'setup':
      return setupCommand(config, positionals[1], !!values.remove);
    case 'bench': {
      const { benchCommand } = await import('./bench/cli');
      return benchCommand(config, positionals.slice(1), {
        model: values.model,
        out: values.out,
        label: values.label,
        fixtures: values.fixtures,
        reasoning: values.reasoning,
        tasks: values.tasks,
        record: values.record,
        depths: values.depths,
      });
    }
    case 'stats': {
      const { readTelemetry } = await import('./telemetry');
      const { statsByModel, statsReport } = await import('./perf');
      const days = Number(values.days ?? 7) || 7;
      const hex = (h: string) => chalk.hex(h);
      const text = statsReport(statsByModel(readTelemetry({ days })), days, {
        head: (x) => hex(theme.accent).bold(x),
        dim: (x) => hex(theme.faint)(x),
        reuse: (r) => (x) => hex(r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err)(x),
      });
      console.log(
        `\n${hex(theme.cream).bold(`  Last ${days} day${days === 1 ? '' : 's'}`)}\n\n${text.replace(/^/gm, '  ')}\n`,
      );
      return;
    }
    case 'profile': {
      const { profileCommand } = await import('./profile-cli');
      return profileCommand(config, positionals.slice(1), {
        model: values.model,
        ctx: values.ctx,
        id: values.id,
        kv: values.kv,
        parallel: values.parallel,
        keepAlive: values['keep-alive'],
        reasoning: values.reasoning,
        noDraft: values['no-draft'],
        url: values.url,
      });
    }
    case 'serve': {
      const { startServer, serverAddress, serveToken } = await import('./server');
      const port = Number(positionals[1] ?? 4317);
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Not a port: ${positionals[1]}`);
      const { token, source } = serveToken(values.token);
      await startMcpServers(config, false);
      const server = await startServer(config, { port, token, allowAuto: !!values.auto, root: cwd }).catch((e: Error) =>
        fail(e.message),
      );
      const dim = chalk.hex(theme.faint);
      // A token the user chose isn't echoed: it may be reused elsewhere, and stdout often ends up in a log.
      const shown =
        source === 'generated' ? token : `the one from ${source === 'flag' ? '--token' : 'QUAIL_SERVE_TOKEN'}`;
      console.log(
        [
          `quail API on ${serverAddress(server)} — POST /sessions, then POST /sessions/:id/messages (SSE)`,
          `token: ${shown}`,
          dim(
            '  send it on every request as Authorization: Bearer <token>; set your own with --token or QUAIL_SERVE_TOKEN',
          ),
          `sessions work in ${tildify(cwd)} and below`,
          values.auto
            ? 'auto: on — sessions created with auto: true approve their own edits and commands'
            : dim('auto: off — restart with quail serve --auto to allow auto: true sessions'),
        ].join('\n'),
      );
      return;
    }
    case 'sessions':
      return sessionsCommand(positionals.slice(1));
    case 'doctor': {
      const { runDoctor, doctorReport } = await import('./doctor');
      const checks = await runDoctor(config);
      const color = { ok: theme.ok, warn: theme.warn, fail: theme.err } as const;
      console.log(`\n${doctorReport(checks, (s, t) => chalk.hex(color[s])(t))}\n`);
      if (checks.some((c) => c.status === 'fail')) process.exitCode = 1;
      return;
    }
    case 'trust': {
      const { trustProject, trustedSummary } = await import('./settings');
      console.log(trustedSummary(trustProject(cwd), cwd));
      return;
    }
  }

  const today = sub === 'today';
  const mode: Mode = sub === 'code' ? 'code' : sub === 'ask' ? 'ask' : 'chat';
  const rest = sub === 'code' || sub === 'ask' || sub === 'chat' || today ? positionals.slice(1) : positionals;
  let prompt = (values.print ?? rest.join(' ')).trim();

  if (mode === 'ask') {
    const piped = await readStdin();
    if (piped.trim()) prompt = prompt ? `${prompt}\n\n<input>\n${piped.trim()}\n</input>` : piped.trim();
    if (!prompt) fail('Nothing to ask. Usage: quail ask "your question"');
  }

  const format = values['output-format'] ?? 'text';
  if (!['text', 'json', 'stream-json'].includes(format))
    fail(`Unknown --output-format ${format} (text | json | stream-json)`);
  if ((values.worktree || values.plan) && mode !== 'code')
    fail(
      `--${values.worktree ? 'worktree' : 'plan'} is for code mode: quail code ${values.worktree ? '--worktree' : '--plan'}`,
    );
  // Without a terminal there is no interactive UI: run headless when there is a prompt, otherwise say to use -p.
  const frontEnd = chooseFrontEnd({
    mode,
    today,
    print: values.print !== undefined,
    prompt,
    stdinTTY: !!process.stdin.isTTY,
    stdoutTTY: !!process.stdout.isTTY,
  });
  if (frontEnd.kind === 'error') fail(frontEnd.message);
  const headlessRun = frontEnd.kind === 'headless';

  // From here on every way out (quitting, a signal, a crash) runs the same steps once; see src/shutdown.ts.
  // Headless runs handle SIGINT themselves: the first one stops the turn and still prints the result.
  shutdown.install(process, headlessRun ? ['SIGTERM', 'SIGHUP'] : undefined);
  let current: Session | undefined;
  shutdown.onShutdown(() => current?.save());
  shutdown.onShutdown(killAllJobs);
  shutdown.onShutdown(stopMcp);
  shutdown.onShutdown(killAllLsp);
  let worktree: Worktree | undefined;
  if (values.worktree) {
    try {
      worktree = createWorktree(cwd, worktreeName);
    } catch (e) {
      fail((e as Error).message);
    }
    cwd = worktree.cwd;
    process.chdir(cwd);
    // An unchanged worktree is removed however quail stops; one with changes is kept, and this says where.
    const w = worktree;
    shutdown.onShutdown(() => process.stderr.write(chalk.hex(theme.faint)(`  ${finishWorktree(w).message}\n`)));
  }
  shutdown.onShutdown(store.closeDb);

  // Build or resume the session.
  let resumed: ReturnType<typeof store.loadSession>;
  if (values.resume) resumed = store.loadSession(values.resume) ?? fail(`No session matching ${values.resume}`);
  else if (values.continue) resumed = store.latestSession(mode, cwd);

  const model = routeModel(config, values.model ?? resumed?.model ?? config.models[mode]);
  if (config.profile) await (await import('./profile-cli')).enforceProfile(config);
  await checkModel(config, model);
  await startMcpServers(config, !headlessRun && mode !== 'ask' && !today);

  const session = createSession({
    config,
    mode,
    cwd,
    model,
    id: resumed?.id,
    messages: resumed?.messages,
    title: resumed?.title,
    rules: { allow: values.allow ?? [], deny: values.deny ?? [] },
  });
  if (values.think) session.think = true;
  if (values['no-think']) session.think = false;
  if (values.auto) session.auto = true;
  if (values.plan) session.planMode = true;
  if (worktree) session.worktree = { path: worktree.path, branch: worktree.branch };
  current = session;
  if (today) {
    session.grounding = 'off';
    prompt = await briefingPrompt(config);
  }

  // Headless: -p, ask mode writing to a pipe, or no terminal to draw on.
  if (headlessRun) {
    if (!prompt) fail('Nothing to do: pass a prompt to -p');
    // The interactive path does this in housekeeping(); after the first run it only checks quail's two folders.
    tightenPermissions();
    if (session.settings.untrusted)
      process.stderr.write(chalk.hex(theme.warn)(`quail: ${session.settings.untrusted}\n`));
    const autoWarning = autoModeWarning(session);
    if (autoWarning) process.stderr.write(chalk.hex(theme.warn)(`quail: ${autoWarning}\n`));
    try {
      return await headless(session, prompt, format as OutputFormat);
    } finally {
      shutdown.run();
    }
  }

  void backfillEmbeddings(config).catch(() => {});
  void import('./tools/output').then((m) => m.sweepScratch()).catch(() => {});
  void import('./housekeeping')
    .then((m) => m.housekeeping({ telemetryDays: config.telemetryDays, checkpointDays: config.checkpointDays }))
    .catch(() => {});
  const interactive = mode !== 'ask' && !today;
  let warm: Promise<void> | undefined;
  if (config.warmup && interactive) {
    warm = loadedModels(config.host).then((loaded) =>
      loaded.includes(session.model)
        ? undefined
        : warmup(config.host, session.model, keepAlive(config, session.model), requestCtx(config, session.model)),
    );
  }
  // Ink writes its kitty-keyboard query (ESC[?u) from its constructor, before its own
  // effect turns on raw mode. A fast terminal replies (ESC[?0u) while the tty is still
  // cooked, and the kernel echoes it as "^[[?0u". Going raw first suppresses the echo;
  // Ink still reads and consumes the reply, and restores the mode on unmount.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  // A light terminal gets the light palette (asked of the terminal only when it isn't configured or in COLORFGBG).
  if (interactive && process.stdin.isTTY && process.stdout.isTTY && config.ui.background !== 'dark') {
    const { fromColorFgBg, queryBackground } = await import('./ui/background');
    const bg =
      config.ui.background === 'light'
        ? 'light'
        : (fromColorFgBg(process.env.COLORFGBG) ?? (await queryBackground(process.stdin, process.stdout)));
    if (bg === 'light') {
      applyLightPalette();
      setAccent(
        config.theme.accent === DEFAULTS.theme.accent ? undefined : config.theme.accent,
        config.theme.accent2 === DEFAULTS.theme.accent2 ? undefined : config.theme.accent2,
      );
    }
  }
  const fullscreen = interactive && !values.inline && config.ui.fullscreen && !!process.stdout.isTTY;
  // Most terminals turn the mouse wheel into ↑/↓ on the alternate screen, which would scroll
  // through input history. Ask them not to (xterm "alternate scroll" mode), and instead report
  // the wheel as SGR mouse events (1000 + 1006) so it scrolls the transcript. Selecting text then
  // takes Option (iTerm2, Terminal.app) or Shift (most others) while dragging.
  if (fullscreen) {
    process.stdout.write('\x1b[?1007l');
    if (config.ui.mouse) {
      captureMouse(process.stdin);
      setMouseReporting(true);
    }
  }
  // Ink owns these while it is mounted and undoes them when it unmounts; the shutdown only steps in if it didn't.
  shutdown.setTerminalMode('kitty', true);
  shutdown.setTerminalMode('altScreen', fullscreen);
  shutdown.setTerminalMode('cursor', true);
  const ink = render(
    <App
      session={session}
      version={pkg.version}
      initialPrompt={prompt || undefined}
      oneShot={!interactive}
      showBanner={interactive}
      warm={warm}
      fullscreen={fullscreen}
      onSession={(s) => {
        current = s;
      }}
    />,
    {
      exitOnCtrlC: false,
      alternateScreen: fullscreen,
      kittyKeyboard: { mode: 'auto', flags: ['disambiguateEscapeCodes'] },
    },
  );
  shutdown.onUiShutdown(() => {
    ink.unmount();
    shutdown.setTerminalMode('kitty', false);
    shutdown.setTerminalMode('altScreen', false);
  });
  try {
    await ink.waitUntilExit();
  } catch (e) {
    // A crash in render: put the terminal back before saying what happened.
    shutdown.run();
    fail((e as Error)?.stack ?? String(e));
  }
  const last = current ?? session;
  last.save();
  if (interactive && last.messages.length)
    process.stdout.write(
      chalk.hex(theme.faint)(
        `\n  resume with: quail${last.mode === 'chat' ? '' : ` ${last.mode}`} -r ${last.id.slice(0, 8)}${worktree ? ` (from ${worktree.cwd})` : ''}\n`,
      ),
    );
  shutdown.run();
  process.stdout.write('\n');
  // Don't wait on whatever is still open (a model stream /exit cut off, a slow MCP server): everything is saved.
  process.exit();
}

type OutputFormat = 'text' | 'json' | 'stream-json';

/** A JSON-friendly view of an agent event for --output-format stream-json. */
function eventJson(ev: AgentEvent): Record<string, unknown> | undefined {
  switch (ev.type) {
    case 'text':
    case 'thinking':
      return { type: ev.type, text: ev.text };
    case 'assistant':
      return {
        type: 'assistant',
        content: ev.message.content,
        tool_calls: ev.message.tool_calls?.map((c) => ({ name: c.function.name, arguments: c.function.arguments })),
        usage: {
          prompt_tokens: ev.stats.promptTokens,
          cached_tokens: ev.stats.metrics.cachedTokens,
          prefill_ms: Math.round(ev.stats.metrics.prefillMs),
          output_tokens: ev.stats.evalTokens,
          tokens_per_sec: ev.stats.tokensPerSec,
          seconds: ev.stats.seconds,
        },
      };
    case 'tool_start':
      return { type: 'tool_start', id: ev.id, name: ev.name, label: ev.label };
    case 'tool_end':
      return {
        type: 'tool_end',
        id: ev.id,
        name: ev.name,
        label: ev.label,
        is_error: !!ev.result.isError,
        summary: ev.result.summary,
        output: ev.result.output,
        ms: ev.ms,
      };
    case 'tool_progress':
      return { type: 'tool_progress', id: ev.id, text: ev.text };
    case 'plan':
      return { type: 'plan', steps: ev.steps };
    case 'mode':
      return { type: 'mode', plan_mode: ev.planMode, auto: ev.auto };
    case 'escalated':
      return { type: 'escalated', from: ev.from, to: ev.to, reason: ev.reason };
    case 'compacted':
      return { type: 'compacted', context_before: ev.before };
    case 'notice':
      return { type: 'notice', text: ev.text, ...(ev.discard ? { discard: true } : {}) };
    default:
      return undefined;
  }
}

/**
 * Run one turn without the UI.
 * text: the answer goes to stdout, tool activity to stderr.
 * json: one object at the end (result, session, usage, tool calls).
 * stream-json: one JSON event per line as it happens, then a final {"type":"result"} line.
 */
async function headless(session: Session, prompt: string, format: OutputFormat = 'text') {
  const ac = new AbortController();
  // The first ctrl+c stops the turn (the result still prints); a second one leaves at once.
  process.on('SIGINT', () => {
    if (!ac.signal.aborted) return ac.abort();
    shutdown.run();
    process.exit(signalExitCode('SIGINT'));
  });
  const err = (s: string) =>
    format === 'text' && process.stderr.isTTY && process.stderr.write(chalk.hex(theme.faint)(s));
  const emit = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');
  const started = Date.now();
  let failed = false;
  let lastText = '';
  let final = '';
  let promptTokens = 0;
  let outputTokens = 0;
  const tools: Record<string, unknown>[] = [];
  const skipped: string[] = [];
  let error: string | undefined;
  if (format === 'stream-json')
    emit({
      type: 'start',
      session_id: session.id,
      model: session.model,
      mode: session.mode,
      cwd: session.cwd,
      plan_mode: session.planMode,
      auto: session.auto,
    });
  try {
    for await (const ev of session.run(prompt, {
      signal: ac.signal,
      // Headless can't ask: auto mode approves (except dangerous calls); otherwise only safe tools run.
      // A plan from --plan is printed, not approved.
      approve: async (r) => (r.tool.name === 'exit_plan' ? 'no' : session.auto && !r.reason ? 'yes' : 'no'),
    })) {
      if (format === 'stream-json') {
        const j = eventJson(ev);
        if (j) emit(j);
      }
      if (ev.type === 'notice' && ev.discard) {
        // The step is redone: end the partial text and drop it from the answer.
        if (format === 'text' && lastText) process.stdout.write(`${lastText.endsWith('\n') ? '' : '\n'}\n`);
        if (format === 'text' && !process.stderr.isTTY) process.stderr.write(`quail: ${ev.text}\n`);
        lastText = '';
      }
      if (ev.type === 'text') {
        if (format === 'text') process.stdout.write(ev.text);
        lastText += ev.text;
      } else if (ev.type === 'assistant') {
        if (format === 'text' && lastText && !lastText.endsWith('\n')) process.stdout.write('\n');
        if (ev.message.content.trim()) final = ev.message.content.trim();
        promptTokens += ev.stats.promptTokens;
        outputTokens += ev.stats.evalTokens;
        lastText = '';
      } else if (ev.type === 'tool_end' && !ev.result.hidden) {
        tools.push({
          name: ev.name,
          label: ev.label,
          is_error: !!ev.result.isError,
          summary: ev.result.summary,
          ms: ev.ms,
        });
        if (ev.name === 'exit_plan') {
          final = String(ev.result.display ?? final);
          continue;
        }
        err(`● ${ev.name} ${ev.label} → ${ev.result.summary ?? (ev.result.isError ? 'error' : 'done')}\n`);
        if (ev.result.summary === 'declined') {
          failed = true;
          skipped.push(`${ev.name} ${ev.label}`);
          if (format === 'text')
            process.stderr.write(
              `quail: skipped ${ev.name} ${ev.label} — headless runs only change files or run commands with --auto\n`,
            );
        }
      } else if (ev.type === 'escalated') err(`▲ handing off to ${ev.to}: ${ev.reason}\n`);
      else if (ev.type === 'notice') err(`▲ ${ev.text}\n`);
    }
  } catch (e) {
    error = (e as Error).message;
    if (format === 'text') fail(error);
  }
  // In plan mode the plan is the result.
  const planCall = session.messages
    .flatMap((m) => m.tool_calls ?? [])
    .reverse()
    .find((c) => c.function.name === 'exit_plan');
  if (session.planMode && planCall) final = String((planCall.function.arguments as { plan?: string }).plan ?? final);
  if (format === 'text' && session.planMode && planCall) process.stdout.write(`${final}\n`);
  const result = {
    type: 'result',
    result: final,
    is_error: !!error || failed,
    error,
    skipped: skipped.length ? skipped : undefined,
    session_id: session.id,
    model: session.model,
    plan: session.plan.length ? session.plan : undefined,
    tool_calls: format === 'json' ? tools : undefined,
    usage: { prompt_tokens: promptTokens, output_tokens: outputTokens },
    duration_ms: Date.now() - started,
  };
  if (format === 'json') process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else if (format === 'stream-json') emit(result);
  if (error) process.exitCode = 1;
  else if (failed) process.exitCode = 2;
}

async function cmdCommand(config: Config, request: string, raw: boolean, cwd: string) {
  if (!request.trim()) fail('Usage: quail cmd <what you want to do>');
  try {
    const { command, explanation } = await suggestCommand(config, request, cwd);
    if (!command) fail('No command suggested.');
    if (raw) return process.stdout.write(command);
    console.log(`\n  ${chalk.hex(theme.cream)(command)}\n  ${chalk.hex(theme.faint)(explanation)}\n`);
  } catch (e) {
    fail((e as Error).message);
  }
}

function sessionsCommand(args: string[]) {
  const [action = 'list', ...rest] = args;
  const dim = chalk.hex(theme.faint);
  const ago = (ms: number) => {
    const d = (Date.now() - ms) / 86_400_000;
    return d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`;
  };
  store.repairTitles(stripContext);
  if (action === 'list' || /^\d+$/.test(action)) {
    const n = Number(/^\d+$/.test(action) ? action : (rest[0] ?? 20)) || 20;
    const rows =
      rest.length && !/^\d+$/.test(rest[0])
        ? store.searchSessions(rest.join(' '), n)
        : store.listSessions(undefined, n);
    if (!rows.length) return console.log(dim('  No sessions yet.'));
    const { count } = store.sessionStats();
    for (const r of rows)
      console.log(
        `  ${chalk.hex(theme.accent)(r.id.slice(0, 8))}  ${r.mode.padEnd(4)}  ${(r.title ?? 'untitled').slice(0, 60).padEnd(60)}  ${dim(`${ago(r.updated)} · ${tildify(r.cwd)}`)}`,
      );
    console.log(
      dim(
        `\n  ${rows.length} of ${count} · resume with quail -r <id> · quail sessions rm <id> · quail sessions prune <days>`,
      ),
    );
    return;
  }
  if (action === 'rm' || action === 'delete') {
    if (!rest.length) fail('Usage: quail sessions rm <id> [<id>…] (the first 8 characters are enough)');
    const n = store.deleteSessions(rest);
    return console.log(
      n ? `Deleted ${n} session${n === 1 ? '' : 's'}.` : 'No session matched (ids need at least 4 characters).',
    );
  }
  if (action === 'prune') {
    const days = Number(rest[0]);
    if (!Number.isFinite(days) || days < 1)
      fail('Usage: quail sessions prune <days> — deletes sessions not used for that many days');
    const n = store.pruneSessions(days);
    return console.log(`Deleted ${n} session${n === 1 ? '' : 's'} older than ${days} day${days === 1 ? '' : 's'}.`);
  }
  if (action === 'search') return sessionsCommand(['list', ...rest]);
  fail('Usage: quail sessions [list [n] | search <words> | rm <id…> | prune <days>]');
}

async function evalCommand(config: Config, modelsArg?: string, suiteArg?: string, suggestOnly = false) {
  const suggest = () => {
    const history = loadEvalHistory();
    if (!history.length)
      return console.log(chalk.hex(theme.faint)('\n  No eval results yet — run quail eval first.\n'));
    const runs = new Set(history.map((r) => r.at)).size;
    console.log(
      `\n${chalk.hex(theme.accent).bold('  Suggested models')} ${chalk.hex(theme.faint)(`(from ${runs} eval run${runs === 1 ? '' : 's'})`)}\n`,
    );
    console.log(
      suggestionReport(
        suggestModels(history, { code: config.models.code, chat: config.models.chat, ask: config.models.ask }),
      ) + '\n',
    );
  };
  if (suggestOnly) return suggest();
  let installed;
  try {
    installed = (await listModels(config.host)).map((m) => m.name);
  } catch (e) {
    fail((e as Error).message);
  }
  const models = modelsArg
    ? modelsArg
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
    : [...new Set([config.models.ask, config.models.chat, config.models.code])];
  const missing = models.filter((m) => !installed.includes(m) && !remoteModel(m));
  if (missing.length) fail(`Not installed: ${missing.join(', ')}`);
  // Isolated database: evals never touch your real memories or todos.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'quail-evaldb-')), 'eval.db');
  const suites = suiteArg?.split(',').map((s) => s.trim());
  console.log(
    chalk.hex(theme.faint)(
      `\n  ${models.length} model(s) · suites: ${suites?.join(', ') ?? 'all'} · tasks run one at a time`,
    ),
  );
  const results = await runEval(config, models, suites, (s) => console.log(s));
  console.log('\n' + summarize(results));
  console.log(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}`));
  suggest();
}

async function setupCommand(config: Config, what?: string, remove = false) {
  if (what && what !== 'search') {
    const { setupProvider } = await import('./setupprovider');
    process.exitCode = await setupProvider(what, remove);
    return;
  }
  if (what !== 'search') fail('Usage: quail setup search | quail setup openrouter|nvidia [--remove]');
  const current = searchProvider(config);
  const md = `**Web search for quail** — used by \`web_search\` and answer grounding (\`/web\`).

Current provider: ${current ? `**${current}** ✓` : '_none_'}

With no setup, quail searches **DuckDuckGo** (no key needed). For better or more reliable results, pick one:

1. **Ollama web search** — create a key at https://ollama.com/settings/keys, then add to your shell rc:
   \`export OLLAMA_API_KEY=...\`
2. **Brave Search API** (free tier) — https://api-dashboard.search.brave.com, then:
   \`export BRAVE_API_KEY=...\`
3. **Firecrawl** — create a key at https://www.firecrawl.dev/app/api-keys, then:
   \`export FIRECRAWL_API_KEY=...\` (and \`provider = "firecrawl"\` under \`[web]\` to prefer it)
4. **SearXNG** (self-hosted, fully private, no key) — needs Docker:
   \`docker run -d --name searxng -p 8080:8080 -e SEARXNG_SETTINGS_PATH=/etc/searxng/settings.yml searxng/searxng\`
   enable the JSON format (\`search.formats: [html, json]\` in settings.yml), then in \`${configPath()}\`:
   \`[web]\` \`searxngUrl = "http://localhost:8080"\`

Then run \`quail setup search\` again to test it.`;
  console.log('\n' + renderMarkdown(md) + '\n');
  if (current) {
    const { search } = await import('./tools/web');
    try {
      const hits = await search(config, 'ollama local llm', 3, AbortSignal.timeout(20000));
      console.log(chalk.hex(theme.ok)(`  ✓ ${current} works — ${hits.length} results (“${hits[0]?.title ?? ''}”)\n`));
    } catch (e) {
      console.log(chalk.hex(theme.err)(`  ✗ ${current} failed: ${(e as Error).message}\n`));
    }
  }
}

/** `quail models openrouter|nvidia [search]`: a hosted catalog (tool callers first), with context and price. */
async function catalogModelsCommand(
  config: Config,
  provider: 'openrouter' | 'nvidia',
  search: string,
  refresh: boolean,
) {
  const label = provider === 'nvidia' ? 'NVIDIA NIM' : 'OpenRouter';
  const all: { id: string; name: string; tools: boolean | undefined; hint: string }[] = await (provider === 'nvidia'
    ? import('./llm/nvidia').then(async ({ nvidiaModels, modelHint, sortForPicker }) =>
        sortForPicker(await nvidiaModels({ refresh })).map((m) => ({ ...m, name: m.id, hint: modelHint(m) })),
      )
    : import('./llm/openrouter').then(async ({ openRouterModels, modelHint, sortForPicker }) =>
        sortForPicker(await openRouterModels({ refresh })).map((m) => ({ ...m, hint: modelHint(m) })),
      )
  ).catch((e: Error) => fail(e.message));
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all.filter((m) => words.every((w) => `${m.id} ${m.name}`.toLowerCase().includes(w)));
  const r = remoteModel(`${provider}/x`);
  const roles = new Map<string, string[]>();
  for (const [role, name] of Object.entries(config.models)) roles.set(name, [...(roles.get(name) ?? []), role]);
  const tools = all.filter((m) => m.tools).length;
  console.log(
    `\n  ${chalk.hex(theme.cream).bold(label)}  ${r?.apiKey ? chalk.hex(theme.ok)('✓ connected') : chalk.hex(theme.warn)(`not connected — quail setup ${provider}`)}  ${chalk.hex(theme.faint)(`${hits.length} of ${all.length} models${search ? ` matching “${search}”` : ''} · ${tools} known to call tools (needed for code mode)`)}\n`,
  );
  const w = Math.min(60, Math.max(20, ...hits.slice(0, 200).map((m) => m.id.length + provider.length + 1)));
  for (const m of hits.slice(0, 200)) {
    const name = `${provider}/${m.id}`;
    const role = roles.get(name);
    console.log(
      `  ${chalk.hex(role ? theme.accent : theme.text)(name.padEnd(w))}  ${chalk.hex(theme.faint)(m.hint)}${role ? '  ' + chalk.hex(theme.accent2)(role.join(', ')) : ''}`,
    );
  }
  if (hits.length > 200)
    console.log(
      chalk.hex(theme.faint)(`\n  … ${hits.length - 200} more — narrow it: quail models ${provider} <words>`),
    );
  console.log(
    chalk.hex(theme.faint)(
      `\n  Use one: /model in quail (type to filter), -m ${provider}/<id>, or [models] code = "${provider}/<id>" in the config.\n`,
    ),
  );
}

async function modelsCommand(config: Config) {
  let models;
  try {
    models = await listModels(config.host);
  } catch (e) {
    fail((e as Error).message);
  }
  const roles = new Map<string, string[]>();
  for (const [role, name] of Object.entries(config.models)) roles.set(name, [...(roles.get(name) ?? []), role]);
  const w = Math.max(...models.map((m) => m.name.length), 10);
  console.log();
  for (const m of models.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = roles.get(m.name);
    console.log(
      `  ${chalk.hex(r ? theme.accent : theme.text)(m.name.padEnd(w))}  ${chalk.hex(theme.muted)(`${(m.size / 1e9).toFixed(1).padStart(5)} GB`)}  ${chalk.hex(
        theme.faint,
      )(
        [m.params, m.quant].filter(Boolean).join(' · ').padEnd(16),
      )}${r ? chalk.hex(theme.accent2)(r.join(', ')) : ''}${fitHint(m.size) ? chalk.hex(modelFit(m.size) === 'too-big' ? theme.warn : theme.faint)(`  ${fitHint(m.size)}`) : ''}`,
    );
  }
  for (const p of listProviders()) {
    const status = p.ready ? chalk.hex(theme.ok)('✓ key set') : chalk.hex(theme.faint)(`no key — ${p.keyHint}`);
    console.log(`\n  ${chalk.hex(theme.cream).bold(p.name)}  ${status}`);
    const used = [...roles.keys()].filter((n) => n.startsWith(`${p.name}/`) && !p.models.includes(n));
    for (const m of [...p.models, ...used]) {
      const r = roles.get(m);
      console.log(
        `    ${chalk.hex(r ? theme.accent : p.ready ? theme.text : theme.faint)(m)}${r ? '  ' + chalk.hex(theme.accent2)(r.join(', ')) : ''}`,
      );
    }
  }
  const missing = [...roles.keys()].filter((n) => n && !remoteModel(n) && !models.some((m) => m.name === n));
  if (missing.length) console.log(chalk.hex(theme.warn)(`\n  ▲ configured but not installed: ${missing.join(', ')}`));
  console.log(chalk.hex(theme.faint)(`\n  change defaults in ${configPath()}\n`));
}

function memoryCommand(args: string[]) {
  const [action = 'list', ...rest] = args;
  if (action === 'add') {
    const text = rest.join(' ').trim();
    if (!text) fail('Usage: quail memory add <fact>');
    console.log(`Saved #${store.addMemory(text)}`);
  } else if (action === 'rm' || action === 'forget') {
    const id = Number(rest[0]?.replace('#', ''));
    console.log(store.deleteMemory(id) ? `Forgot #${id}` : `No memory #${rest[0]}`);
  } else {
    const mems = store.allMemories();
    console.log(
      '\n' +
        renderMarkdown(mems.length ? mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n') : '_No memories yet._') +
        '\n',
    );
  }
}

main().catch((e) => fail((e as Error)?.stack ?? String(e)));
