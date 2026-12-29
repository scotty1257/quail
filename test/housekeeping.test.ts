import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { housekeeping, sweepCheckpoints, sweepIndexCopies, sweepTelemetry } from '../src/telemetry/housekeeping';

const tmp = () => mkdtempSync(join(tmpdir(), 'qhk-'));
afterEach(() => vi.useRealTimers());

describe('housekeeping', () => {
  it('drops telemetry older than the limit', () => {
    const dir = tmp();
    for (const d of ['2026-01-01', '2026-11-20', '2026-11-26']) writeFileSync(join(dir, `${d}.jsonl`), '{}\n');
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    expect(sweepTelemetry(dir, 90, Date.parse('2026-11-26T12:00:00Z'))).toBe(1);
    expect(existsSync(join(dir, '2026-01-01.jsonl'))).toBe(false);
    expect(existsSync(join(dir, '2026-11-20.jsonl'))).toBe(true);
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
  });

  it('removes checkpoint repos of projects not used for a month', async () => {
    const dir = tmp();
    for (const name of ['old.git', 'new.git']) {
      execFileSync('git', ['init', '--quiet', '--bare', join(dir, name)]);
      mkdirSync(join(dir, name, 'logs'), { recursive: true });
      writeFileSync(join(dir, name, 'logs', 'HEAD'), '');
    }
    const longAgo = new Date(Date.now() - 60 * 86_400_000);
    utimesSync(join(dir, 'old.git', 'logs', 'HEAD'), longAgo, longAgo);
    expect(await sweepCheckpoints(dir, 30)).toEqual({ removed: 1, packed: 0 });
    expect(existsSync(join(dir, 'old.git'))).toBe(false);
    expect(existsSync(join(dir, 'new.git'))).toBe(true);
  });

  it('removes the index copies that a killed quail left, and nothing else of the checkpoints', () => {
    const dir = tmp();
    const copy = `${'0a'.repeat(20)}.4711.index`;
    for (const name of [copy, `${copy}.lock`, `${copy}.new`, 'index', 'notes.index'])
      writeFileSync(join(dir, name), '');
    mkdirSync(join(dir, 'one.git'));
    expect(sweepIndexCopies(dir)).toBe(0);
    expect(sweepIndexCopies(dir, Date.now() + 2 * 86_400_000)).toBe(3);
    expect(readdirSync(dir).sort()).toEqual(['index', 'notes.index', 'one.git']);
    expect(sweepIndexCopies(join(dir, 'nowhere'))).toBe(0);
  });

  it('removes them at startup too, also when checkpoints are kept for ever', async () => {
    const data = tmp();
    const copy = join(data, 'checkpoints', `${'0a'.repeat(20)}.4711.index`);
    mkdirSync(join(data, 'checkpoints'));
    writeFileSync(copy, '');
    // Two days on: the time of the last change to a file can't be set.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 86_400_000 });
    await housekeeping({ telemetryDays: 0, checkpointDays: 0 }, data, tmp());
    expect(existsSync(copy)).toBe(false);
  });

  it("tightens quail's data and config directories at startup", async () => {
    // Named like the real ones: the sweep only touches folders that are clearly quail's (see isQuailRoot).
    const data = mkdtempSync(join(tmpdir(), 'quail-data-'));
    const config = mkdtempSync(join(tmpdir(), 'quail-config-'));
    chmodSync(data, 0o755);
    chmodSync(config, 0o755);
    writeFileSync(join(data, 'history.jsonl'), '', { mode: 0o644 });
    await housekeeping({ telemetryDays: 0, checkpointDays: 0 }, data, config);
    expect(statSync(data).mode & 0o777).toBe(0o700);
    expect(statSync(config).mode & 0o777).toBe(0o700);
    expect(statSync(join(data, 'history.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('runs at most once a day', async () => {
    const data = tmp();
    mkdirSync(join(data, 'telemetry'));
    writeFileSync(join(data, 'telemetry', '2020-01-01.jsonl'), '');
    await housekeeping({ telemetryDays: 90, checkpointDays: 30 }, data, tmp());
    expect(existsSync(join(data, 'telemetry', '2020-01-01.jsonl'))).toBe(false);
    writeFileSync(join(data, 'telemetry', '2020-01-01.jsonl'), '');
    await housekeeping({ telemetryDays: 90, checkpointDays: 30 }, data, tmp());
    expect(existsSync(join(data, 'telemetry', '2020-01-01.jsonl'))).toBe(true); // skipped: ran today
  });
});
