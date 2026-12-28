import { DEFAULT_PROVIDERS } from '../llm/providers';
import type { McpServerConfig } from '../mcp/transport';
import type { ConfigIssue } from './check';
import { tomlKey } from './edit';

/*
 * Environment variables in config.toml: the ones that belong there (an MCP server's `env` and `headers`), and the ones
 * pasted in from a shell profile, usually an API key. Nothing here ever repeats a value.
 */

/** A variable's name as a shell profile has it. No setting is written in capitals. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/** The words that mark a name as a credential's: `OPENROUTER_API_KEY`, `GITHUB_TOKEN`. */
const SECRET_NAME = /key|token|secret|passw|passphrase|credential|auth|cookie/i;

/** The settings of an MCP server's table (McpServerConfig). */
const SERVER_SETTINGS: (keyof McpServerConfig)[] = [
  'command',
  'args',
  'cwd',
  'env',
  'inheritEnv',
  'url',
  'headers',
  'enabled',
  'trust',
  'permissions',
  'sandbox',
  'startup_timeout',
];

/** Whether an unknown setting is a pasted variable. A table is not one, whatever it is called. */
export const isPastedVariable = (name: string, value: unknown) => ENV_NAME.test(name) && !isObj(value);

/**
 * Whether an entry of a table with free names and any text (`[aliases]`, `[lsp]`) is a pasted key. Capitals alone are
 * a fine name for a model, so only a credential's name counts.
 */
export const isPastedKey = (name: string, value: unknown) =>
  isPastedVariable(name, value) && typeof value === 'string' && SECRET_NAME.test(name);

/** What to do about a variable that is not for this file: export it where the shell sets the others. */
export function exportAdvice(name: string): string {
  // A key a built-in provider already reads from the environment: exporting it is all that's needed.
  const provider = Object.entries(DEFAULT_PROVIDERS).find(([, p]) => p.apiKeyEnv === name)?.[0];
  return `Put \`export ${name}=…\` in your shell profile (e.g. ~/.zshrc) and remove the line${provider ? `; the ${provider} provider reads it from there` : ''}.`;
}

/**
 * Where a variable for an MCP server goes; `server` is its table, `mcp.servers.<name>`. A server gets a minimal
 * environment, so exporting the variable would not reach it.
 */
export const serverEnvAdvice = (name: string, server: string) =>
  `Write ${name} = "…" under [${server}.env] to give it to the server.`;

/** The same for a server reached by url, which quail doesn't start: a header is all it can be given. */
export const headerAdvice = (name: string, server: string) =>
  `A server reached by url gets no variables: export ${name} in your shell profile (e.g. ~/.zshrc) and use it under [${server}.headers], such as Authorization = "Bearer $${name}".`;

/**
 * Checks the variables and headers of every MCP server in `raw`, which was parsed from `text`. What a server would not
 * get as written is taken out of `raw`, with an issue that says how to write it.
 */
export function checkServerVariables(raw: Record<string, unknown>, text: string): ConfigIssue[] {
  const servers = isObj(raw.mcp) && isObj(raw.mcp.servers) ? raw.mcp.servers : {};
  return Object.entries(servers).flatMap(([name, cfg]) => {
    if (!isObj(cfg)) return [];
    const server = `mcp.servers.${tomlKey(name)}`;
    return [
      ...misplacedVariables(cfg, server),
      ...valuesAsText(cfg.env, `${server}.env`, text),
      ...valuesAsText(cfg.headers, `${server}.headers`, text),
    ];
  });
}

/**
 * Takes out the variables written beside a server's settings, where nothing reads them, and says where they go. A name
 * that is a setting in capitals (`ENABLED = false`) is meant as the setting.
 */
function misplacedVariables(cfg: Record<string, unknown>, server: string): ConfigIssue[] {
  const advice = cfg.url ? headerAdvice : serverEnvAdvice;
  const names = Object.keys(cfg).filter((name) => isPastedVariable(name, cfg[name]));
  for (const name of names) delete cfg[name];
  return names.map((name) => {
    const setting = SERVER_SETTINGS.find((s) => s.toLowerCase() === name.toLowerCase());
    return {
      path: `${server}.${name}`,
      message: setting
        ? `unknown setting — did you mean \`${server}.${setting}\`?`
        : `is a variable, not a setting of the server — skipped. ${advice(name, server)}`,
    };
  });
}

/**
 * Makes `values`, the `env` or `headers` table called `table`, the text a variable or a header is. A flag and a whole
 * number become what the file says. Anything else TOML reads without quotes would arrive written differently
 * (2024-06-01 as a long date, 1.10 as 1.1, 0x1F as 31), so it is taken out, with an issue that asks for quotes.
 */
function valuesAsText(values: unknown, table: string, text: string): ConfigIssue[] {
  if (!isObj(values)) return [];
  const issues: ConfigIssue[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'string') continue;
    if (typeof value === 'boolean' || (Number.isInteger(value) && inPlainDigits(name, text))) {
      values[name] = String(value);
      continue;
    }
    delete values[name];
    issues.push({
      path: `${table}.${name}`,
      message: `is skipped, because the server would not get it as you wrote it. Put the value in quotes: ${name} = "…".`,
    });
  }
  return issues;
}

/**
 * Whether every number the file gives `name` is a whole one in plain digits. The parser keeps a number's value, not
 * its spelling, so the file is asked. It looks at `name` in every table: two servers that set it, one of them as 0x1F,
 * are both asked for quotes, and neither gets a wrong number.
 */
function inPlainDigits(name: string, text: string): boolean {
  const key = name.replace(/\W/g, '\\$&');
  const set = new RegExp(`(?:^|[\\s{,.])(["']?)${key}\\1\\s*=\\s*([-+]?\\d[^\\s,}#]*)`, 'g');
  const numbers = [...text.matchAll(set)].map((m) => m[2]);
  return numbers.length > 0 && numbers.every((n) => /^(?:0|-?[1-9]\d*)$/.test(n));
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
