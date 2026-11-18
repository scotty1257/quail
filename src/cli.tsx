import { parseArgs } from 'node:util';
import { render } from 'ink';
import chalk from 'chalk';
import pkg from '../package.json';
import { CONFIG_PATH, ensureConfigFile, loadConfig, type Config, type Mode } from './config';
import { listModels, OllamaUnavailable } from './llm/client';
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
  quail models                   list local models and quail's defaults
  quail memory [list|add|rm]     manage long-term memory
  quail config                   create/show the config file

${chalk.bold('Options')}
  -m, --model <name>             use a specific model
  -c, --continue                 continue the latest session here
  -r, --resume <id>              resume a session by id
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
  }

  const mode: Mode = sub === 'code' ? 'code' : sub === 'ask' ? 'ask' : 'chat';
  const rest = sub === 'code' || sub === 'ask' || sub === 'chat' ? positionals.slice(1) : positionals;
  let prompt = rest.join(' ').trim();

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

  // Non-interactive ask: stream plain text so it composes with pipes.
  if (mode === 'ask' && !process.stdout.isTTY) {
    const ac = new AbortController();
    process.on('SIGINT', () => ac.abort());
    try {
      for await (const ev of session.run(prompt, { signal: ac.signal, approve: async () => 'no' })) {
        if (ev.type === 'text') process.stdout.write(ev.text);
      }
      process.stdout.write('\n');
    } catch (e) {
      fail((e as Error).message);
    }
    return;
  }

  const interactive = mode !== 'ask';
  const { waitUntilExit } = render(
    <App session={session} version={pkg.version} initialPrompt={prompt || undefined} oneShot={mode === 'ask'} showBanner={interactive} />,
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
