import { chmodSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { takeLock } from '../src/schedule/files';
import { agentPath, readAgent } from '../src/schedule/launchd';
import { addFromPage, manageSchedules, type Parts, removeFromPage, runFromPage } from '../src/schedule/manage';
import { programIn } from '../src/schedule/plist';
import { closeDb, getDb } from '../src/store/db';
import { listSchedules } from '../src/store/schedules';
import { type FakeLaunchd, fakeLaunchd } from './fake-launchd';
import { tempDir } from './helpers';

/*
 * What the settings page does with schedules: the same as `quail schedule`, from a form with two fields and from
 * buttons beside each question, so no sentence may tell the owner to type a command or name a number they don't see.
 */

let launchd: FakeLaunchd;
let mac: Parts;
const config = (over: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULTS), ...over });

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('schedule-page'), 'quail'));
  vi.stubEnv('PATH', '/opt/x/bin:/usr/bin');
  for (const key of ['TINYFISH', 'OLLAMA', 'BRAVE', 'FIRECRAWL', 'OPENROUTER']) vi.stubEnv(`${key}_API_KEY`, '');
  launchd = fakeLaunchd();
  mac = { launchd, program: () => ['/bin/sh', '/bin/cat'] };
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

const add = (when: string, question: string, over?: Partial<Config>) =>
  addFromPage({ when, question }, config(over), mac);
/** The sentence an action answered with, marked when it was a refusal. */
const said = (outcome: ReturnType<typeof addFromPage>) => {
  if ('refused' in outcome) throw new Error(`refused beside a field: ${JSON.stringify(outcome.refused)}`);
  return `${outcome.ok ? '' : 'refused: '}${outcome.text}`;
};
const agents = () => (existsSync(launchd.folder) ? readdirSync(launchd.folder) : []);

describe('adding a question from the form', () => {
  it('makes what `quail schedule add` makes', () => {
    add('Weekdays  08:00', 'What is <due> today?');
    manageSchedules(['add', 'weekdays 8:00', 'What is <due> today?'], config(), { ...mac, command: 'quail schedule' });
    const [page, typed] = listSchedules();
    expect(page).toMatchObject({ id: 1, timing: 'weekdays 8:00', prompt: 'What is <due> today?' });
    expect(typed).toMatchObject({ timing: page.timing, prompt: page.prompt });
    expect(programIn(readAgent(launchd, 1) ?? '')).toEqual(['/bin/sh', '/bin/cat', 'schedule', 'fire', '1']);
    expect(readAgent(launchd, 1)?.replaceAll('schedule.1', 'schedule.2').replaceAll('/1.log', '/2.log')).toBe(
      readAgent(launchd, 2)?.replace('<string>2</string>', '<string>1</string>'),
    );
    expect(launchd.loaded).toEqual(new Set(['fly.quail.schedule.1', 'fly.quail.schedule.2']));
  });

  it('takes the question as it is typed, quotes and lines and all', () => {
    const question = '"Quoted", then\n\nweekdays 8:00 on a line of its own';
    add('hourly', `  ${question}\n`);
    expect(listSchedules()[0].prompt).toBe(question);
  });

  it('says beside each field what it can’t read, and makes nothing', () => {
    expect(add('weekday 8:00', 'news')).toEqual({
      refused: {
        when: '"weekday 8:00" is not a time quail knows. Use one of: hourly, daily 8:00, weekdays 8:00, weekends 9:30, mon,thu 18:00.',
      },
    });
    expect(add('hourly', ' \n\u200b')).toEqual({ refused: { question: 'Say what to ask.' } });
    expect(add(' ', '')).toEqual({
      refused: { when: expect.stringMatching(/^Say when\. Use one of: hourly/), question: 'Say what to ask.' },
    });
    // A time and a question on one line are for a command, not for a field.
    expect(add('hourly news', 'news')).toHaveProperty('refused.when');
    expect(listSchedules()).toEqual([]);
    expect(launchd.calls).toEqual([]);
  });

  it('says when it runs, and to try it while the owner is there to answer macOS, with the button there is', () => {
    const text = said(add('weekdays 8:00', 'What is due?'));
    expect(text).toMatch(/^The question runs weekdays 8:00, next \S.*\. Each run answers in a new conversation\./);
    expect(text).toMatch(/Press Run now to try it: macOS may ask whether node may use Calendar/);
  });

  it('says which key a run will not have, though the app has it', () => {
    vi.stubEnv('BRAVE_API_KEY', 'x');
    const web = { ...DEFAULTS.web, provider: 'brave' as const };
    expect(said(add('hourly', 'news', { web }))).toMatch(
      /It won't have BRAVE_API_KEY, which only your Keychain or your shell has/,
    );
  });

  it('leaves nothing behind when launchd will not take it, and says why', () => {
    launchd.refuses.bootstrap = 'Bootstrap failed: 5: Input/output error';
    expect(said(add('hourly', 'news'))).toBe(
      'refused: The question was not added. macOS would not take the schedule (Bootstrap failed: 5: Input/output error).',
    );
    expect(listSchedules()).toEqual([]);
    expect(agents()).toEqual([]);
  });

  it('says what stayed when taking it back fails too', () => {
    const refuse = launchd.launchctl;
    launchd.launchctl = (args) => {
      if (args[0] === 'bootstrap') chmodSync(launchd.folder, 0o500);
      return refuse(args);
    };
    launchd.refuses.bootstrap = 'refused';
    getDb().exec("CREATE TRIGGER full BEFORE DELETE ON schedules BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
    const answer = said(add('hourly', 'news'));
    chmodSync(launchd.folder, 0o700);
    expect(answer).toMatch(/It is still in the list: remove it\. Its file is still there: delete /);
  });
});

describe('the buttons beside a question', () => {
  beforeEach(() => void add('daily 8:00', 'a'));

  it('has launchd start it', () => {
    expect(said(runFromPage(1, config(), mac))).toBe(
      'The question has started. A notification says when it has answered.',
    );
    expect(launchd.calls.at(-1)).toBe('kickstart gui/501/fly.quail.schedule.1');
    const quiet = config({ ui: { ...DEFAULTS.ui, notify: false } });
    expect(said(runFromPage(1, quiet, mac))).toBe('The question has started. The list says how it went.');
  });

  it('says why it can’t run', () => {
    const lock = takeLock(1);
    expect(said(runFromPage(1, config(), mac))).toBe('refused: The question is running already.');
    lock?.release();
    launchd.loaded.clear();
    expect(said(runFromPage(1, config(), mac))).toMatch(
      /^refused: macOS would not start the question \(.*\)\. Remove it and add it again\.$/,
    );
    unlinkSync(agentPath(launchd, 1));
    expect(said(runFromPage(1, config(), mac))).toMatch(
      /^refused: The question can't run: its file is gone .*\. Remove it and add it again\.$/,
    );
  });

  it('removes it', () => {
    expect(said(removeFromPage(1, mac))).toBe(
      'The question is removed. The conversations it made are still in your list.',
    );
    expect([listSchedules(), agents(), [...launchd.loaded]]).toEqual([[], [], []]);
  });

  it('says so when it is gone already', () => {
    removeFromPage(1, mac);
    const calls = launchd.calls.length;
    for (const outcome of [runFromPage(1, config(), mac), removeFromPage(1, mac)])
      expect(said(outcome)).toBe('refused: The question is not in the list any more.');
    expect(launchd.calls).toHaveLength(calls);
  });
});

it('never tells the page’s owner to type a command of the terminal’s, nor a number', () => {
  const texts = [said(add('hourly', 'a')), said(runFromPage(1, config(), mac)), said(removeFromPage(1, mac))];
  texts.push(said(removeFromPage(1, mac)));
  for (const text of texts) expect(text).not.toMatch(/quail schedule|\/schedule|schedule \d/i);
});
