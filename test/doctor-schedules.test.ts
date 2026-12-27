import { chmodSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { schedulesCheck } from '../src/doctor/schedules';
import { dbPath } from '../src/paths';
import { agentPath, installAgent, removeAgent } from '../src/schedule/launchd';
import { manageSchedules } from '../src/schedule/manage';
import { closeDb } from '../src/store/db';
import * as schedules from '../src/store/schedules';
import { noteEnded, noteStarted } from '../src/store/schedules';
import { type FakeLaunchd, fakeLaunchd } from './fake-launchd';
import { tempDir } from './helpers';

let launchd: FakeLaunchd;
let quail: string;

beforeEach(() => {
  const home = tempDir('doctor-schedules');
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data'));
  launchd = fakeLaunchd();
  quail = join(home, 'quail');
  writeFileSync(quail, '');
  chmodSync(quail, 0o755);
});
afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  vi.unstubAllEnvs();
});

function add(...when: string[]): void {
  const typed = { command: 'quail schedule' as const, launchd, program: () => ['/bin/sh', quail] as [string, string] };
  for (const words of when) {
    const outcome = manageSchedules(['add', words, 'What is due?'], structuredClone(DEFAULTS), typed);
    expect(outcome).toMatchObject({ ok: true });
  }
}
const check = (at: 'terminal' | 'app' | 'web' = 'terminal', platform: NodeJS.Platform = 'darwin') =>
  schedulesCheck(at, { platform, launchd });

describe('schedules in quail doctor', () => {
  it('says nothing without any, and makes no database to find that out', () => {
    expect(check()).toEqual([]);
    expect(existsSync(dbPath())).toBe(false);
  });

  it('counts those that are well on one line', () => {
    add('hourly', 'daily 8:00');
    expect(check()).toEqual([{ name: 'schedules', status: 'ok', detail: '2, all known to macOS' }]);
  });

  it('is left out where no schedule runs', () => {
    add('hourly');
    expect(check('web')).toEqual([]);
    expect(check('terminal', 'linux')).toEqual([]);
  });

  it('names one whose file is gone, one macOS has not loaded, and one whose program has moved', () => {
    add('hourly', 'daily 8:00', 'daily 9:00');
    unlinkSync(agentPath(launchd, 1));
    launchd.loaded.delete('fly.quail.schedule.2');
    expect(check()).toEqual([
      {
        ...{
          name: 'schedules',
          status: 'warn',
          detail: expect.stringMatching(/^1 \(hourly\): its file is gone from ~/),
        },
        fix: 'Remove it with `quail schedule rm 1`, then add it again',
      },
      {
        ...{
          name: 'schedules',
          status: 'warn',
          detail: expect.stringMatching(/^2 \(daily 8:00\): macOS has not loaded/),
        },
        fix: expect.stringMatching(/Login Items.*`quail schedule rm 2`/),
      },
    ]);
    unlinkSync(quail);
    expect(check('app').at(-1)).toEqual({
      ...{ name: 'schedules', status: 'warn', detail: expect.stringMatching(/^3 .*the program it runs is not there/) },
      fix: 'Remove it with `/schedule rm 3`, then add it again',
    });
    removeAgent(launchd, 3);
    expect(check()).toHaveLength(3);
  });

  it('names one that is not in the database any more, and how to take it off the Mac', () => {
    add('hourly', 'daily 8:00');
    closeDb();
    for (const end of ['', '-wal', '-shm']) rmSync(`${dbPath()}${end}`, { force: true });
    // One of another data folder's is none of this quail's business.
    installAgent(launchd, 9, readFileSync(agentPath(launchd, 1), 'utf8').replace('/1.log', '/elsewhere/1.log'));
    const lost = (id: number) => ({
      ...{ name: 'schedules', status: 'warn' },
      detail: `${id}: it is not in quail's database any more, so it can't run`,
      fix: `Remove it with \`quail schedule rm ${id}\`, then add it again`,
    });
    expect(check()).toEqual([lost(1), lost(2)]);
    expect(existsSync(dbPath())).toBe(false);
    const typed = { command: 'quail schedule' as const, launchd, program: () => ['/bin/sh', quail] };
    expect(manageSchedules(['rm', '1'], structuredClone(DEFAULTS), typed)).toMatchObject({ ok: true });
    expect(check()).toEqual([lost(2)]);
  });

  it('says nothing of that when the database can’t be read', () => {
    add('hourly');
    closeDb();
    vi.spyOn(schedules, 'listSchedules').mockImplementation(() => {
      throw new Error('not a database');
    });
    expect(check()).toEqual([]);
  });

  it('names one whose last run failed or was cut off, with the reason', () => {
    add('hourly', 'daily 8:00');
    noteStarted(1);
    noteEnded(1, { failure: 'Ollama is not running.' });
    noteStarted(2);
    expect(check()).toEqual([
      {
        ...{ name: 'schedules', status: 'warn', detail: expect.stringMatching(/^1 \(hourly\): failed .*: Ollama is/) },
        fix: 'Once that is put right, `quail schedule run 1` tries it again',
      },
      {
        ...{ name: 'schedules', status: 'warn', detail: expect.stringMatching(/^2 .*: stopped before it finished/) },
        fix: '`quail schedule run 2` tries it again',
      },
    ]);
  });
});
