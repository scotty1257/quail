import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRunning, logPath, makeLog, removeFiles, takeLock, trimLog } from '../src/schedule/files';
import { closeDb } from '../src/store/db';
import {
  addSchedule,
  deleteSchedule,
  listSchedules,
  noteEnded,
  noteStarted,
  scheduleById,
} from '../src/store/schedules';
import { tempDir } from './helpers';

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('schedules'), 'quail'));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

const add = (prompt: string, above = 0) => addSchedule({ timing: 'hourly', prompt, above });

describe('the schedules in the database', () => {
  it('are listed in the order they were made, under numbers that are never given out twice', () => {
    expect([add('a'), add('b'), add('c')]).toEqual([1, 2, 3]);
    deleteSchedule(3);
    deleteSchedule(1);
    expect(add('d')).toBe(4);
    expect(listSchedules().map((s) => [s.id, s.prompt])).toEqual([
      [2, 'b'],
      [4, 'd'],
    ]);
  });

  it('get a number above those launchd has a file for, which another database gave out', () => {
    expect(add('a', 7)).toBe(8);
    expect(add('b', 2)).toBe(9);
  });

  it('keep how the last run went, and forget it when the next begins', () => {
    const id = add('a');
    expect(scheduleById(id)).toMatchObject({ started: null, ended: null, failure: null, session: null });
    noteStarted(id, 100);
    expect(scheduleById(id)).toMatchObject({ started: 100, ended: null });
    expect(noteEnded(id, { failure: 'no server', session: 'abc' }, 200)).toBe(true);
    expect(scheduleById(id)).toMatchObject({ started: 100, ended: 200, failure: 'no server', session: 'abc' });
    noteStarted(id, 300);
    expect(scheduleById(id)).toMatchObject({ started: 300, ended: null, failure: null, session: null });
    expect(noteEnded(id, {}, 400)).toBe(true);
    expect(scheduleById(id)).toMatchObject({ ended: 400, failure: null });
  });

  it('say so when the schedule was removed while it ran', () => {
    const id = add('a');
    noteStarted(id);
    expect(deleteSchedule(id)).toBe(true);
    expect(noteEnded(id, {})).toBe(false);
    expect(deleteSchedule(id)).toBe(false);
    expect(scheduleById(id)).toBeUndefined();
  });
});

describe('the log of a schedule', () => {
  it('is its owner’s alone, and is cut to its end once it has grown', () => {
    makeLog(1);
    const path = logPath(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, 'short\n');
    trimLog(1);
    expect(statSync(path).size).toBe(6);
    const inode = statSync(path).ino;
    writeFileSync(path, 'a line of text é\n'.repeat(40_000));
    trimLog(1);
    expect(statSync(path).size).toBeLessThanOrEqual(64 * 1024);
    expect(statSync(path).size).toBeGreaterThan(60 * 1024);
    expect(statSync(path).ino).toBe(inode); // launchd has this very file open
  });

  it('that is missing stops nothing', () => {
    trimLog(9);
    removeFiles(9);
    expect(existsSync(logPath(9))).toBe(false);
  });
});

describe('the lock of a schedule', () => {
  it('is held by one run at a time, for each schedule', () => {
    expect(isRunning(1)).toBe(false);
    const lock = takeLock(1);
    expect(lock).toBeDefined();
    expect(isRunning(1)).toBe(true);
    expect(takeLock(1, 0)).toBeUndefined();
    const other = takeLock(2, 0);
    expect(other).toBeDefined();
    other?.release();
    lock?.release();
    expect(isRunning(1)).toBe(false);
    takeLock(1)?.release();
  });

  it('is held against another process, and let go of when that one is killed', async () => {
    takeLock(1)?.release(); // makes the folder and the file
    const path = logPath(1).replace(/\.log$/, '.lock');
    const holder = spawn(process.execPath, [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(process.argv[1]);
       db.exec('BEGIN EXCLUSIVE');
       console.log('held');
       setInterval(() => {}, 1000);`,
      path,
    ]);
    try {
      await once(holder.stdout, 'data');
      expect(isRunning(1)).toBe(true);
      expect(takeLock(1, 0)).toBeUndefined();
      holder.kill('SIGKILL');
      await once(holder, 'exit');
      const lock = takeLock(1);
      expect(lock).toBeDefined();
      lock?.release();
    } finally {
      holder.kill('SIGKILL');
    }
  });
});
