import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, SERVER_CONFIG_FILE } from '../advice';
import { type Config, currentIssues } from '../config';
import { configPath, dataDir } from '../paths';
import { loadSettings, projectProblem } from '../settings';
import { surface } from '../util/surface';
import type { Check } from './check';

/* Checks on quail's own footing: the Node.js version, the config and profile, and the data directory. */

/** Node.js 22.13 or newer, the first with node:sqlite unflagged. */
export function nodeCheck(): Check {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 13)
    ? { name: 'Node.js', status: 'ok', detail: process.versions.node }
    : {
        name: 'Node.js',
        status: 'fail',
        detail: `${process.versions.node} — quail needs 22.13 or newer (node:sqlite)`,
        fix: 'Install a current Node.js (e.g. `brew install node`)',
      };
}

/** What in the settings.toml of the project at `cwd` doesn't apply; undefined when it has no such file. */
export function projectSettingsCheck(config: Config, cwd: string): Check | undefined {
  const settings = loadSettings(config, cwd);
  if (!settings.projectFile) return undefined;
  const problem = projectProblem(settings);
  return { name: 'Project settings', status: problem ? 'warn' : 'ok', detail: problem ?? settings.projectFile };
}

/** Whether the config file parsed and validated, and whether the selected profile loaded. */
export function configChecks(config: Config, at = surface()): Check[] {
  const issues = currentIssues(config);
  const out: Check[] = [
    config.configError
      ? {
          name: 'Config',
          status: 'fail',
          detail: `${config.configError}\n(checked the rest with the defaults)`,
          fix: `Fix ${configPath()}${at === 'web' ? ' on the server and restart Quail' : ''}`,
        }
      : !existsSync(configPath())
        ? {
            name: 'Config',
            status: 'ok',
            detail: 'no config file — using defaults',
            fix: at === 'terminal' ? 'Run `quail config` to create one' : undefined,
          }
        : issues.length
          ? {
              name: 'Config',
              status: 'warn',
              detail: issues.map((i) => `${i.path} ${i.message}`).join('; '),
              fix: {
                terminal: `Edit ${configPath()}`,
                app: `Correct it in ${CONFIG_FILE}`,
                web: `Correct it in ${SERVER_CONFIG_FILE} and restart Quail`,
              }[at],
            }
          : { name: 'Config', status: 'ok', detail: configPath() },
  ];
  if (config.profileError) out.push({ name: 'Profile', status: 'fail', detail: config.profileError });
  else if (config.profile)
    out.push({
      name: 'Profile',
      status: 'ok',
      detail:
        at === 'terminal' ? `${config.profile} (\`quail profile check\` compares it with the server)` : config.profile,
    });
  return out;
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

/** The data directory is writable, and how much each part of it takes (a warning above 2 GB). */
export function dataDirCheck(at = surface()): Check {
  try {
    mkdirSync(dataDir(), { recursive: true });
    accessSync(dataDir(), constants.W_OK);
    const parts = ['checkpoints', 'telemetry', 'quail.db', 'quail.db-wal', 'pastes', 'apidocs-cache'].map(
      (f) => [f, diskUsage(join(dataDir(), f))] as const,
    );
    const total = diskUsage(dataDir());
    const big = parts.filter(([, n]) => n >= 1e6).sort((a, b) => b[1] - a[1]);
    // Databases getDb set aside as damaged: their sessions and memories are only there now.
    const damaged = readdirSync(dataDir()).filter((f) => f.startsWith('quail.db.corrupt-') && !/-(wal|shm)$/.test(f));
    if (damaged.length)
      return {
        name: 'Data directory',
        status: 'warn',
        detail: `${dataDir()} · damaged database set aside: ${damaged.join(', ')}`,
        fix: 'Sessions and memories from before are in that file; delete it once you no longer need them',
      };
    return {
      name: 'Data directory',
      status: total > 2e9 ? 'warn' : 'ok',
      detail: `${dataDir()} · ${mb(total)}${big.length ? ` (${big.map(([f, n]) => `${f} ${mb(n)}`).join(', ')})` : ''}`,
      fix:
        at === 'terminal'
          ? 'quail sessions prune <days> removes old sessions; lower checkpointDays / telemetryDays to keep less'
          : 'Delete conversations you no longer need on the Conversations page, or keep checkpoints and the log for fewer days in Settings ▸ Housekeeping',
    };
  } catch (e) {
    return { name: 'Data directory', status: 'fail', detail: `${dataDir()} is not writable: ${(e as Error).message}` };
  }
}
