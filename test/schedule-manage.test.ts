import { chmodSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { saveKey } from '../src/config/credentials';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { logPath, takeLock } from '../src/schedule/files';
import { agentPath, installAgent, readAgent } from '../src/schedule/launchd';
import { manageSchedules, noSchedulesHere, type Typed } from '../src/schedule/manage';
import { agentPlist, programIn } from '../src/schedule/plist';
import { NoProgram } from '../src/schedule/program';
import { closeDb, getDb } from '../src/store/db';
import { listSchedules, noteEnded, noteStarted } from '../src/store/schedules';
import { type FakeLaunchd, fakeLaunchd } from './fake-launchd';
import { tempDir } from './helpers';

let launchd: FakeLaunchd;
let typed: Typed;
const config = (over: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULTS), ...over });

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('manage'), 'quail'));
  vi.stubEnv('PATH', '/opt/x/bin:/usr/bin');
  for (const key of ['TINYFISH', 'OLLAMA', 'BRAVE', 'FIRECRAWL', 'OPENROUTER']) vi.stubEnv(`${key}_API_KEY`, '');
  launchd = fakeLaunchd();
  // Two programs that are there, so nothing of this Mac's own quail is looked at.
  typed = { command: 'quail schedule', launchd, program: () => ['/bin/sh', '/bin/cat'] };
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

const run = (...words: string[]) => manageSchedules(words, config(), typed);
/** The sentence an action answered with, marked when it was a refusal. */
const said = (...words: string[]) => {
  const outcome = run(...words);
  if ('rows' in outcome) throw new Error('it answered with the list');
  return `${outcome.ok ? '' : 'refused: '}${outcome.text}`;
};
const rows = (...words: string[]) => {
  const outcome = run(...words);
  if (!('rows' in outcome)) throw new Error(outcome.text);
  return outcome.rows;
};
const agents = () => (existsSync(launchd.folder) ? readdirSync(launchd.folder) : []);

describe('adding a schedule', () => {
  it('keeps the prompt in quail’s database, and tells launchd the program and the number', () => {
    expect(said('add', 'weekdays 8:00', 'What is <due> today?')).toMatch(/^Schedule 1 runs weekdays 8:00, next \S/);
    expect(listSchedules()).toMatchObject([{ id: 1, timing: 'weekdays 8:00', prompt: 'What is <due> today?' }]);
    const file = readAgent(launchd, 1) ?? '';
    expect(programIn(file)).toEqual(['/bin/sh', '/bin/cat', 'schedule', 'fire', '1']);
    expect(file).not.toMatch(/due/);
    expect(file).toContain('<string>/usr/bin:/bin:/usr/sbin:/sbin</string>');
    expect(launchd.loaded).toEqual(new Set(['fly.quail.schedule.1']));
    expect(statSync(logPath(1)).mode & 0o777).toBe(0o600);
  });

  it('reads what a slash command hands over in one piece', () => {
    expect(said('add "mon,thu 18:00" "Read @notes.txt"')).toMatch(/^Schedule 1 runs mon,thu 18:00/);
    expect(said('add hourly today')).toMatch(/^Schedule 2 runs hourly/);
    expect(listSchedules().map((s) => s.prompt)).toEqual(['Read @notes.txt', 'today']);
  });

  it('leaves nothing behind when launchd will not take it', () => {
    launchd.refuses.bootstrap = 'Bootstrap failed: 5: Input/output error';
    expect(said('add', 'hourly', 'news')).toMatch(
      /^refused: The schedule was not made\. macOS would not take the schedule/,
    );
    expect(listSchedules()).toEqual([]);
    expect(agents()).toEqual([]);
    expect(existsSync(logPath(1))).toBe(false);
    launchd.refuses = {};
    expect(said('add', 'hourly', 'news')).toMatch(/^Schedule 2 runs/); // 1 was given out
  });

  it('says launchd’s reason first when taking it back fails too, and then what stayed', () => {
    // Nothing in the folder can be removed, and no row either.
    const refuse = launchd.launchctl;
    launchd.launchctl = (args) => {
      if (args[0] === 'bootstrap') chmodSync(launchd.folder, 0o500);
      return refuse(args);
    };
    launchd.refuses.bootstrap = 'Bootstrap failed: 5: Input/output error';
    getDb().exec("CREATE TRIGGER full BEFORE DELETE ON schedules BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
    const answer = said('add', 'hourly', 'news');
    chmodSync(launchd.folder, 0o700);
    expect(answer).toMatch(
      /^refused: The schedule was not made\. macOS would not take the schedule \(Bootstrap failed/,
    );
    expect(answer).toMatch(/still in the list: remove it with quail schedule rm 1\b/);
    expect(answer).toContain(agentPath(launchd, 1));
  });

  it('says to try it now, while its owner is there to answer macOS', () => {
    expect(said('add', 'hourly', 'news')).toMatch(/quail schedule run 1\b.*macOS.* node/);
    typed = { ...typed, command: '/schedule' };
    expect(said('add', 'hourly', 'news')).toContain('/schedule run 2');
  });

  it('leaves nothing behind when there is no program to run', () => {
    const none = () => {
      throw new NoProgram('Run `npm link` first.');
    };
    typed = { ...typed, program: none };
    expect(said('add', 'hourly', 'news')).toBe('refused: The schedule was not made. Run `npm link` first.');
    expect(listSchedules()).toEqual([]);
    expect(launchd.calls).toEqual([]);
  });

  it('is refused with the examples when the time or the prompt is missing', () => {
    expect(said('add', 'weekday 8:00', 'news')).toMatch(
      /^refused: "weekday 8:00" is not a time quail knows\. Use one of: hourly/,
    );
    expect(said('add', 'daily 8:00')).toMatch(/^refused: Say what to ask after the time/);
    expect(launchd.calls).toEqual([]);
  });

  it('says which key the run will not have', () => {
    vi.stubEnv('TINYFISH_API_KEY', 'k');
    expect(said('add', 'hourly', 'news')).toMatch(/It won't have TINYFISH_API_KEY, .* `quail setup tinyfish`/);
    saveKey('tinyfish', 'k');
    expect(said('add', 'hourly', 'news')).not.toMatch(/TINYFISH/);
    setProviders(DEFAULT_PROVIDERS);
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    const hosted = config({ models: { ...DEFAULTS.models, chat: 'openrouter/a/b' } });
    expect(manageSchedules(['add', 'hourly', 'news'], hosted, typed)).toMatchObject({
      text: expect.stringMatching(/It won't have OPENROUTER_API_KEY, .* `quail setup openrouter`/),
    });
    saveKey('tinyfish', undefined);
  });
});

describe('a web search key that only the shell has', () => {
  const added = (provider: string) => {
    const web = { ...DEFAULTS.web, provider: provider as 'auto' };
    const outcome = manageSchedules(['add', 'hourly', 'news'], config({ web }), typed);
    return 'rows' in outcome ? '' : outcome.text;
  };
  afterEach(() => saveKey('tinyfish', undefined));

  it('is named for the provider that is set, with the setting that helps', () => {
    vi.stubEnv('BRAVE_API_KEY', 'k');
    expect(added('brave')).toMatch(
      /won't have BRAVE_API_KEY.*can't search the web.*`quail config set web\.provider auto`/,
    );
    expect(added('brave')).toMatch(/`quail setup tinyfish`/);
    saveKey('tinyfish', 'k');
    expect(added('brave')).toMatch(/won't have BRAVE_API_KEY.*`quail config set web\.provider auto`/);
    expect(added('brave')).not.toMatch(/quail setup/);
  });

  it('is no loss of the search when quail picks the provider itself', () => {
    vi.stubEnv('FIRECRAWL_API_KEY', 'k');
    expect(added('auto')).toMatch(/won't have FIRECRAWL_API_KEY.*another provider/);
    expect(added('auto')).not.toMatch(/can't search/);
    saveKey('tinyfish', 'k');
    expect(added('auto')).not.toMatch(/FIRECRAWL/);
    expect(added('none')).not.toMatch(/API_KEY/);
  });
});

describe('the list', () => {
  it('has when each runs next and how it went last', () => {
    run('add', 'hourly', 'a\nb');
    run('add', 'daily 8:00', 'c');
    run('add', 'daily 9:00', 'd');
    noteStarted(1);
    noteEnded(1, { session: 'abcdef0123' });
    noteStarted(2);
    noteEnded(2, { failure: 'llama-server is not installed.' });
    noteStarted(3); // and then the Mac lost its power
    expect(rows()).toEqual(rows('list'));
    expect(rows()).toMatchObject([
      { id: 1, prompt: 'a b', next: expect.stringMatching(/^next /), last: expect.stringMatching(/^answered /) },
      { id: 2, last: expect.stringMatching(/^failed .*: llama-server is not installed\.$/), wrong: true },
      { id: 3, last: expect.stringMatching(/^stopped before it finished, /), wrong: true },
    ]);
    expect(rows()[0]).toMatchObject({ session: 'abcdef0123', wrong: false });
    const lock = takeLock(3);
    expect(rows()[2]).toMatchObject({ last: expect.stringMatching(/^running since /), wrong: false });
    lock?.release();
    expect(launchd.calls.filter((c) => !c.startsWith('bootstrap'))).toEqual([]);
  });

  it('says when macOS lost a schedule, or the program has moved', () => {
    run('add', 'hourly', 'a');
    typed = { ...typed, program: () => ['/bin/sh', '/gone/quail.js'] };
    run('add', 'hourly', 'b');
    unlinkSync(agentPath(launchd, 1));
    expect(rows()).toMatchObject([
      { next: expect.stringMatching(/its file is gone from ~\/Library\/LaunchAgents/), wrong: true },
      { next: 'the program it runs is not there any more (/gone/quail.js)', wrong: true },
    ]);
  });
});

describe('removing a schedule', () => {
  it('removes that one, and never gives its number to another', () => {
    run('add', 'hourly', 'a');
    run('add', 'hourly', 'b');
    expect(said('rm', '1')).toMatch(/^Schedule 1 is removed\./);
    expect(agents()).toEqual(['fly.quail.schedule.2.plist']);
    expect(launchd.loaded).toEqual(new Set(['fly.quail.schedule.2']));
    expect(existsSync(logPath(1))).toBe(false);
    run('add', 'hourly', 'c');
    expect(rows().map((r) => [r.id, r.prompt])).toEqual([
      [2, 'b'],
      [3, 'c'],
    ]);
    expect(said('rm', '1')).toBe('refused: There is no schedule 1. quail schedule lists them.');
    expect(rows()).toHaveLength(2);
  });

  it('works when the file, the agent or the row is gone already', () => {
    for (const _ of [1, 2, 3]) run('add', 'hourly', 'a');
    unlinkSync(agentPath(launchd, 1));
    expect(said('rm', '1')).toMatch(/^Schedule 1 is removed/);
    launchd.loaded.delete('fly.quail.schedule.2');
    expect(said('rm', '#2')).toMatch(/^Schedule 2 is removed/);
    vi.stubEnv('QUAIL_DB', join(tempDir('other-db'), 'q.db'));
    closeDb();
    expect(rows()).toEqual([]);
    expect(said('rm', '3')).toMatch(/^Schedule 3 is removed/);
    expect(agents()).toEqual([]);
    expect(launchd.loaded.size).toBe(0);
  });

  it('leaves the schedule another data folder has under the number', () => {
    const file = { label: 'x', program: ['/bin/sh'], env: {}, folder: '/', intervals: [{ Minute: 0 }] };
    installAgent(launchd, 5, agentPlist({ ...file, log: '/elsewhere/schedules/5.log' }));
    expect(said('rm', '5')).toMatch(/^refused: There is no schedule 5/);
    expect(agents()).toEqual(['fly.quail.schedule.5.plist']);
    expect(said('add', 'hourly', 'a')).toMatch(/^Schedule 6 /);
  });

  it.each([[[]], [['x']], [['1', '2']], [['0']], [['1.5']], [['all']]])('asks for one number: %j', (words) => {
    run('add', 'hourly', 'a');
    expect(said('rm', ...words)).toBe('refused: Give one number from the list. quail schedule shows it.');
    expect(rows()).toHaveLength(1);
  });
});

describe('running a schedule now', () => {
  it('has launchd start it', () => {
    run('add', 'daily 8:00', 'a');
    expect(said('run', '1')).toBe('Schedule 1 has started. A notification says when it has answered.');
    expect(launchd.calls.at(-1)).toBe('kickstart gui/501/fly.quail.schedule.1');
    const quiet = config({ ui: { ...DEFAULTS.ui, notify: false } });
    expect(manageSchedules(['run 1'], quiet, typed)).toMatchObject({
      text: expect.stringContaining('quail schedule says'),
    });
  });

  it('says why it can’t', () => {
    expect(said('run', '1')).toMatch(/^refused: There is no schedule 1/);
    for (const _ of [1, 2]) run('add', 'daily 8:00', 'a');
    const lock = takeLock(1);
    expect(said('run', '1')).toBe('refused: Schedule 1 is running already.');
    lock?.release();
    launchd.loaded.clear();
    expect(said('run', '1')).toMatch(
      /^refused: macOS would not start schedule 1 .* quail schedule rm 1 and add it again/,
    );
    unlinkSync(agentPath(launchd, 2));
    expect(said('run', '2')).toMatch(/^refused: Schedule 2 can't run: its file is gone/);
  });
});

describe('the words after schedule', () => {
  it.each([['fire', '1'], ['delete', '1'], ['add2'], ['list', 'all'], ['what is on today?']])(
    'that name nothing it does are answered with what it does: %j',
    (...words) => {
      expect(said(...words)).toMatch(/^refused: Use quail schedule for the list, quail schedule add "weekdays 8:00"/);
    },
  );

  it('mean nothing on a computer without launchd', () => {
    expect(noSchedulesHere('linux')).toMatch(/^Schedules run on a Mac/);
    expect(noSchedulesHere('darwin')).toBeUndefined();
  });
});

it('keeps the prompt out of every file it writes', () => {
  run('add', 'hourly', 'secret words');
  expect(readFileSync(agentPath(launchd, 1), 'utf8') + readFileSync(logPath(1), 'utf8')).not.toContain('secret words');
});
