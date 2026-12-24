import { DEFAULT_PROVIDERS } from '../llm/providers';
import type { ConfigIssue } from './check';

/*
 * Environment variables in config.toml: the ones that belong there (an MCP server's `env` and `headers`), and the ones
 * pasted in from a shell profile, usually an API key. Nothing here ever repeats a value.
 */

/** A variable's name as a shell profile has it. No setting is written in capitals. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/** The words that mark a name as a credential's: `apiKey`, `GITHUB_TOKEN`, `Authorization`. */
const SECRET_WORD = 'key|token|secret|passw|passphrase|credential|auth|cookie';
const SECRET_NAME = new RegExp(SECRET_WORD, 'i');

/** Whether an unknown setting is a pasted variable. A table is not one, whatever it is called. */
export const isPastedVariable = (name: string, value: unknown) => ENV_NAME.test(name) && !isObj(value);

/**
 * Whether an entry of a table with free names (`[context]`, `[lsp]`) is a pasted key. Capitals alone are a fine name
 * for a model, so only a credential's name counts.
 */
export const isPastedKey = (name: string, value: unknown) => isPastedVariable(name, value) && SECRET_NAME.test(name);

/** What to do about a variable that is not for this file: export it where the shell sets the others. */
export function exportAdvice(name: string): string {
  // A key a built-in provider already reads from the environment: exporting it is all that's needed.
  const provider = Object.entries(DEFAULT_PROVIDERS).find(([, p]) => p.apiKeyEnv === name)?.[0];
  return `Put \`export ${name}=…\` in your shell profile (e.g. ~/.zshrc) and remove the line${provider ? `; the ${provider} provider reads it from there` : ''}.`;
}

/** A line of config.toml with everything after the first credential's name hidden: `API_KEY = …(hidden)`. */
export function hideSecretValue(line: string): string {
  return line.replace(new RegExp(`((?:${SECRET_WORD})[\\w"'.-]*(?:\\s*[=:,]\\s*|\\s+)).+`, 'i'), '$1…(hidden)');
}

/**
 * Makes the `env` and `headers` of every MCP server in `raw` the text a variable or a header is, where `text` is the
 * file `raw` was parsed from. A flag and a whole number become what the file says. Anything else TOML reads without
 * quotes would arrive written differently (2024-06-01 as a long date, 1.10 as 1.1, 0x1F as 31), so it is taken out,
 * with an issue that asks for quotes.
 */
export function serverValuesAsText(raw: Record<string, unknown>, text: string): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const servers = isObj(raw.mcp) && isObj(raw.mcp.servers) ? raw.mcp.servers : {};
  for (const [server, cfg] of Object.entries(servers)) {
    for (const table of ['env', 'headers']) {
      const values = isObj(cfg) ? cfg[table] : undefined;
      if (!isObj(values)) continue;
      for (const [name, value] of Object.entries(values)) {
        if (typeof value === 'string') continue;
        if (typeof value === 'boolean' || (Number.isInteger(value) && inPlainDigits(name, text))) {
          values[name] = String(value);
          continue;
        }
        delete values[name];
        issues.push({
          path: `mcp.servers.${server}.${table}.${name}`,
          message: `is skipped, because the server would not get it as you wrote it. Put the value in quotes: ${name} = "…".`,
        });
      }
    }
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
