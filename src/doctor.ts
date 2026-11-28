import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config';
import { listModels } from './llm/client';
import { remoteModel } from './llm/providers';
import { gb, memoryBudget, modelFit } from './memfit';
import { configPath, dataDir } from './paths';
import { searchProvider } from './tools/web';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warning or failure. */
  fix?: string;
}

/** Bytes under a path (files only; symlinks not followed). */
export function diskUsage(path: string): number {
  let total = 0;
  const walk = (p: string) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
    else if (st.isFile()) total += st.size;
  };
  walk(path);
  return total;
}

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`);

function has(cmd: string, args: string[] = ['--version']): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      .trim()
      .split('\n')[0];
  } catch {
    return undefined;
  }
}

/** Everything quail depends on, checked in order. Never throws. */
export async function runDoctor(
  config: Config,
  o: { tty?: { isTTY?: boolean; columns?: number } } = {},
): Promise<Check[]> {
  const out: Check[] = [];
  const add = (c: Check) => out.push(c);

  const [major, minor] = process.versions.node.split('.').map(Number);
  add(
    major > 22 || (major === 22 && minor >= 13)
      ? { name: 'Node.js', status: 'ok', detail: process.versions.node }
      : {
          name: 'Node.js',
          status: 'fail',
          detail: `${process.versions.node} — quail needs 22.13 or newer (node:sqlite)`,
          fix: 'Install a current Node.js (e.g. `brew install node`)',
        },
  );

  const issues = config.configIssues ?? [];
  add(
    config.configError
      ? {
          name: 'Config',
          status: 'fail',
          detail: `${config.configError}\n(checked the rest with the defaults)`,
          fix: `Fix ${configPath()}`,
        }
      : !existsSync(configPath())
        ? {
            name: 'Config',
            status: 'ok',
            detail: 'no config file — using defaults',
            fix: 'Run `quail config` to create one',
          }
        : issues.length
          ? {
              name: 'Config',
              status: 'warn',
              detail: issues.map((i) => `${i.path} ${i.message}`).join('; '),
              fix: `Edit ${configPath()}`,
            }
          : { name: 'Config', status: 'ok', detail: configPath() },
  );
  if (config.profileError) add({ name: 'Profile', status: 'fail', detail: config.profileError });
  else if (config.profile)
    add({
      name: 'Profile',
      status: 'ok',
      detail: `${config.profile} (\`quail profile check\` compares it with the server)`,
    });

  try {
    mkdirSync(dataDir(), { recursive: true });
    accessSync(dataDir(), constants.W_OK);
    const parts = ['checkpoints', 'telemetry', 'quail.db', 'quail.db-wal', 'pastes', 'apidocs-cache'].map(
      (f) => [f, diskUsage(join(dataDir(), f))] as const,
    );
    const total = diskUsage(dataDir());
    const big = parts.filter(([, n]) => n >= 1e6).sort((a, b) => b[1] - a[1]);
    add({
      name: 'Data directory',
      status: total > 2e9 ? 'warn' : 'ok',
      detail: `${dataDir()} · ${mb(total)}${big.length ? ` (${big.map(([f, n]) => `${f} ${mb(n)}`).join(', ')})` : ''}`,
      fix: 'quail sessions prune <days> removes old sessions; lower checkpointDays / telemetryDays to keep less',
    });
  } catch (e) {
    add({ name: 'Data directory', status: 'fail', detail: `${dataDir()} is not writable: ${(e as Error).message}` });
  }

  // The model server and the models each role uses.
  const local = Object.entries(config.models).filter(([, m]) => m && !remoteModel(m));
  let installed: Set<string> | undefined;
  const sizes = new Map<string, number>();
  const started = Date.now();
  try {
    const models = await Promise.race([
      listModels(config.host),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no answer in 5 s')), 5000)),
    ]);
    installed = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
    for (const m of models) {
      sizes.set(m.name, m.size);
      sizes.set(m.name.replace(/:latest$/, ''), m.size);
    }
    let version = '';
    try {
      const r = await fetch(`${config.host.replace(/\/$/, '')}/api/version`, { signal: AbortSignal.timeout(3000) });
      version = ((await r.json()) as { version?: string }).version ?? '';
    } catch {}
    add({
      name: 'Ollama',
      status: 'ok',
      detail: `${config.host}${version ? ` · v${version}` : ''} · ${models.length} models · ${Date.now() - started} ms`,
    });
  } catch (e) {
    add({
      name: 'Ollama',
      status: local.length ? 'fail' : 'warn',
      detail: `${config.host}: ${(e as Error).message.split('\n')[0]}`,
      fix: 'Start it with `ollama serve` (or open the Ollama app), or set host in the config',
    });
  }
  if (installed) {
    const byModel = new Map<string, string[]>();
    for (const [role, m] of local) byModel.set(m, [...(byModel.get(m) ?? []), role]);
    for (const [m, roles] of byModel) {
      const ok = installed.has(m) || installed.has(`${m}:latest`) || installed.has(m.replace(/:latest$/, ''));
      const size = sizes.get(m) ?? sizes.get(`${m}:latest`);
      const fit = size ? modelFit(size) : 'ok';
      add(
        ok && fit === 'too-big'
          ? {
              name: `Model ${m}`,
              status: 'warn',
              detail: `${roles.join(', ')} · ${gb(size!)} is more than this Mac can give the GPU (~${gb(memoryBudget())})`,
              fix: `Use a smaller model for ${roles.join(', ')}, or expect it to fail to load or swap`,
            }
          : ok
            ? {
                name: `Model ${m}`,
                status: 'ok',
                detail: `${roles.join(', ')}${size ? ` · ${gb(size)}${fit === 'tight' ? ' (tight fit)' : ''}` : ''}`,
              }
            : {
                name: `Model ${m}`,
                status: roles.some((r) => r !== 'embed' && r !== 'heavy') ? 'fail' : 'warn',
                detail: `not installed (used for ${roles.join(', ')})`,
                fix: `\`ollama pull ${m}\`, or set models.${roles[0]} in the config`,
              },
      );
    }
  }
  for (const [role, m] of Object.entries(config.models)) {
    const r = m ? remoteModel(m) : undefined;
    if (r)
      add(
        r.apiKey
          ? { name: `Provider ${r.provider}`, status: 'ok', detail: `${role}: ${m}` }
          : { name: `Provider ${r.provider}`, status: 'fail', detail: `no API key (${role}: ${m})`, fix: r.keyHint },
      );
  }

  // OpenRouter: once a key is set (environment, config or `quail setup openrouter`), check it's accepted.
  const or = remoteModel('openrouter/x');
  if (or?.apiKey) {
    const { checkOpenRouterKey } = await import('./llm/openrouter');
    const r = await checkOpenRouterKey(or.apiKey);
    add(
      r.ok
        ? {
            name: 'OpenRouter',
            status: 'ok',
            detail: `key accepted${r.label ? ` (${r.label})` : ''}${typeof r.remaining === 'number' ? ` · $${r.remaining.toFixed(2)} credit left` : ''}`,
          }
        : { name: 'OpenRouter', status: 'fail', detail: r.error, fix: 'quail setup openrouter (paste a new key)' },
    );
  } else
    add({
      name: 'OpenRouter',
      status: 'ok',
      detail: 'not connected (optional) — quail setup openrouter to use hosted models',
    });

  // NVIDIA NIM: once a key is set, check it's accepted (without spending quota; see checkNvidiaKey).
  const nv = remoteModel('nvidia/x');
  if (nv?.apiKey) {
    const { checkNvidiaKey } = await import('./llm/nvidia');
    const r = await checkNvidiaKey(nv.apiKey);
    add(
      r.ok
        ? { name: 'NVIDIA NIM', status: 'ok', detail: 'key accepted' }
        : { name: 'NVIDIA NIM', status: 'fail', detail: r.error, fix: 'quail setup nvidia (paste a new key)' },
    );
  } else
    add({
      name: 'NVIDIA NIM',
      status: 'ok',
      detail: 'not connected (optional) — quail setup nvidia to use hosted models',
    });

  const servers = Object.keys(config.mcp?.servers ?? {});
  if (servers.length) {
    const { mcpClients, startMcp, stopMcp } = await import('./mcp');
    const already = mcpClients().length > 0;
    if (!already) await startMcp(config, 8000);
    for (const c of mcpClients())
      add(
        c.alive
          ? {
              name: `MCP ${c.name}`,
              status: 'ok',
              detail: `${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}${c.serverInfo?.name ? ` · ${c.serverInfo.name}` : ''}`,
            }
          : {
              name: `MCP ${c.name}`,
              status: 'warn',
              detail: c.error ?? 'not running',
              fix: `Check [mcp.servers.${c.name}] command and args`,
            },
      );
    if (!already) stopMcp();
  }

  const git = has('git');
  add(
    git
      ? { name: 'git', status: 'ok', detail: git }
      : {
          name: 'git',
          status: 'warn',
          detail: 'not found — checkpoints, /rewind, /diff and worktrees need it',
          fix: 'Install git (`xcode-select --install`)',
        },
  );
  if (config.sandbox) {
    const sandbox = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
    add(
      sandbox
        ? {
            name: 'Sandbox',
            status: 'ok',
            detail: 'sandbox-exec: auto-approved commands can only write inside the project',
          }
        : {
            name: 'Sandbox',
            status: 'warn',
            detail: 'not available on this system — auto mode runs commands unsandboxed',
            fix: 'Set sandbox = false to silence this, and prefer ask-first mode',
          },
    );
  }
  const web = searchProvider(config);
  add({
    name: 'Web search',
    status: 'ok',
    detail: web
      ? `${web}${web === 'duckduckgo' ? ' (no key needed; `quail setup search` for better results)' : ''}`
      : 'off',
  });

  const tty = o.tty ?? process.stdout;
  add(
    tty.isTTY
      ? {
          name: 'Terminal',
          status: 'ok',
          detail: `${process.env.TERM_PROGRAM ?? process.env.TERM ?? 'unknown'} · ${tty.columns ?? '?'} columns${config.ui.fullscreen ? ` · fullscreen${config.ui.mouse ? ' + mouse wheel' : ' (option+↑↓ scrolls)'}` : ' · inline'}`,
        }
      : {
          name: 'Terminal',
          status: 'warn',
          detail: 'stdout is not a terminal — the interactive app needs one (scripts can use -p)',
        },
  );
  return out;
}

/** Plain-text report for the CLI; `paint` colours the status marks. */
export function doctorReport(checks: Check[], paint: (s: CheckStatus, text: string) => string = (_, t) => t): string {
  const mark = { ok: '✓', warn: '!', fail: '✗' } as const;
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map(
    (c) =>
      `  ${paint(c.status, mark[c.status])} ${c.name.padEnd(width)}  ${c.detail}${c.fix && c.status !== 'ok' ? `\n    ${' '.repeat(width)}→ ${c.fix}` : ''}`,
  );
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  lines.push(
    '',
    fails
      ? `  ${paint('fail', `${fails} problem${fails === 1 ? '' : 's'}`)}${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}`
      : warns
        ? `  ${paint('warn', `${warns} warning${warns === 1 ? '' : 's'}`)}`
        : `  ${paint('ok', 'All good.')}`,
  );
  return lines.join('\n');
}

/** Markdown for /doctor inside the app. */
export function doctorMarkdown(checks: Check[]): string {
  const mark = { ok: '✓', warn: '⚠', fail: '✗' } as const;
  return [
    '**quail doctor**',
    '',
    ...checks.map(
      (c) => `- ${mark[c.status]} **${c.name}** — ${c.detail}${c.fix && c.status !== 'ok' ? `  \n  → ${c.fix}` : ''}`,
    ),
  ].join('\n');
}
