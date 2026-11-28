import chalk from 'chalk';
import pkg from '../package.json';
import type { Session } from './agent/session';
import { parseCliArgs } from './cli/args';
import { commandFor, mistypedCommand } from './cli/commands';
import { fail } from './cli/fail';
import { HELP } from './cli/help';
import { startMcpServers } from './cli/mcp';
import { type Config, DEFAULTS, loadConfig, type Mode, routeModel } from './config';
import { type OutputFormat, runHeadless } from './headless';
import { runInteractive } from './interactive';
import { listModels, OllamaUnavailable } from './llm/client';
import { remoteModel } from './llm/providers';
import { killAllLsp } from './lsp';
import { stopMcp } from './mcp';
import { createSession } from './modes';
import { shutdown } from './shutdown';
import { chooseFrontEnd } from './startup';
import * as store from './store/db';
import { briefingPrompt } from './today';
import { killAllJobs } from './tools/shell';
import { setLinks } from './ui/links';
import { setAccent, theme } from './ui/theme';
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
  return runInteractive(session, {
    config,
    prompt,
    interactive: mode !== 'ask' && !today,
    inline: !!values.inline,
    worktree,
    onSession: (s) => {
      current = s;
    },
  });
}

main().catch((e) => fail((e as Error)?.stack ?? String(e)));
