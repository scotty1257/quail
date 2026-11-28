import chalk from 'chalk';
import { render } from 'ink';
import pkg from '../package.json';
import type { Session } from './agent/session';
import { parseCliArgs } from './cli/args';
import { commandFor, mistypedCommand } from './cli/commands';
import { fail } from './cli/fail';
import { HELP } from './cli/help';
import { startMcpServers } from './cli/mcp';
import { type Config, DEFAULTS, keepAlive, loadConfig, type Mode, requestCtx, routeModel } from './config';
import { type OutputFormat, runHeadless } from './headless';
import { listModels, loadedModels, OllamaUnavailable, warmup } from './llm/client';
import { remoteModel } from './llm/providers';
import { killAllLsp } from './lsp';
import { stopMcp } from './mcp';
import { backfillEmbeddings } from './memory';
import { createSession } from './modes';
import { shutdown } from './shutdown';
import { chooseFrontEnd } from './startup';
import * as store from './store/db';
import { briefingPrompt } from './today';
import { killAllJobs } from './tools/shell';
import { App } from './ui/app';
import { setLinks } from './ui/links';
import { captureMouse, setMouseReporting } from './ui/mouse';
import { applyLightPalette, setAccent, theme } from './ui/theme';
import { createWorktree, finishWorktree, type Worktree } from './worktree';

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

async function main() {
  const argv = process.argv.slice(2);
  const args = parseCliArgs(argv);
  const { values, positionals, worktreeName } = args;
  if (values.version) return console.log(pkg.version);
  if (values.help) return console.log(HELP);
  const meant = mistypedCommand(argv);
  if (meant)
    fail(
      `Unknown command ${chalk.bold(argv[0])}. Did you mean ${chalk.bold(`quail ${meant}`)}? To send it as a chat message, run ${chalk.bold(`quail chat ${argv[0]}`)}`,
    );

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

  const command = commandFor(sub);
  if (command) return command(config, args);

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
  if (headlessRun) return runHeadless(session, prompt, format as OutputFormat);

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

main().catch((e) => fail((e as Error)?.stack ?? String(e)));
