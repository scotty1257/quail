/** Set by the launcher (scripts/launcher.mjs) when it put NODE_ENV=production in quail's own environment. */
const LAUNCHER_NODE_ENV = Symbol.for('quail.launcherNodeEnv');

/**
 * quail's environment as the commands, hooks and servers it starts should see it, plus `extra`. The launcher sets
 * NODE_ENV=production so quail's own React renders fast. Inherited, that value makes `npm install` skip every
 * devDependency (then `vite: command not found`, which no model can fix from inside), and it changes how test
 * runners and dev servers behave. So it is left out, unless the user set NODE_ENV themselves.
 */
export function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if ((globalThis as Record<symbol, unknown>)[LAUNCHER_NODE_ENV]) delete env.NODE_ENV;
  return { ...env, ...extra };
}

/** Variables a server quail starts needs to run at all; nothing here holds a key or a token. */
const BASE_VARS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TERM'];

/** `$NAME` in a configured value: read from quail's environment. */
export const ENV_REF = /\$([A-Z_][A-Z0-9_]*)/g;

/**
 * `value` with each `$NAME` replaced by that variable from quail's environment (empty when unset). A number or a flag
 * from config.toml (`DEBUG = 1`) becomes its text: a variable and a header hold nothing else.
 */
export const expandEnvRefs = (value: string | number | boolean) =>
  String(value).replace(ENV_REF, (_, n: string) => process.env[n] ?? '');

/** The variables named by `$NAME` in `values` that are not set (names only: never a value). */
export function missingEnvRefs(values: Iterable<string | number | boolean>): string[] {
  const names = new Set([...values].flatMap((v) => [...String(v).matchAll(ENV_REF)].map((m) => m[1])));
  return [...names].filter((n) => !process.env[n]);
}

/**
 * The environment for an MCP or language server: only the BASE_VARS and LC_* from quail's own, plus `extra` with its
 * `$NAME` references expanded. A server is third-party code; inheriting everything would hand it every API key and
 * token exported in the shell. An MCP server that needs more names it in its `env` table, or sets `inheritEnv = true`.
 */
export function serverEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && (BASE_VARS.includes(k) || k.startsWith('LC_'))) env[k] = v;
  for (const [k, v] of Object.entries(extra)) env[k] = expandEnvRefs(v);
  return env;
}

/**
 * Where toolchains live, which language servers need to start (csharp-ls needs DOTNET_ROOT with Homebrew's dotnet,
 * jdtls JAVA_HOME, gopls GOPATH and GOFLAGS, pyright VIRTUAL_ENV). Locations and flags, never credentials.
 */
const TOOLCHAIN_VARS = [
  'DOTNET_ROOT',
  'JAVA_HOME',
  'GOPATH',
  'GOROOT',
  'GOFLAGS',
  'GOBIN',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'RUSTUP_TOOLCHAIN',
  'VIRTUAL_ENV',
  'CONDA_PREFIX',
  'PYENV_ROOT',
  'NVM_DIR',
  'NODE_PATH',
];

/** The environment for a language server: serverEnv plus the TOOLCHAIN_VARS that are set. */
export function languageServerEnv(): NodeJS.ProcessEnv {
  const env = serverEnv();
  for (const k of TOOLCHAIN_VARS) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}
