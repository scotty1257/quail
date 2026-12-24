import { CONFIG_FIELDS } from './config/fields';
import { DEFAULT_PROVIDERS, keyVariable, type Provider, providerNamed, type RemoteModel } from './llm/providers';
import { type Surface, surface } from './util/surface';

/*
 * What quail tells its owner to do next, in words that work where they are read. A terminal has the `quail` command.
 * The desktop app and quail web don't, so there the advice names a page, a setting, config.toml, the terminal beside a
 * conversation (the app) or a secret on the server (quail web).
 *
 * A message takes its words once, when it is made. The model reads some of them again with every later request, and an
 * old message that changed would cost the whole cached prefix after it.
 */

/** config.toml in the app, for a key Settings has no field for: its Engine section opens the file. */
export const CONFIG_FILE = 'config.toml (Settings ▸ Engine)';

/** config.toml for quail web, whose Settings can't open it, nor change what the machine runs (OPERATOR_ONLY). */
export const SERVER_CONFIG_FILE = 'config.toml on the server';

/** What makes a change count that the engine reads only as it starts. */
export const RESTART = { app: 'quit and reopen Quail', web: 'restart Quail' };

/** Why a model server at such an address is never asked (holdsSignIn). */
const NO_SIGN_IN = "Quail can't use an address with a user name or password in it.";

/** The app's own terminal, which opens beside a conversation and not on Health. */
export const TERMINAL_PANE = "a conversation's terminal (View ▸ Terminal)";

/** A command to type, with where. */
export const inTerminalPane = (command: string) => `\`${command}\` in ${TERMINAL_PANE}`;

/** A command to type, with where: beside a conversation in the app, in a shell on the machine that runs quail web. */
export const inShell = (command: string, at: 'app' | 'web') =>
  at === 'app' ? inTerminalPane(command) : `\`${command}\` on the server`;

/** A key variable to set on the server: Fly keeps it as a secret and restarts quail with it. */
const asServerSecret = (key: string) => `${key} on the server with \`fly secrets set ${key}=…\``;

/** Advice that is the same whatever it is about, by surface. */
export const WORDS = {
  searchOff: {
    terminal:
      'Set TINYFISH_API_KEY, OLLAMA_API_KEY, BRAVE_API_KEY or FIRECRAWL_API_KEY, or web.searxngUrl in the quail config.',
    app: `Set TINYFISH_API_KEY, OLLAMA_API_KEY, BRAVE_API_KEY or FIRECRAWL_API_KEY in Settings ▸ Keys, or web.searxngUrl in ${CONFIG_FILE}.`,
    web: `Set TINYFISH_API_KEY, OLLAMA_API_KEY, BRAVE_API_KEY or FIRECRAWL_API_KEY on the server with \`fly secrets set\`, or web.searxngUrl in ${SERVER_CONFIG_FILE}.`,
  },
  searchSetup: {
    terminal: 'run `quail setup search`',
    app: 'set TINYFISH_API_KEY in Settings ▸ Keys',
    web: `set ${asServerSecret('TINYFISH_API_KEY')}`,
  },
  searchLimited: {
    terminal: 'Try again shortly, or run `quail setup search` to configure another provider.',
    app: 'Try again shortly, or set TINYFISH_API_KEY in Settings ▸ Keys to search with TinyFish.',
    web: `Try again shortly, or set ${asServerSecret('TINYFISH_API_KEY')} to search with TinyFish.`,
  },
  tinyfishKey: {
    terminal: 'check TINYFISH_API_KEY, or run quail setup tinyfish',
    app: 'set a working TINYFISH_API_KEY in Settings ▸ Keys',
    web: `set a working ${asServerSecret('TINYFISH_API_KEY')}`,
  },
  imageKey: {
    terminal: 'Set OPENROUTER_API_KEY, or run `quail setup openrouter`, then ask again.',
    app: 'Set OPENROUTER_API_KEY in Settings ▸ Keys, then ask again.',
    web: `Set ${asServerSecret('OPENROUTER_API_KEY')}, then ask again.`,
  },
  ollamaDown: {
    terminal: 'Start it with `ollama serve` (or open the Ollama app).',
    app: 'Open the Ollama app, or choose another model with /model.',
    web: `Check host in ${SERVER_CONFIG_FILE}, or choose another model with /model.`,
  },
  ollamaSignIn: {
    terminal: `${NO_SIGN_IN} Take that out of \`host\` in config.toml, or OLLAMA_HOST, then restart quail.`,
    app: `${NO_SIGN_IN} Take that out of host in ${CONFIG_FILE}, then ${RESTART.app}.`,
    web: `${NO_SIGN_IN} Take that out of host in ${SERVER_CONFIG_FILE}, then ${RESTART.web}.`,
  },
  ollamaModel: {
    terminal: 'try `ollama pull <model>` or /model.',
    app: `run ${inTerminalPane('ollama pull <model>')}, or choose another with /model.`,
    web: 'choose another with /model.',
  },
  llamaServer: {
    terminal: 'Install it with `brew install llama.cpp`, or set [local] start = false and run a server yourself.',
    app: `Run ${inTerminalPane('brew install llama.cpp')}, or turn off Start llama-server if it is not running in Settings ▸ Local server and run a server yourself.`,
    web: `Install llama.cpp on the server, or set [local] start = false in ${SERVER_CONFIG_FILE} and run a server yourself.`,
  },
  screenHelper: {
    terminal: 'run quail doctor to rebuild it',
    app: 'open Health to rebuild it',
    web: 'open Health to rebuild it',
  },
  /** Follows the size of a context that nobody has measured; only a terminal can measure it. */
  contextSize: { terminal: ' — run quail bench context to measure', app: '', web: '' },
} satisfies Record<string, Record<Surface, string>>;

/** The advice on `topic` for where it is read. */
export const advice = (topic: keyof typeof WORDS, at = surface()): string => WORDS[topic][at];

/** The key variables Settings ▸ Keys lists for models; electron/messages.ts takes them from the same table. */
const LISTED_KEYS = new Set(Object.values(DEFAULT_PROVIDERS).map((p) => p.apiKeyEnv));

/** How to give the provider `name` the key it lacks, in the app or on quail web. */
export function setKeyAdvice(name: string, provider: Provider | undefined, at: 'app' | 'web'): string {
  const key = provider && keyVariable(provider);
  if (!key) return `Set apiKey under [providers.${name}] in ${at === 'app' ? CONFIG_FILE : SERVER_CONFIG_FILE}`;
  if (at === 'web') return `Set ${asServerSecret(key)}`;
  if (LISTED_KEYS.has(key)) return `Set ${key} in Settings ▸ Keys`;
  return `Export ${key} in ~/.zshrc, then quit and reopen Quail`;
}

/** What to do before a model of the provider `name` can answer. */
export function connectAdvice(name: string, at = surface()): string {
  return at === 'terminal' ? `Run quail setup ${name}` : setKeyAdvice(name, providerNamed(name), at);
}

/** The sentence after "No API key for …". */
export function missingKeyAdvice(r: Pick<RemoteModel, 'provider' | 'keyHint'>, at = surface()): string {
  return at === 'terminal' ? `Set one with \`${r.keyHint}\` (see quail models).` : `${connectAdvice(r.provider, at)}.`;
}

/** connectAdvice for the middle of a sentence. */
function connectWords(name: string, at: Surface): string {
  const how = connectAdvice(name, at);
  return `${how[0].toLowerCase()}${how.slice(1)}`;
}

/** What to check when the provider refused its key. */
export function refusedKeyAdvice(r: Pick<RemoteModel, 'provider' | 'keyHint'>, at = surface()): string {
  const check = `check your ${r.provider} key`;
  return at === 'terminal' ? `${check} (${r.keyHint})` : `${check}: ${connectWords(r.provider, at)}`;
}

/** Why a provider whose address holds a user name or password (holdsSignIn) is never asked, and where its key goes. */
export function signInAddressAdvice(r: Pick<RemoteModel, 'provider'>, at = surface()): string {
  const file = { terminal: 'config.toml', app: CONFIG_FILE, web: SERVER_CONFIG_FILE }[at];
  const restart = at === 'terminal' ? 'restart quail' : RESTART[at];
  return [
    NO_SIGN_IN,
    `Take that out of baseUrl under [providers.${r.provider}] in ${file}, then ${restart}.`,
    `The key goes in on its own: ${connectWords(r.provider, at)}.`,
  ].join(' ');
}

/** Where one of the default providers' keys is set: `OPENROUTER_API_KEY in Settings ▸ Keys`. */
export const keyPlace = (key: string, at: 'app' | 'web') =>
  at === 'app' ? `${key} in Settings ▸ Keys` : asServerSecret(key);

/** How to give a role another model. Settings has no field for some roles, such as embed. */
export function changeModelAdvice(role: string, at: 'app' | 'web'): string {
  return CONFIG_FIELDS.some((f) => f.key === `models.${role}`)
    ? 'choose another model in Settings ▸ Models'
    : `set models.${role} in ${at === 'app' ? CONFIG_FILE : SERVER_CONFIG_FILE}`;
}

/** What to do about the Ollama model of the heavy role when it isn't installed. */
export function installHeavyAdvice(model: string, at = surface()): string {
  if (at === 'terminal') return `Run ollama pull ${model}`;
  return at === 'app'
    ? `Run ${inTerminalPane(`ollama pull ${model}`)}`
    : 'Choose another heavy model in Settings ▸ Models';
}

/** What to do about a `profile` in config.toml (at `file`) that names none. */
export function missingProfileAdvice(name: string, file: string, at = surface()): string {
  const remove = `emove profile = "${name}" from ${file}.`;
  return at === 'terminal' ? `List them with \`quail profile list\`, or r${remove}` : `R${remove}`;
}

/** What to say when memory syncs with nothing. A server is what a Mac syncs with. */
export function unsharedMemoryAdvice(at = surface()): string {
  if (at === 'web') return 'Your Mac syncs its memory with this server, so there is nothing to sync from here.';
  const stays = 'Memory stays on this Mac.';
  return at === 'terminal'
    ? `${stays} Run quail remote login <address> to share it with quail web.`
    : `${stays} To share it with quail web, run ${inTerminalPane('quail remote login <address>')}, then quit and reopen Quail.`;
}

/** What to say when the server memory syncs with doesn't know this machine. */
export function remoteLoginAdvice(remote: string, at = surface()): string {
  if (at === 'web')
    return `This server is not signed in to ${remote}. Remove memory.remote from ${SERVER_CONFIG_FILE}: your Mac syncs with it, not the other way round.`;
  const login = `quail remote login ${remote}`;
  return `This Mac is not signed in to ${remote}. Run ${at === 'terminal' ? login : inTerminalPane(login)}.`;
}
