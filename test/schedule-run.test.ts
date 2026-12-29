import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { captureFromSession } from '../src/memory/capture';
import { createSession } from '../src/modes';
import { appendPrivateFile } from '../src/privatefs';
import { logPath, takeLock } from '../src/schedule/files';
import { installAgent } from '../src/schedule/launchd';
import { fireSchedule, type RunParts } from '../src/schedule/run';
import { shutdown } from '../src/shutdown';
import { closeDb, getDb, listSessions, loadSession, unseenSessions } from '../src/store/db';
import { capturedUpto } from '../src/store/memory';
import { addSchedule, deleteSchedule, scheduleById } from '../src/store/schedules';
import { type FakeLaunchd, fakeLaunchd } from './fake-launchd';
import { FakeOllama, held } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

// The briefing reads the Mac's own Calendar and Reminders.
const briefedFor = vi.hoisted(() => [] as unknown[]);
vi.mock('../src/today', () => ({
  briefingPrompt: async (_: unknown, asks?: { id: string }) => {
    briefedFor.push(asks?.id);
    return 'BRIEFING with @notes.txt in an event';
  },
}));

const fake = new FakeOllama();
let home: string;
let launchd: FakeLaunchd;
let shown: string[][];
let logged: string[];
let parts: RunParts;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => {
  fake.close();
});
beforeEach(() => {
  fake.reset();
  home = realTempDir('schedule-run');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
  launchd = fakeLaunchd();
  [shown, logged] = [[], []];
  parts = {
    ...{ launchd, limitMs: 60_000, waitMs: 200, lookMs: 20 },
    notify: (...said) => !!shown.push(said),
    log: (line) => logged.push(line),
  };
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

function config(over: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    startOllama: false,
    grounding: 'off',
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'small', fast: 'small', agent: 'small' },
    ...over,
  };
}

/** A schedule as `add` leaves it, without asking for a program. */
function schedule(prompt: string, timing = 'weekdays 8:00'): number {
  const id = addSchedule({ timing, prompt, above: 0 });
  installAgent(launchd, id, 'plist');
  launchd.calls = [];
  return id;
}

const agents = () => readdirSync(launchd.folder);
const sentTo = (n: number) => fake.requests[n].messages.findLast((m) => m.role === 'user')?.content ?? '';

describe('a run of a schedule', () => {
  it('answers in a new conversation, and says that it is there', async () => {
    const id = schedule("What's on today,\nand what is due?");
    fake.script = [{ content: 'Nothing is due.' }];
    await fireSchedule(config(), id, parts);

    const [saved] = listSessions();
    expect(listSessions()).toHaveLength(1);
    expect(saved.title).toMatch(/^What's on today, and what is due\? · .*20\d\d.*$/);
    const session = loadSession(saved.id);
    expect(session).toMatchObject({ mode: 'chat', cwd: home });
    expect(session?.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Nothing is due.' });
    expect(scheduleById(id)).toMatchObject({ failure: null, session: saved.id });
    expect(scheduleById(id)?.ended).toBeGreaterThanOrEqual(scheduleById(id)?.started ?? 0);
    expect(shown).toEqual([
      [
        'quail',
        `Schedule ${id} (weekdays 8:00) has answered. The conversation is in your list (quail -r ${saved.id.slice(0, 8)}).`,
      ],
    ]);
    expect(launchd.calls).toEqual([]);
  });

  it('leaves its answer marked as not seen, since nobody watched it come, and so for one that failed', async () => {
    fake.script = [{ content: 'Nothing is due.' }, { error: { status: 400, message: 'the model fell over' } }];
    await fireSchedule(config(), schedule('What is due?'), parts);
    const [answered] = listSessions();
    expect(unseenSessions().map((s) => s.id)).toEqual([answered.id]);
    await fireSchedule(config(), schedule('And tomorrow?'), parts);
    expect(
      unseenSessions()
        .map((s) => s.id)
        .sort(),
    ).toEqual(
      listSessions()
        .map((s) => s.id)
        .sort(),
    );
    expect(listSessions()).toHaveLength(2);
  });

  it('reads nothing its prompt names, and runs nothing in it', async () => {
    writeFileSync(join(home, 'notes.txt'), 'THE NOTES');
    for (const prompt of ['Summarise @notes.txt', '/clear', '!touch ran', '@~/notes.txt']) {
      const id = schedule(prompt);
      fake.script = [{ content: 'ok' }];
      await fireSchedule(config(), id, parts);
      expect(sentTo(fake.requests.length - 1)).toContain(prompt);
      expect(sentTo(fake.requests.length - 1)).not.toContain('THE NOTES');
    }
    expect(readdirSync(home)).not.toContain('ran');
    expect(listSessions()).toHaveLength(4);
  });

  it('saves nothing the model asks to save, though the folder and the config allow it', async () => {
    mkdirSync(join(home, '.quail'));
    writeFileSync(join(home, '.quail', 'settings.toml'), '[permissions]\nallow = ["todos", "run_command(*)"]\n');
    const id = schedule('Remember the milk');
    fake.script = [
      { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch ran' } } }] },
      { content: 'Buy milk yourself.' },
    ];
    const allowed = config({ autoApprove: true });
    allowed.permissions.allow = ['run_command(*)'];
    await fireSchedule(allowed, id, parts);
    expect(readdirSync(home)).not.toContain('ran');
    expect(scheduleById(id)?.failure).toBeNull();
  });

  it('gives the briefing for `today` alone', async () => {
    const id = schedule('Today');
    fake.script = [{ content: 'Good morning.' }];
    await fireSchedule(config({ grounding: 'always' }), id, parts);
    expect(fake.requests).toHaveLength(1); // no search was planned first
    expect(sentTo(0)).toContain('BRIEFING with @notes.txt');
    const [saved] = listSessions();
    expect(briefedFor).toEqual([saved.id]); // whose model gets the owner's calendar depends on it
    expect(saved.title).toMatch(/^Today · /);
    expect(loadSession(saved.id)?.messages[0]).toMatchObject({ label: 'Today' });
  });

  it('leaves nothing for memory to learn from, now or when the conversation is only opened again', async () => {
    const id = schedule('I am a vegetarian, what is for dinner?');
    fake.script = [{ content: 'Soup.' }];
    const auto = config();
    auto.memory.capture = 'auto';
    await fireSchedule(auto, id, parts);
    const [saved] = listSessions();
    const messages = loadSession(saved.id)?.messages ?? [];
    expect(messages.length).toBeGreaterThan(1);
    expect(capturedUpto(saved.id)).toBe(messages.length);
    const asked = fake.requests.length;
    expect(await captureFromSession(auto, { id: saved.id, messages } as never)).toEqual([]);
    expect(fake.requests).toHaveLength(asked);
  });

  it('is an ordinary conversation once its owner goes on with it', async () => {
    const id = schedule('hello');
    fake.script = [{ content: 'Hi.' }];
    await fireSchedule(config(), id, parts);
    const saved = loadSession(listSessions()[0].id);
    const session = createSession({
      config: config(),
      mode: 'chat',
      cwd: home,
      id: saved?.id,
      messages: saved?.messages,
    });
    expect(session.unattended).toBe(false);
    expect(session.tools.map((t) => t.name)).toContain('run_command');
  });
});

describe('a run that fails', () => {
  const failure = (id: number) => scheduleById(id)?.failure;

  it('says why the model can’t run', async () => {
    const id = schedule('hello');
    const models = { ...config().models, chat: 'missing' };
    await fireSchedule(config({ models }), id, parts);
    expect(failure(id)).toMatch(/^Model missing isn't installed\. Pull it with ollama pull missing/);
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(/^Schedule 1 \(weekdays 8:00\) failed: Model missing isn't installed/);
    expect(shown[0][1]).not.toContain('\n');
    expect(listSessions()).toEqual([]);
    expect(scheduleById(id)?.session).toBeNull();
  });

  it('says why the turn ended, and keeps what there is of the conversation', async () => {
    const id = schedule('hello');
    fake.script = [{ error: { status: 400, message: 'the prompt is\u001b]0;x\u0007 too odd' } }];
    await fireSchedule(config(), id, parts);
    expect(failure(id)).toMatch(/the prompt is.* too odd/);
    expect(failure(id)).not.toMatch(/\p{Cc}/u);
    expect(listSessions()).toHaveLength(1);
    expect(shown[0][1]).toMatch(/failed: /);
  });

  it('says what is wrong with the config, which it doesn’t run without', async () => {
    const id = schedule('hello');
    await fireSchedule(config({ configError: 'config.toml, line 3: a quote is missing.' }), id, parts);
    expect(shown).toEqual([
      ['quail', `Schedule ${id} (weekdays 8:00) failed: config.toml, line 3: a quote is missing.`],
    ]);
    expect(fake.requests).toEqual([]);
  });

  it('is stopped when it takes too long', async () => {
    const id = schedule('hello');
    fake.script = [{ hang: true }];
    await fireSchedule(config(), id, { ...parts, limitMs: 300 });
    expect(failure(id)).toMatch(/^It took longer than/);
  });

  it('that quail is stopped in says so on the way out', async () => {
    const id = schedule('hello');
    const wait = held();
    fake.script = [{ content: 'late', until: wait.until }];
    const running = fireSchedule(config(), id, parts);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    shutdown.run(); // what SIGTERM runs, at logout
    expect(failure(id)).toBe('It was stopped before it finished.');
    expect(shown).toEqual([['quail', 'Schedule 1 (weekdays 8:00) failed: It was stopped before it finished.']]);
    wait.release();
    await running;
    expect(shown).toHaveLength(1);
  });

  it('shows nothing when notifications are off, and is in the list all the same', async () => {
    const id = schedule('hello');
    await fireSchedule(config({ ui: { ...DEFAULTS.ui, notify: false }, configError: 'No.' }), id, parts);
    expect(shown).toEqual([]);
    expect(failure(id)).toBe('No.');
    expect(logged.at(-1)).toMatch(/failed: No\./);
  });
});

/** Has the database refuse `what`, as a full disk would. */
const refuse = (what: string) =>
  getDb().exec(`CREATE TRIGGER full BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`);

describe('a run that can’t be kept', () => {
  it('has failed when its conversation could not be saved, and names none', async () => {
    const id = schedule('hello');
    refuse('INSERT ON sessions');
    fake.script = [{ content: 'Hi.' }];
    await fireSchedule(config(), id, parts);
    expect(listSessions()).toEqual([]);
    expect(scheduleById(id)?.failure).toMatch(/could not be saved.*the disk is full/);
    expect(scheduleById(id)?.session).toBeNull();
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(/failed: .*could not be saved/);
    expect(shown[0][1]).not.toContain('quail -r');
  });

  it('has failed when only the question was saved', async () => {
    const id = schedule('hello');
    const wait = held();
    fake.script = [{ content: 'Hi.', until: wait.until }];
    const running = fireSchedule(config(), id, parts);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    refuse('UPDATE OF messages ON sessions');
    wait.release();
    await running;
    expect(scheduleById(id)?.failure).toMatch(/could not be saved/);
    expect(shown[0][1]).toMatch(/failed: /);
  });

  it('is told to the owner though the schedule’s row can’t be written', async () => {
    const id = schedule('hello');
    refuse('UPDATE ON schedules WHEN NEW.ended IS NOT NULL');
    fake.script = [{ content: 'Hi.' }];
    await fireSchedule(config(), id, parts);
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(/has answered/);
    expect(logged.join('\n')).toMatch(/the disk is full/);
  });

  it('is told to the owner though nothing at all can be written', async () => {
    const id = schedule('hello');
    refuse('UPDATE ON schedules');
    await fireSchedule(config(), id, parts);
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(/failed: .*the disk is full/);
  });
});

describe('a run whose schedule isn’t in the database', () => {
  /** The database is replaced by a new one, as when quail.db is deleted or put back from an old copy. */
  const replaceDb = () => {
    closeDb();
    for (const end of ['', '-wal', '-shm']) rmSync(join(home, 'data', 'quail', `quail.db${end}`), { force: true });
  };

  it('tells the owner, who did not remove it, and only then takes its agent away', async () => {
    const id = schedule('hello');
    replaceDb();
    await fireSchedule(config(), id, { ...parts, notify: () => false });
    expect(agents()).toEqual([`fly.quail.schedule.${id}.plist`]);
    await fireSchedule(config({ ui: { ...DEFAULTS.ui, notify: false } }), id, parts);
    expect(shown).toEqual([]);
    expect(agents()).toEqual([`fly.quail.schedule.${id}.plist`]);
    await fireSchedule(config(), id, parts);
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(new RegExp(`^Schedule ${id} .*not in quail's database.*quail schedule add`));
    expect(agents()).toEqual([]);
  });

  it('says it in the log once when it can’t be shown, and never that the agent is gone while it is there', async () => {
    const id = schedule('hello');
    replaceDb();
    const kept: RunParts = { ...parts, log: (line) => appendPrivateFile(logPath(id), `${line}\n`) };
    const quiet = config({ ui: { ...DEFAULTS.ui, notify: false } });
    for (const _ of [1, 2, 3]) await fireSchedule(quiet, id, kept);
    const lines = readFileSync(logPath(id), 'utf8').trim().split('\n');
    expect(lines).toEqual([
      `Schedule ${id} can't run any more: it is not in quail's database. Make it again with quail schedule add.`,
    ]);
    expect(agents()).toEqual([`fly.quail.schedule.${id}.plist`]);
  });

  it('tells the owner too when the new database has given out higher numbers', async () => {
    const id = schedule('hello');
    replaceDb();
    const next = addSchedule({ timing: 'hourly', prompt: 'x', above: id });
    deleteSchedule(next);
    await fireSchedule(config(), id, parts);
    expect(shown).toHaveLength(1);
  });
});

describe('a run that should not be', () => {
  it('waits for nothing and says nothing while another run of the schedule goes on', async () => {
    const id = schedule('hello');
    const lock = takeLock(id);
    await fireSchedule(config(), id, parts);
    expect(fake.requests).toEqual([]);
    expect(shown).toEqual([]);
    expect(scheduleById(id)?.started).toBeNull();
    expect(logged).toEqual([`Schedule ${id} (weekdays 8:00) is still running, so this run was left out.`]);
    lock?.release();
  }, 10_000);

  it('cleans up after a schedule that is gone, without a word', async () => {
    const id = schedule('hello');
    deleteSchedule(id);
    await fireSchedule(config(), id, parts);
    expect(agents()).toEqual([]);
    expect(launchd.loaded.size).toBe(0);
    expect(shown).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it('says nothing when the schedule was removed while it ran', async () => {
    const id = schedule('hello');
    const wait = held();
    fake.script = [{ content: 'late', until: wait.until }];
    const running = fireSchedule(config(), id, parts);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    deleteSchedule(id);
    wait.release();
    await running;
    expect(shown).toEqual([]);
    expect(agents()).toEqual([]);
  });

  it('keeps the agents when the database was damaged and set aside', async () => {
    const id = schedule('hello');
    closeDb();
    writeFileSync(join(home, 'data', 'quail', 'quail.db'), 'not a database '.repeat(500));
    await fireSchedule(config(), id, parts);
    expect(agents()).toEqual([`fly.quail.schedule.${id}.plist`]);
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toMatch(/^Schedule 1 didn't run: /);
  });
});

it('keeps its log in quail’s own folder', () => {
  expect(logPath(1)).toBe(join(home, 'data', 'quail', 'schedules', '1.log'));
});
