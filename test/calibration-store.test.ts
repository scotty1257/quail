import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storedToggleUnsafe } from '../src/agent/think';
import {
  CALIBRATION_RECHECK_MS,
  calibration,
  recordColdPrefill,
  resetCalibrationCache,
  updateCalibration,
} from '../src/llm/calibration';

/** Another quail process writing calibration.json behind this one's in-memory copy. */
function otherProcessWrites(dir: string, models: Record<string, unknown>, mtime: Date) {
  const file = join(dir, 'calibration.json');
  writeFileSync(file, JSON.stringify({ version: 1, models }));
  utimesSync(file, mtime, mtime);
}

const onDisk = (dir: string) => JSON.parse(readFileSync(join(dir, 'calibration.json'), 'utf8')).models;

describe('calibration.json shared by several quail processes', () => {
  let dir: string;
  const t0 = new Date('2026-11-28T12:00:00Z');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quail-cal-'));
    vi.stubEnv('QUAIL_DATA_DIR', dir);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    resetCalibrationCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetCalibrationCache();
  });

  it('an update keeps what another process wrote after this one loaded the file', () => {
    updateCalibration('a', (c) => ({ ...c, coldPrefill: { tokPerMs: 1, samples: 1 } })); // this process loads and writes
    const mark = { breaksCache: true, hits: 2, measuredAt: t0.toISOString() };
    otherProcessWrites(
      dir,
      { a: { coldPrefill: { tokPerMs: 1, samples: 1 } }, 'gpt-oss:20b': { thinkToggle: mark } },
      t0,
    );
    recordColdPrefill('b', 1000, 100); // this process, with its stale copy, records something else
    const models = onDisk(dir);
    expect(models['gpt-oss:20b'].thinkToggle).toEqual(mark);
    expect(models.b.coldPrefill.samples).toBe(1);
    expect(models.a.coldPrefill.samples).toBe(1);
  });

  it('a lookup sees a mark another process made, once the file has changed and the recheck interval passed', () => {
    expect(storedToggleUnsafe('gpt-oss:20b')).toBe(false); // loads the (empty) store
    const mark = { breaksCache: true, hits: 2, measuredAt: t0.toISOString() };
    otherProcessWrites(dir, { 'gpt-oss:20b': { thinkToggle: mark } }, new Date(t0.getTime() + 1000));
    vi.setSystemTime(t0.getTime() + CALIBRATION_RECHECK_MS + 1);
    expect(storedToggleUnsafe('gpt-oss:20b')).toBe(true);
    expect(calibration('gpt-oss:20b').thinkToggle).toEqual(mark);
  });
});
