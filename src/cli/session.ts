import chalk from 'chalk';
import type { Session } from '../agent/session';
import { type Config, isMode, type Mode, routeModel } from '../config';
import { flagProblem } from '../config/rules';
import { createWorktree, finishWorktree, type Worktree } from '../git/worktree';
import { savedConversation } from '../interaction/lifecycle';
import { listModels, OllamaUnavailable } from '../llm/client';
import { missingKey, remoteModel } from '../llm/providers';
import { onLevel, thinkOf } from '../llm/thinklevels';
import { killAllLsp } from '../lsp';
import { stopMcp } from '../mcp';
import { managedLocal } from '../models/llamastart';
import { createSession } from '../modes';
import { insideGitWorkTree } from '../repo/project';
import { sandboxRootProblem } from '../sandbox';
import { shutdown } from '../shutdown';
import { chooseFrontEnd, continueMode, nothingToContinue, startMode } from '../startup';
import * as store from '../store/db';
import { theme } from '../style';
import { briefingPrompt } from '../today';
import { killAllJobs } from '../tools/shell';
import { closeSpeech } from '../voice/tts';
import type { CliArgs } from './args';
import { commandLineDraft, nothingToSend } from './draft';
import { fail } from './fail';
import { type OutputFormat, runHeadless } from './headless';
import { offerTrust, runInteractive } from './interactive';
import { startMcpServers } from './mcp';
import { note, redraw } from './print';
import { PIPE_WAIT_MS, pipedMessage } from './stdin';

/**
 * The saved session `--resume <id>` names, by its id or the start of it. Stops quail with a sentence when none
 * matches, and with the store's sentence when its saved messages are damaged: it is not opened, in part or repaired.
 */
export function sessionToResume(id: string): store.LoadedSession {
  try {
    return store.loadSession(id) ?? fail(`No session matching ${id}`);
  } catch (e) {
    if (e instanceof store.DamagedSession) fail(e.message);
    throw e;
  }
}

/**
 * The session `-c` carries on with: the newest saved in `cwd`, in `mode` when one was named, or undefined when
 * there is none. When that one's saved messages are damaged quail stops with the store's message, which names the
 * conversation `-c` found. It never carries on with an older conversation in its place: the owner would be answered
 * in a conversation they did not mean, with nothing to say so.
 */
export function sessionToContinue(mode: Mode | undefined, cwd: string): store.LoadedSession | undefined {
  try {
    return store.latestSession(mode, cwd);
  } catch (e) {
    if (e instanceof store.DamagedSession) fail(e.message);
    throw e;
  }
}

/** Someone who denies a thing counts on it, so quail doesn't run without the rule. A lost --allow only asks more. */
function refuseUselessDeny(config: Config, rules: string[] | undefined): void {
  const problem = flagProblem('--deny', rules, config);
  if (problem) fail(problem);
}

/**
 * `quail [prompt]`, `quail chat|code|ask|today …` and `-p`: everything that runs a session. Works out the mode and
 * prompt, checks the flags, picks the front end, builds or resumes the session, and hands it to the headless or
 * the interactive front end.
 */
export async function sessionCommand(config: Config, { sub, positionals, values, worktreeName }: CliArgs) {
  refuseUselessDeny(config, values.deny);
  const startedIn = process.cwd();
  let cwd = startedIn;
  const today = sub === 'today';
  const modeFor = (savedMode?: string) =>
    startMode({
      sub,
      print: values.print !== undefined,
      terminal: !!process.stdin.isTTY && !!process.stdout.isTTY,
      insideGitRepo: () => insideGitWorkTree(cwd),
      atHome: () => !!sandboxRootProblem(cwd),
      savedMode,
    });
  // `--resume <id>` is found now, so its saved mode decides the checks below; `-c` is looked up in the worktree.
  let resumed: store.LoadedSession | undefined;
  if (values.resume) resumed = sessionToResume(values.resume);
  let { mode, fromRepo } = modeFor(resumed?.mode);
  const rest = isMode(sub) || today ? positionals.slice(1) : positionals;
  const typed = (values.print ?? rest.join(' ')).trim();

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
    prompt: typed,
    stdinTTY: !!process.stdin.isTTY,
    stdoutTTY: !!process.stdout.isTTY,
  });
  if (frontEnd.kind === 'error') fail(frontEnd.message);
  const headlessRun = frontEnd.kind === 'headless';
  if (values['output-format'] && !headlessRun)
    fail(`--output-format is for headless runs: ${today ? 'send the output to a file or a pipe' : 'add -p "…"'}`);
  // Kept apart from what the owner typed: only the typed words are read for @mentions. `quail today` takes neither.
  const piped =
    mode === 'ask' || (headlessRun && !today) ? await pipedMessage(mode === 'ask' ? undefined : PIPE_WAIT_MS) : '';
  if (mode === 'ask' && !typed && !piped) fail('Nothing to ask. Usage: quail ask "your question"');

  // From here on every way out (quitting, a signal, a crash) runs the same steps once; see src/shutdown.ts.
  // Headless runs handle SIGINT themselves: the first one stops the turn and still prints the result.
  shutdown.install(process, headlessRun ? ['SIGTERM', 'SIGHUP'] : undefined);
  let current: Session | undefined;
  shutdown.onShutdown(() => current?.saveAtExit());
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
    shutdown.onShutdown(() => note(chalk.hex(theme.faint)(`  ${finishWorktree(w).message}`)));
  }
  shutdown.onShutdown(store.closeDb);
  shutdown.onShutdown(closeSpeech);

  // Build or resume the session. Plain `quail -c` continues the newest conversation here in any mode, in its mode.
  let newInstead: string | undefined;
  if (!resumed && values.continue) {
    resumed = sessionToContinue(continueMode(sub), cwd);
    // A new worktree holds none yet, so it takes over the last code conversation of the project it was made from.
    if (!resumed && worktree) resumed = sessionToContinue('code', startedIn);
    if (!resumed) newInstead = nothingToContinue(worktree ? 'code' : continueMode(sub));
    if (resumed) ({ mode, fromRepo } = modeFor(resumed.mode));
    if (values.plan && mode !== 'code')
      fail(`--plan is for code mode, and that session is in ${mode} mode: quail code -c --plan`);
  }

  const model = routeModel(config, values.model ?? resumed?.model ?? config.models[mode]);
  if (config.profile) await (await import('./profilerun')).enforceProfile(config);
  await checkModel(config, model);
  await startMcpServers(config, !headlessRun && mode !== 'ask' && !today);
  // Again: only now is it known what the servers' tools take.
  refuseUselessDeny(config, values.deny);
  // Before the session is built, so trusting here loads project instructions and agents in this session.
  const trustedNotice = await offerTrust(config, cwd, { frontEnd: frontEnd.kind, mode, today });

  const session = createSession({
    config,
    mode,
    cwd,
    model,
    ...savedConversation(resumed),
    savedIn: worktree && resumed?.cwd === startedIn ? startedIn : undefined,
    rules: { allow: values.allow ?? [], deny: values.deny ?? [] },
    drawsCards: !headlessRun,
  });
  if (values.think) session.think = thinkOf(onLevel(config, session.model, mode));
  if (values['no-think']) session.think = false;
  if (values.auto) session.auto = true;
  if (values.plan) session.planMode = true;
  if (worktree) session.worktree = { path: worktree.path, branch: worktree.branch };
  current = session;
  let briefing: string | undefined;
  if (today) {
    // Its answer comes from the data it gathers: no search before it, though the model may still make one.
    if (session.grounding === 'always') session.grounding = 'auto';
    briefing = await briefingPrompt(config);
  }
  const message = commandLineDraft({ typed, piped, briefing });

  // Headless: -p, ask mode writing to a pipe, or no terminal to draw on.
  if (headlessRun) return runHeadless(session, message, format as OutputFormat, newInstead);
  return runInteractive(session, {
    config,
    prompt: nothingToSend(message) ? undefined : message,
    interactive: mode !== 'ask' && !today,
    inline: !!values.inline,
    worktree,
    codeFromRepo: fromRepo,
    trustedNotice,
    nothingToContinue: newInstead,
    onSession: (s) => {
      current = s;
    },
  });
}

/**
 * Make sure the model can run before the session starts: a `local/…` one needs quail's llama-server (started if it's
 * down and `[local] start` allows) and the model in its folder; a hosted one needs its key; an Ollama one needs the
 * server (started if it's down and config startOllama allows) and the model installed (offered as a pull at a
 * terminal).
 */
export async function checkModel(config: Config, model: string) {
  const local = managedLocal(config, model);
  if (local?.start) {
    const { ensureLlamaServer } = await import('../models/llamastart');
    const log = (s: string) => note(chalk.hex(theme.faint)(`  ${s}`));
    await ensureLlamaServer(local, { log }).catch((e: Error) => fail(e.message));
    const { listLocalModels, missingLocalModel } = await import('../models/local');
    const missing = missingLocalModel(model.slice('local/'.length), await listLocalModels(config), local.models);
    if (missing) fail(missing);
    return;
  }
  const remote = remoteModel(model);
  const { prepareModelServer } = await import('../models/providerstart');
  try {
    for await (const line of prepareModelServer(config, model)) note(chalk.hex(theme.faint)(`  ${line}`));
  } catch (e) {
    fail((e as Error).message);
  }
  if (remote) {
    if (missingKey(remote)) fail(`No API key for ${remote.provider}. Set it with ${chalk.bold(remote.keyHint)}`);
    return;
  }
  let models;
  try {
    models = await listModels(config.host);
  } catch (e) {
    // Not running: start it, as you would have (local servers only; config startOllama = false turns this off).
    const { startOllama } = await import('../models/ollamastart');
    const log = (s: string) => note(chalk.hex(theme.faint)(`  ${s}`));
    if (e instanceof OllamaUnavailable && config.startOllama && (await startOllama(config.host, { log })))
      models = await listModels(config.host);
    else fail(e instanceof OllamaUnavailable ? e.message : `Ollama error: ${(e as Error).message}`);
  }
  const names = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
  if (!names.has(model) && !names.has(`${model}:latest`)) {
    // At a terminal, offer to pull it rather than stopping.
    if (process.stdin.isTTY && process.stderr.isTTY) {
      const { confirm, pullModel } = await import('../models/ollamastart');
      if (await confirm(`Model ${chalk.bold(model)} isn't installed. Pull it now?`)) {
        try {
          await pullModel(config.host, model, (line) => redraw(`  ${chalk.hex(theme.accent)(line)}`));
          redraw(`  ${chalk.hex(theme.ok)('✓')} ${model} is ready\n`);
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
