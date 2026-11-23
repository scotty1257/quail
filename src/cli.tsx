import { parseArgs } from 'node:util';
import { render } from 'ink';
import chalk from 'chalk';
import pkg from '../package.json';
import { CONFIG_PATH, ensureConfigFile, loadConfig, type Config, type Mode } from './config';
import { keepAlive } from './config';
import { listModels, loadedModels, OllamaUnavailable, warmup } from './llm/client';
import type { Session } from './agent/session';
import { runEval, saveResults, summarize } from './eval';
import { backfillEmbeddings } from './memory';
import { shellInit, suggestCommand } from './shellcmd';
import { briefingPrompt } from './today';
import { searchProvider } from './tools/web';
import { createSession } from './modes';
import * as store from './store/db';
import { App } from './ui/app';
import { renderMarkdown } from './ui/markdown';
import { setAccent, theme } from './ui/theme';

const HELP = `
${chalk.hex(theme.accent).bold('quail')} ${chalk.hex(theme.faint)(`v${pkg.version}`)} — a terminal harness for local LLMs

${chalk.bold('Usage')}
  quail [prompt]                 chat with your assistant (memory, notes, todos, web)
  quail code [prompt]            coding agent in the current directory
  quail ask <question>           one-shot answer; pipe input in: ${chalk.dim('git diff | quail ask "review this"')}
  quail today                    morning briefing: calendar, reminders, todos, weather
  quail cmd <what you want>      suggest a shell command (see: quail shell-init)
  quail eval [--models a,b]      benchmark models on quail's own tasks (--suite code,assistant,ask)
  quail models                   list local models and quail's defaults
  quail memory [list|add|rm]     manage long-term memory
  quail config                   create/show the config file
  quail setup search             set up web search for grounding
  quail shell-init [zsh|bash]    print the "?? <request>" shell widget (add to your rc file)

${chalk.bold('Options')}
  -m, --model <name>             use a specific model
  -c, --continue                 continue the latest session here
  -r, --resume <id>              resume a session by id
  -p, --print <prompt>           run one turn headless and print the answer (scripts, cron, hooks)
      --auto                     code mode: approve edits & commands automatically
      --think / --no-think       toggle model thinking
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
  let models;
  try {
    models = await listModels(config.host);
  } catch (e) {
    fail(e instanceof OllamaUnavailable ? e.message : `Ollama error: ${(e as Error).message}`);
  }
  const names = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
  if (!names.has(model) && !names.has(`${model}:latest`)) {
    fail(
      `Model ${chalk.bold(model)} isn't installed. Pull it with ${chalk.bold(`ollama pull ${model}`)}, or pick one with -m:\n` +
        models.map((m) => `    ${m.name}`).join('\n'),
    );
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: 'string', short: 'm' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      auto: { type: 'boolean' },
      think: { type: 'boolean' },
      'no-think': { type: 'boolean' },
      print: { type: 'string', short: 'p' },
      models: { type: 'string' },
      suite: { type: 'string' },
      raw: { type: 'boolean' },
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
    fail((e as Error).message);
  }
  setAccent(config.theme.accent, config.theme.accent2);

  const sub = positionals[0];
  const cwd = process.cwd();

  switch (sub) {
    case 'models':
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
      return evalCommand(config, values.models, values.suite);
    case 'setup':
      return setupCommand(config, positionals[1]);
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

  // Build or resume the session.
  let resumed: ReturnType<typeof store.loadSession>;
  if (values.resume) resumed = store.loadSession(values.resume) ?? fail(`No session matching ${values.resume}`);
  else if (values.continue) resumed = store.latestSession(mode, cwd);

  const model = values.model ?? resumed?.model ?? config.models[mode];
  await checkModel(config, model);

  const session = createSession({ config, mode, cwd, model, id: resumed?.id, messages: resumed?.messages, title: resumed?.title });
  if (values.think) session.think = true;
  if (values['no-think']) session.think = false;
  if (values.auto) session.auto = true;
  if (today) {
    session.grounding = 'off';
    prompt = await briefingPrompt(config);
  }

  // Headless: -p, or ask mode writing to a pipe.
  if (values.print !== undefined || (mode === 'ask' && !process.stdout.isTTY)) {
    if (!prompt) fail('Nothing to do: pass a prompt to -p');
    return headless(session, prompt);
  }

  void backfillEmbeddings(config).catch(() => {});
  const interactive = mode !== 'ask' && !today;
  let warm: Promise<void> | undefined;
  if (config.warmup && interactive) {
    warm = loadedModels(config.host).then((loaded) => (loaded.includes(session.model) ? undefined : warmup(config.host, session.model, keepAlive(config, session.model))));
  }
  // Ink writes its kitty-keyboard query (ESC[?u) from its constructor, before its own
  // effect turns on raw mode. A fast terminal replies (ESC[?0u) while the tty is still
  // cooked, and the kernel echoes it as "^[[?0u". Going raw first suppresses the echo;
  // Ink still reads and consumes the reply, and restores the mode on unmount.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const { waitUntilExit } = render(
    <App session={session} version={pkg.version} initialPrompt={prompt || undefined} oneShot={!interactive} showBanner={interactive} warm={warm} />,
    {
      exitOnCtrlC: false,
      kittyKeyboard: { mode: 'auto', flags: ['disambiguateEscapeCodes'] },
    },
  );
  await waitUntilExit();
  session.save();
  if (interactive && session.messages.length)
    process.stdout.write(chalk.hex(theme.faint)(`\n  resume with: quail${mode === 'chat' ? '' : ` ${mode}`} -r ${session.id.slice(0, 8)}\n\n`));
}

/** Run one turn without the UI. The answer goes to stdout; tool activity goes to stderr. */
async function headless(session: Session, prompt: string) {
  const ac = new AbortController();
  process.on('SIGINT', () => ac.abort());
  const err = (s: string) => process.stderr.isTTY && process.stderr.write(chalk.hex(theme.faint)(s));
  let failed = false;
  let lastText = '';
  try {
    for await (const ev of session.run(prompt, {
      signal: ac.signal,
      // Headless can't ask: auto mode approves (except dangerous calls); otherwise only safe tools run.
      approve: async (r) => (session.auto && !r.reason ? 'yes' : 'no'),
    })) {
      if (ev.type === 'text') {
        process.stdout.write(ev.text);
        lastText += ev.text;
      } else if (ev.type === 'assistant') {
        if (lastText && !lastText.endsWith('\n')) process.stdout.write('\n');
        lastText = '';
      } else if (ev.type === 'tool_end' && !ev.result.hidden) {
        err(`● ${ev.name} ${ev.label} → ${ev.result.summary ?? (ev.result.isError ? 'error' : 'done')}\n`);
        if (ev.result.summary === 'declined') {
          failed = true;
          process.stderr.write(`quail: skipped ${ev.name} ${ev.label} — headless runs only change files or run commands with --auto\n`);
        }
      } else if (ev.type === 'escalated') err(`▲ handing off to ${ev.to}: ${ev.reason}\n`);
      else if (ev.type === 'notice') err(`▲ ${ev.text}\n`);
    }
  } catch (e) {
    fail((e as Error).message);
  }
  if (failed) process.exitCode = 2;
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

async function evalCommand(config: Config, modelsArg?: string, suiteArg?: string) {
  let installed;
  try {
    installed = (await listModels(config.host)).map((m) => m.name);
  } catch (e) {
    fail((e as Error).message);
  }
  const models = modelsArg
    ? modelsArg.split(',').map((m) => m.trim()).filter(Boolean)
    : [...new Set([config.models.ask, config.models.chat, config.models.code])];
  const missing = models.filter((m) => !installed.includes(m));
  if (missing.length) fail(`Not installed: ${missing.join(', ')}`);
  // Isolated database: evals never touch your real memories or todos.
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'quail-evaldb-')), 'eval.db');
  const suites = suiteArg?.split(',').map((s) => s.trim());
  console.log(chalk.hex(theme.faint)(`\n  ${models.length} model(s) · suites: ${suites?.join(', ') ?? 'all'} · tasks run one at a time`));
  const results = await runEval(config, models, suites, (s) => console.log(s));
  console.log('\n' + summarize(results));
  console.log(chalk.hex(theme.faint)(`\n  saved ${saveResults(results)}\n`));
}

async function setupCommand(config: Config, what?: string) {
  if (what !== 'search') fail('Usage: quail setup search');
  const current = searchProvider(config);
  const md = `**Web search for quail** — used by \`web_search\` and answer grounding (\`/web\`).

Current provider: ${current ? `**${current}** ✓` : '_none_'}

With no setup, quail searches **DuckDuckGo** (no key needed). For better or more reliable results, pick one:

1. **Ollama web search** — create a key at https://ollama.com/settings/keys, then add to your shell rc:
   \`export OLLAMA_API_KEY=...\`
2. **Brave Search API** (free tier) — https://api-dashboard.search.brave.com, then:
   \`export BRAVE_API_KEY=...\`
3. **SearXNG** (self-hosted, fully private, no key) — needs Docker:
   \`docker run -d --name searxng -p 8080:8080 -e SEARXNG_SETTINGS_PATH=/etc/searxng/settings.yml searxng/searxng\`
   enable the JSON format (\`search.formats: [html, json]\` in settings.yml), then in \`${CONFIG_PATH}\`:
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
      `  ${chalk.hex(r ? theme.accent : theme.text)(m.name.padEnd(w))}  ${chalk.hex(theme.muted)(`${(m.size / 1e9).toFixed(1).padStart(5)} GB`)}  ${chalk.hex(theme.faint)(
        [m.params, m.quant].filter(Boolean).join(' · ').padEnd(16),
      )}${r ? chalk.hex(theme.accent2)(r.join(', ')) : ''}`,
    );
  }
  const missing = [...roles.keys()].filter((n) => !models.some((m) => m.name === n));
  if (missing.length) console.log(chalk.hex(theme.warn)(`\n  ▲ configured but not installed: ${missing.join(', ')}`));
  console.log(chalk.hex(theme.faint)(`\n  change defaults in ${CONFIG_PATH}\n`));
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
