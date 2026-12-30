import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isIndexCopy } from '../git/indexcopy';
import { packStore } from '../git/store';
import { configDir as quailConfigDir, dataDir as quailDataDir } from '../paths';
import { tightenPermissions, writePrivateFile } from '../privatefs';

const DAY = 86_400_000;

/** Delete telemetry day files (YYYY-MM-DD.jsonl) older than `days`. Returns how many. */
export function sweepTelemetry(dir: string, days: number, now = Date.now()): number {
  let n = 0;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
    if (m && now - Date.parse(`${m[1]}T00:00:00Z`) > days * DAY) {
      rmSync(join(dir, f), { force: true });
      n++;
    }
  }
  return n;
}

/** Newest modification time of a checkpoint repo (its HEAD log moves with every snapshot). */
function lastUsed(repo: string): number {
  for (const p of ['logs/HEAD', 'HEAD', 'index']) {
    try {
      return statSync(join(repo, p)).mtimeMs;
    } catch {}
  }
  return statSync(repo).mtimeMs;
}

function looseObjects(repo: string): number {
  let n = 0;
  try {
    for (const d of readdirSync(join(repo, 'objects')))
      if (/^[0-9a-f]{2}$/.test(d)) n += readdirSync(join(repo, 'objects', d)).length;
  } catch {}
  return n;
}

/**
 * Checkpoint shadow repos: remove those of projects not worked on for `days`, and pack the rest once they hold
 * many loose objects (snapshots are commits of whole trees; gc is off so a turn never waits on it).
 */
export async function sweepCheckpoints(
  dir: string,
  days: number,
  now = Date.now(),
): Promise<{ removed: number; packed: number }> {
  let removed = 0;
  let packed = 0;
  let repos: string[];
  try {
    repos = readdirSync(dir).filter((f) => f.endsWith('.git'));
  } catch {
    return { removed, packed };
  }
  for (const r of repos) {
    const repo = join(dir, r);
    try {
      if (now - lastUsed(repo) > days * DAY) {
        rmSync(repo, { recursive: true, force: true });
        removed++;
      } else if (looseObjects(repo) > 2000) {
        await packStore(repo);
        packed++;
      }
    } catch {}
  }
  return { removed, packed };
}

/**
 * Remove the copies of an index that a quail which was killed left with the checkpoints. By the time of the last change
 * to the file, as the copy itself has the time of the index it is of.
 */
export function sweepIndexCopies(dir: string, now = Date.now()): number {
  let removed = 0;
  try {
    for (const file of readdirSync(dir).filter(isIndexCopy)) {
      const path = join(dir, file);
      if (now - statSync(path).ctimeMs <= DAY) continue;
      rmSync(path, { force: true });
      removed++;
    }
  } catch {}
  return removed;
}

/**
 * Run at startup, in the background: tighten quail's file permissions (cheap after the first run), then the sweeps
 * at most once a day.
 */
export async function housekeeping(
  o: { telemetryDays: number; checkpointDays: number },
  dataDir = quailDataDir(),
  configDir = quailConfigDir(),
) {
  tightenPermissions([dataDir, configDir]);
  const stamp = join(dataDir, '.housekeeping');
  try {
    if (existsSync(stamp) && Date.now() - Number(readFileSync(stamp, 'utf8')) < DAY) return;
    writePrivateFile(stamp, String(Date.now()));
  } catch {
    return;
  }
  if (o.telemetryDays > 0) sweepTelemetry(join(dataDir, 'telemetry'), o.telemetryDays);
  sweepIndexCopies(join(dataDir, 'checkpoints'));
  if (o.checkpointDays > 0) await sweepCheckpoints(join(dataDir, 'checkpoints'), o.checkpointDays);
}
