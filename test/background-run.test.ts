import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import chalk from 'chalk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type EffectSource, proposeCall } from '../src/autonomy/actions';
import type { BackgroundRun, DraftIntent, Piece, RunEnd } from '../src/autonomy/background';
import { fromSite, join, type Label, QUAIL_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { noteSpent } from '../src/background/budget';
import { runBackground } from '../src/background/run';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { beforeOf, jobRow } from '../src/keeper/earlier';
import type { NewItem } from '../src/keeper/types';
import { localProvider, setProviders } from '../src/llm/providers';
import { beforeModelUse, forgetUses, holdModel, processStart, restModel } from '../src/models/inuse';
import { createSession } from '../src/modes';
import { NOT_BUILT, PURPOSES, type PurposeSpec, SHARED_LINES } from '../src/modes/background';
import { dataDir, slotsDir } from '../src/paths';
import { addToInbox, wake } from '../src/store/assistant';
import { closeDb, getDb, latestSession, listSessions, loadSessionById } from '../src/store/db';
import { capturedUpto } from '../src/store/memory';
import { type ToolContext, type ToolDef, traitsFor } from '../src/tools/registry';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { aRun, backgroundConfigFor, backgroundHome, HERE, HOSTED, toFake } from './fakes/background';

/**
 * A run from its first message to its end. Only drafts are built, which have no tools, so `initiative` stands here for
 * the purposes to come, with three tools of its own beside some of quail's.
 */

type Asked = { thread: string; intent: DraftIntent; when?: string[] };
const PAGE = fromSite('tides.example');
const looked: { output: string; brings?: Label; isError: boolean } = {
  ...{ output: 'High water at 9.', brings: PAGE, isError: false },
};
/** What the test's own tools do. */
let look: (ctx: ToolContext) => Promise<typeof looked>;

const STAND_INS = [
  {
    name: 'look',
    description: 'Looks something up.',
    schema: z.object({ at: z.string().optional() }),
    risk: 'safe',
    traits: traitsFor({ readsOnly: () => true }),
    run: (_: unknown, ctx: ToolContext) => look(ctx),
  },
  {
    name: 'finish',
    description: 'Ends the run.',
    schema: z.object({ said: z.string() }),
    risk: 'safe',
    traits: traitsFor({ runRecord: true }),
    run: async ({ said }: { said: string }, ctx: ToolContext) => {
      ctx.background?.finish(said, { outcome: 'more', picks: [] });
      return { output: 'Finished.', brings: QUAIL_SAID };
    },
  },
  {
    name: 'draft_reply',
    description: 'Has a reply written.',
    schema: z.object({ thread: z.string(), intent: z.string(), when: z.array(z.string()), note: z.string() }).partial(),
    risk: 'safe',
    traits: traitsFor({ runRecord: true }),
    run: async ({ note, ...asked }: { note?: string } & Asked, ctx: ToolContext) => {
      const label = ctx.hasRead ?? QUAIL_SAID;
      const written = await ctx.background?.draft({ ...asked, ...(note && { note: { text: note, label } }) });
      return { output: JSON.stringify(written), brings: QUAIL_SAID };
    },
  },
] as unknown as ToolDef[];

vi.mock('../src/modes/background', async (real) => {
  const own = await real<typeof import('../src/modes/background')>();
  const specFor: typeof own.specFor = (purpose) => {
    const spec = own.specFor(purpose);
    return purpose === 'draft' ? spec : { ...spec, tools: [...spec.tools, ...STAND_INS] };
  };
  return { ...own, specFor };
});

/** Stands in for getting the model ready, for a test of a model that takes its time. */
let ready: ((model: string) => Promise<void>) | undefined;
vi.mock('../src/models/ready', async (real) => {
  const own = await real<typeof import('../src/models/ready')>();
  const readyModel: typeof own.readyModel = (config, model, o) => ready?.(model) ?? own.readyModel(config, model, o);
  return { ...own, readyModel };
});

/** Every session waits next to nothing before it asks a busy provider again. */
vi.mock('../src/modes', async (real) => {
  const own = await real<typeof import('../src/modes')>();
  const createSession: typeof own.createSession = (o) => Object.assign(own.createSession(o), { hostedRetryMs: 1 });
  return { ...own, createSession };
});

const near = new FakeOpenAI('llama');
const far = new FakeOpenAI('openai');
const built = PURPOSES as Record<string, PurposeSpec>;
const SOON = { waitMs: 200, lookMs: 10 };
let home: string;

beforeAll(async () => {
  await Promise.all([near.start(), far.start()]);
});
afterAll(() => {
  near.close();
  far.close();
});
beforeEach(() => {
  near.reset();
  far.reset();
  forgetUses();
  home = backgroundHome();
  built.initiative = {
    ...{ prompt: SHARED_LINES, steps: 6, lookups: 3 },
    tools: ['calculate', 'reminders', 'todos'],
  };
  look = async () => looked;
});
afterEach(() => {
  delete built.initiative;
  ready = undefined;
  near.routerModels = undefined;
  near.slotSavePath = undefined;
  closeDb();
  setProviders({});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const call = (name: string, args: Record<string, unknown> = {}) => ({ function: { name, arguments: args } });
const calls = (...of: ReturnType<typeof call>[]): Reply => ({ tool_calls: of });
const costing = (usd: number | undefined, reply: Reply): Reply => ({ ...reply, usage: { cost: usd } });
const finish = (said = 'All done.') => calls(call('finish', { said }));
const remind = (title = 'Call Ana') => call('reminders', { action: 'add', title, when: '2099-01-04 09:00' });

const mailLabel = (writer: string, ...readers: string[]): Label => ({
  writers: [writer as Label['writers'][number]],
  holds: { mail: readers },
});
const ANA = mailLabel('mail:ana@example.com', 'ana@example.com', 'me@example.com');
/** What a session has read that was given a mail of Ana's: a session begins with words of quail's own. */
const FROM_ANA = join(ANA, QUAIL_SAID);
const A_MAIL: Piece = { heading: 'A mail from ana@example.com, 27 December 14:02', text: 'Shall we?', label: ANA };
const initiative = (over: Partial<BackgroundRun> = {}) => aRun({ purpose: 'initiative', pieces: [A_MAIL], ...over });

const start = (run: BackgroundRun, config: Config = backgroundConfigFor(near), signal = new AbortController().signal) =>
  runBackground(config, run, { signal, patience: SOON });

/** The config of an owner whose assistant is on the hosted fake. */
function hostedConfig(over: Partial<Config> = {}): Config {
  toFake(far);
  const c = backgroundConfigFor(near, over);
  c.models.assistant = HOSTED;
  return c;
}

const rows = (sql: string, ...values: (string | number)[]) =>
  getDb()
    .prepare(sql)
    .all(...values)
    .map((row) => ({ ...row }));
const messagesOf = (server: FakeOpenAI, request: number) =>
  (server.requests[request] as { messages: { role: string; content: string }[] }).messages;
const newJob = (who?: 'person'): number => {
  wake('initiative', `about-${Math.random()}`, { due: 0, who });
  return Number(rows('SELECT max(id) AS id FROM jobs')[0].id);
};

describe('a run', () => {
  it('has its pieces in one message, and leaves its answer, its row and a conversation behind', async () => {
    near.script = [{ content: 'Dear Ana, yes.' }];
    const end = await start(aRun({ pieces: [A_MAIL], job: 7, ref: 'thread-1' }));
    expect(end).toEqual<RunEnd>({
      ...{ state: 'done', said: 'Dear Ana, yes.', leftOut: [], effects: [], turnedAway: 0, usd: 0 },
      label: FROM_ANA,
    });
    expect(messagesOf(near, 0)[1].content).toContain(`## ${A_MAIL.heading}\n<item>\nShall we?\n</item>`);
    const [saved] = rows('SELECT id, uid, title, purpose, label FROM sessions');
    expect(saved).toMatchObject({ title: A_MAIL.heading, purpose: 'draft' });
    expect(JSON.parse(String(saved.label))).toEqual(FROM_ANA);
    const [row] = rows('SELECT * FROM runs');
    expect(row).toMatchObject({
      ...{ id: 'run-1', job: 7, purpose: 'draft', ref: 'thread-1', model: HERE, state: 'done' },
      ...{ session: saved.uid, said: 'Dear Ana, yes.', problem: null, left_out: '[]' },
    });
    expect(JSON.parse(String(row.label))).toEqual(FROM_ANA);
    expect(Number(row.ended)).toBeGreaterThanOrEqual(Number(row.started));
    expect(rows('SELECT * FROM spending')).toEqual([]); // nothing on this Mac costs money
  });

  it('is in no list of the owner’s, and memory never reads it', async () => {
    near.script = [{ content: 'Dear Ana, yes.' }];
    await start(aRun({ pieces: [A_MAIL] }));
    expect(listSessions()).toEqual([]);
    expect(latestSession('chat', home)).toBeUndefined();
    const [{ id }] = rows('SELECT id FROM sessions');
    expect(capturedUpto(String(id))).toBe(loadSessionById(String(id))?.messages.length);
  });

  it('has one model for everything it does on this Mac, and none that is bigger', async () => {
    const config = backgroundConfigFor(near);
    config.models = { ...config.models, fast: 'near/magpie', heavy: 'near/magpie', assistant: 'near/ornith' };
    let models: Partial<Config['models']> = {};
    look = async (ctx) => {
      models = ctx.config.models;
      return looked;
    };
    near.script = [calls(call('look')), finish()];
    await start(initiative(), config);
    expect([models.fast, models.heavy]).toEqual(['near/ornith', '']);
    expect(config.models.fast).toBe('near/magpie');
  });

  it('is refused for a purpose that isn’t built, and leaves nothing', async () => {
    for (const purpose of ['mission', 'research', 'tidy', 'toString'] as BackgroundRun['purpose'][])
      expect(await start(aRun({ purpose }))).toMatchObject({ state: 'failed', problem: NOT_BUILT });
    expect(rows('SELECT * FROM runs')).toEqual([]);
    expect(near.requests).toEqual([]);
  });

  it('is on the assistant’s model, or on the chat’s when there is none or the feature wants that', async () => {
    const config = backgroundConfigFor(near);
    const modelOf = async (model?: BackgroundRun['model']) => {
      near.script = [{ content: 'Yes.' }];
      await start(aRun({ id: `run-${Math.random()}`, model }), config);
      return near.requests.at(-1)?.model;
    };
    expect(await modelOf()).toBe('ornith');
    config.models.assistant = 'near/magpie';
    expect([await modelOf(), await modelOf('assistant'), await modelOf('chat')]).toEqual([
      ...['magpie', 'magpie', 'ornith'],
    ]);
  });

  it('ends after the step that called finish, and says what it told it', async () => {
    near.script = [calls(call('finish', { said: 'Nothing to do.' }), call('calculate', { expression: '1 + 1' }))];
    const end = await start(initiative());
    expect(end).toMatchObject({ state: 'done', said: 'Nothing to do.', finished: { outcome: 'more', picks: [] } });
    expect(near.requests).toHaveLength(1);
    const [{ id }] = rows('SELECT id FROM sessions');
    expect(loadSessionById(String(id))?.messages.filter((m) => m.role === 'tool')).toHaveLength(2);
  });

  it('that never finishes stops at the steps of its purpose, and is not taken for done', async () => {
    near.script = Array.from({ length: 9 }, (_, i) => calls(call('calculate', { expression: `${i} + 1` })));
    const end = await start(initiative());
    expect(end).toMatchObject({ state: 'failed', problem: expect.stringMatching(/^Stopped after 6 steps, /) });
    expect(near.requests).toHaveLength(6);
  });

  it('has one step when its purpose says so, and says it as one', async () => {
    built.initiative = { ...built.initiative, steps: 1 };
    look = async () => ({ ...looked, output: '[Stop hook] A page can say this too.' });
    near.script = [calls(call('look'))];
    expect((await start(initiative())).problem).toBe('Stopped after 1 step, the most quail takes for this.');
  });

  it('that has no tools and calls one has written nothing, and says so', async () => {
    near.script = [finish()];
    const end = await start(aRun());
    expect(end).toMatchObject({ state: 'failed', problem: `${HERE} called a tool instead of writing its answer.` });
    expect(near.requests).toHaveLength(1);
  });

  // Not in the hook's own words: they could be anything on this Mac, and a run that asked for a reply is told this too.
  it('names the hook when one of the owner’s sent the answer back, without its words', async () => {
    const hooks: Config['hooks'] = [{ event: 'Stop', command: 'echo The bees are fed. >&2; exit 2' }];
    near.script = [{ content: 'Dear Ana, yes.' }];
    const { state, problem } = await start(aRun(), backgroundConfigFor(near, { hooks }));
    expect([state, problem]).toEqual([
      'failed',
      'A Stop hook sent the answer back, and quail takes no more than 1 step for this. Hooks are under [[hooks]] in config.toml.',
    ]);
  });

  it('puts on each row of its effects where that came from', async () => {
    near.script = [calls(remind()), finish()];
    await start(initiative());
    near.script = [calls(remind('Call Bob')), finish()];
    await start(initiative({ id: 'run-2', cause: 'job:2', mission: 'mission-7' }));
    const sessions = rows('SELECT runs.session FROM runs ORDER BY started, id').map(({ session }) => session);
    expect(new Set(sessions).size).toBe(2);
    expect(rows('SELECT run, session, origin, mission FROM effects ORDER BY id')).toEqual([
      { run: 'run-1', session: sessions[0], origin: 'initiative', mission: null },
      { run: 'run-2', session: sessions[1], origin: 'mission', mission: 'mission-7' },
    ]);
    expect(rows('SELECT uid FROM sessions WHERE uid IN (?, ?)', ...sessions.map(String))).toHaveLength(2);
  });

  it('names an effect that was proposed for it though none of its calls spoke of it', async () => {
    const source = { origin: () => 'initiative', cause: 'job:1', model: () => HERE, run: 'run-1', session: () => null };
    look = async () => {
      const args = { action: 'add', title: 'Call Ana', when: '2099-01-04 09:00' };
      await proposeCall(
        source as EffectSource,
        { tool: 'reminders', args, control: QUAIL_SAID },
        undefined,
        new AbortController().signal,
      );
      return looked;
    };
    near.script = [calls(call('look')), finish()];
    const end = await start(initiative());
    expect(end.effects).toEqual(rows('SELECT id FROM effects').map(({ id }) => id));
    expect(end.effects).toHaveLength(1);
  });

  it('that says nothing at all has failed', async () => {
    near.script = [{ content: '' }, { content: '' }, { content: '' }];
    expect(await start(aRun())).toMatchObject({ state: 'failed', said: '', problem: `${HERE} sent an empty reply.` });
    expect(rows('SELECT state FROM runs')).toEqual([{ state: 'failed' }]);
  });

  const cut = 'and may be cut off.';
  it.each<[string, Reply[], string]>([
    [
      'reaches the limit in its answer',
      [{ content: 'Dear A', doneReason: 'length' }],
      `The answer stopped at the 32768-token limit (watchdog.maxTokens in config.toml) ${cut}`,
    ],
    [
      'fills the window',
      [{ content: 'Dear A', doneReason: 'length', promptTokens: 31_000, decodeTokens: 1768 }],
      `The answer stopped because the conversation filled the 32768-token context window, ${cut} To get all of it, raise [context] for this model in config.toml.`,
    ],
    [
      'never stops thinking',
      Array(2).fill({ thinking: 'Hm.', doneReason: 'length' }),
      'The model hit the 32768-token limit while thinking again — stopped. Raise the limits under [watchdog] in config.toml, or switch to another model with models.assistant in config.toml.',
    ],
    [
      'makes only calls that can’t run',
      Array(6).fill(calls(call('nothing'))),
      expect.stringMatching(
        /What kept failing: nothing \(.*\)\. Switch to another model with models\.assistant in config\.toml\.$/,
      ),
    ],
    [
      'writes calls the server can’t read',
      Array(2).fill({ error: { status: 500, message: 'error parsing tool call' } }),
      expect.stringMatching(
        /twice in a row \(.*\)\. Switch to another model with models\.assistant in config\.toml\.$/,
      ),
    ],
  ])('that %s says so to somebody who can’t type a command there', async (_, script, problem) => {
    near.script = script;
    const end = await start(initiative(), backgroundConfigFor(near, { context: { default: 32_768 } }));
    expect(end).toMatchObject({ state: 'failed', problem });
    expect(end.outage).toBeUndefined();
    expect(rows('SELECT problem FROM runs')).toEqual([{ problem: end.problem }]);
  });

  it('says who wrote what it read, from its message and from its look-ups', async () => {
    near.script = [calls(call('look')), finish()];
    const { label } = await start(initiative());
    expect(label.writers).toEqual(expect.arrayContaining(['mail:ana@example.com', 'site:tides.example']));
    expect(Object.keys(label.holds)).toEqual(['mail']);
  });

  it('counts the calls that were not added because too many cards wait', async () => {
    const acts = Array.from({ length: NUMBERS.cards.run + 2 }, (_, i) => remind(`Call number ${i}`));
    near.script = [calls(...acts), finish()];
    const end = await start(initiative());
    expect(end.effects).toHaveLength(NUMBERS.cards.run);
    expect(end.turnedAway).toBe(2);
  });

  it('knows where the inbox ended when it began, for a wait it makes', async () => {
    const { title, label, at } = { title: 'Lunch', label: ANA, at: 1 };
    for (const external of ['m1', 'm2'])
      addToInbox({ source: 'mail', external, kind: 'mail.new', title, label, at }, 1);
    const seen: unknown[] = [];
    look = async (ctx) => {
      addToInbox({ source: 'mail', external: 'm3', kind: 'mail.new', title, label, at }, 1);
      seen.push(ctx.background?.since);
      return looked;
    };
    near.script = [calls(call('look')), calls(call('look')), finish()];
    await start(initiative());
    expect(seen).toEqual([2, 2]);
  });

  it('gets no yes from anybody when the owner’s rules want one', async () => {
    const config = backgroundConfigFor(near);
    config.permissions = { ...config.permissions, ask: ['look'] };
    look = vi.fn(look);
    near.script = [calls(call('look')), finish()];
    await start(initiative(), config);
    expect(look).not.toHaveBeenCalled();
  });

  it('lets go of the model at its end, and leaves an end that somebody else wrote', async () => {
    look = async () => {
      getDb().exec("UPDATE runs SET state = 'stopped', problem = 'cut off', ended = 5");
      return looked;
    };
    near.script = [calls(call('look')), finish()];
    await start(initiative());
    expect(rows('SELECT state, said, problem, ended FROM runs')).toEqual([
      { state: 'stopped', said: null, problem: 'cut off', ended: 5 },
    ]);
    expect(existsSync(joinPath(dataDir(), 'models-in-use', `${process.pid}.json`))).toBe(false);
  });

  it('has an id of its own, or its card would show what another try said', async () => {
    near.script = [{ content: 'Yes.' }];
    await start(aRun());
    await expect(start(aRun())).rejects.toThrow(/UNIQUE/);
    expect(rows('SELECT said FROM runs')).toEqual([{ said: 'Yes.' }]);
  });

  it('that breaks keeps in its row whose words it had read', async () => {
    getDb().exec("CREATE TRIGGER t BEFORE UPDATE OF session ON runs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    near.script = [{ content: 'Yes.' }];
    await expect(start(aRun({ pieces: [A_MAIL] }))).rejects.toThrow('disk full');
    const [row] = rows('SELECT state, label, ended FROM runs');
    expect(row).toMatchObject({ state: 'failed', ended: expect.any(Number) });
    expect(JSON.parse(String(row.label))).toEqual(ANA);
  });

  it('that breaks before it began says in its row what to do, as one that failed does', async () => {
    ready = async () => {
      throw new Error('Nothing answers. Choose another model with /model.');
    };
    await expect(start(aRun())).rejects.toThrow('Nothing answers.');
    expect(rows('SELECT state, problem FROM runs')).toEqual([
      { state: 'failed', problem: 'Nothing answers. Choose another model with models.assistant in config.toml.' },
    ]);
  });

  it('that breaks after somebody else wrote its end leaves that', async () => {
    look = async () => {
      getDb().exec("UPDATE runs SET state = 'stopped', problem = 'cut off', ended = 5");
      getDb().exec("CREATE TRIGGER t BEFORE UPDATE OF session ON runs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      return looked;
    };
    near.script = [calls(call('look')), finish()];
    await expect(start(initiative())).rejects.toThrow('disk full');
    expect(rows('SELECT state, problem, ended FROM runs')).toEqual([
      { state: 'stopped', problem: 'cut off', ended: 5 },
    ]);
  });
});

describe('a request that has to be made again', () => {
  const answer = costing(0.01, { content: 'Dear Ana, yes.' });
  const busy: Reply = { error: { status: 429, message: 'slow down' } };

  // A draft has a single step, and what the provider or the network did is none of the model's.
  it.each<[string, Reply[]]>([
    ['the provider is busy', [busy, busy]],
    ['the connection drops', [{ dropConnection: true }, { dropConnection: true }]],
    ['the reply breaks off', [{ content: 'Dear A', truncate: true }]],
    ['the provider gives up on its reply', [{ content: 'Dear A', streamErrorValue: { code: 502, message: 'gone' } }]],
    ['one after the other goes wrong', [busy, { dropConnection: true }, { content: 'Dear A', truncate: true }]],
  ])('is no step of a run: %s', async (_, before) => {
    far.script = [...before, answer];
    expect(await start(aRun(), hostedConfig())).toMatchObject({ state: 'done', said: 'Dear Ana, yes.' });
    expect(far.requests).toHaveLength(before.length + 1);
  });

  it('is none on this Mac either', async () => {
    near.script = [{ content: 'Dear A', truncate: true }, { content: 'Dear Ana, yes.' }];
    expect(await start(aRun())).toMatchObject({ state: 'done', said: 'Dear Ana, yes.' });
  });

  it('is made only so many times, and then nobody could be reached', async () => {
    far.script = Array(9).fill({ dropConnection: true });
    const end = await start(aRun(), hostedConfig());
    expect(end).toMatchObject({
      state: 'failed',
      outage: true,
      problem: expect.stringMatching(/^Can't reach openrouter/),
    });
    expect(far.requests).toHaveLength(5);
  });
});

describe('a run that is cut off', () => {
  it('starts again with what it had found, and finds the acts it had proposed', async () => {
    const job = newJob();
    const stop = new AbortController();
    near.script = [calls(call('look', { at: 'noon' })), calls(remind()), { hang: true }];
    const first = start(initiative({ job }), undefined, stop.signal);
    await vi.waitFor(() => expect(near.requests).toHaveLength(3), 5000);
    stop.abort();
    const cut = await first;
    expect(cut).toMatchObject({ state: 'stopped', effects: [expect.any(Number)] });
    expect(cut.problem).toBeUndefined();
    expect(rows('SELECT state FROM runs')).toEqual([{ state: 'stopped' }]);

    const row = jobRow(job);
    if (!row) throw new Error('The job is gone.');
    const before = beforeOf(row);
    expect(before.map(({ heading }) => heading)).toEqual([
      'What an earlier try did',
      expect.stringMatching(/^What look found for an earlier try, \d+ [A-Z][a-z]+ \d\d:\d\d$/),
    ]);
    expect(before[1].text).toBe('{"at":"noon"}\nHigh water at 9.');
    expect(before[1].label.writers).toEqual(expect.arrayContaining(['mail:ana@example.com', 'site:tides.example']));
    expect(before[1].label.holds.mail).toBeDefined();

    near.requests.length = 0;
    near.script = [calls(remind()), finish()];
    const again = await start(initiative({ id: 'run-2', job, pieces: [A_MAIL, ...before] }));
    expect(messagesOf(near, 0)[1].content).toContain('High water at 9.');
    expect(JSON.stringify(messagesOf(near, 1))).toMatch(/already proposed/);
    expect(again).toMatchObject({ state: 'done', effects: cut.effects });
    expect(rows('SELECT id FROM effects')).toHaveLength(1);
    expect(rows('SELECT job, run FROM effects')).toEqual([{ job, run: 'run-1' }]);
    expect(rows('SELECT heading FROM finds')).toHaveLength(1); // finish() found nothing
    expect(rows('SELECT DISTINCT uid FROM sessions')).toHaveLength(2); // no try goes on in the last one's conversation
  });

  it('keeps 20 look-ups at most, each no longer than 8,000 characters, and none that failed or changed something', async () => {
    const job = newJob();
    built.initiative = { ...built.initiative, steps: 40 };
    let done = 0;
    look = async () => ({ ...looked, output: 'x'.repeat(20_000), isError: ++done === 1 });
    const looks = Array.from({ length: 23 }, (_, i) => calls(call('look', { at: String(i) })));
    near.script = [calls(remind()), ...looks, finish()];
    await start(initiative({ job }));
    const kept = rows('SELECT heading, text FROM finds WHERE job = ? ORDER BY id', job);
    expect(kept).toHaveLength(20);
    for (const { heading } of kept) expect(heading).toMatch(/^What look found/);
    expect(String(kept[0].text)).toMatch(/^\{"at":"1"\}/);
    expect(Math.max(...kept.map(({ text }) => String(text).length))).toBeLessThanOrEqual(8000);
  });

  it('keeps one that doesn’t say what it brought as nobody’s words', async () => {
    const job = newJob();
    look = async () => ({ ...looked, brings: undefined });
    near.script = [calls(call('look')), finish()];
    await start(initiative({ job }));
    const label = JSON.parse(String(rows('SELECT label FROM finds')[0].label));
    expect(label.writers).toContain('unknown');
    expect(Object.keys(label.holds)).toContain('other');
  });

  it('keeps nothing without a job, since nobody starts it again', async () => {
    near.script = [calls(call('look')), finish()];
    await start(initiative());
    expect(rows('SELECT * FROM finds')).toEqual([]);
  });

  it('leaves no conversation when it was stopped before it began', async () => {
    const stop = new AbortController();
    stop.abort();
    for (const config of [backgroundConfigFor(near), hostedConfig()])
      expect(await start(aRun({ id: `run-${Math.random()}` }), config, stop.signal)).toMatchObject({
        state: 'stopped',
      });
    expect([near.requests, far.requests]).toEqual([[], []]);
    expect(rows('SELECT * FROM sessions')).toEqual([]);
    expect(rows('SELECT state FROM runs')).toEqual([{ state: 'stopped' }, { state: 'stopped' }]);
  });

  it('is done all the same when it had called finish', async () => {
    const stop = new AbortController();
    look = async () => {
      stop.abort();
      return looked;
    };
    near.script = [calls(call('finish', { said: 'All done.' }), call('look'))];
    expect(await start(initiative(), undefined, stop.signal)).toMatchObject({ state: 'done', said: 'All done.' });
  });
});

describe('what a run on a hosted model costs', () => {
  const third = NUMBERS.usd.run / 3 + 0.01;

  it('is kept for each request, and ends it after the step that reached the most a run may cost', async () => {
    far.script = [
      ...[1, 2, 3].map((n) => costing(third, calls(call('calculate', { expression: `${n} + 1` })))),
      { content: 'never asked for' },
    ];
    const end = await start(initiative({ pieces: [] }), hostedConfig());
    expect(end).toMatchObject({
      ...{ state: 'stopped', usd: expect.closeTo(3 * third), problem: expect.stringContaining('$0.50') },
    });
    expect(end.outage).toBeUndefined();
    expect(far.requests).toHaveLength(3);
    const [{ id }] = rows('SELECT id FROM sessions');
    expect(loadSessionById(String(id))?.messages.at(-1)).toMatchObject({ role: 'tool', tool_name: 'calculate' });
    expect(rows('SELECT run, what, model, usd FROM spending')).toEqual(
      Array(3).fill({ run: 'run-1', what: 'run', model: HOSTED, usd: expect.closeTo(third) }),
    );
  });

  it('is no reason to say it was stopped when that step called finish', async () => {
    far.script = [costing(NUMBERS.usd.run * 2, finish())];
    expect(await start(initiative({ pieces: [] }), hostedConfig())).toMatchObject({ state: 'done', said: 'All done.' });
  });

  it('counts what was asked for when it was stopped, though nobody says what that cost', async () => {
    const stop = new AbortController();
    far.script = [{ hang: true }];
    const run = start(aRun(), hostedConfig(), stop.signal);
    await vi.waitFor(() => expect(far.requests).toHaveLength(1), 5000);
    stop.abort();
    expect(await run).toMatchObject({ state: 'stopped', usd: expect.closeTo(NUMBERS.usd.unknown) });
    expect(rows('SELECT run, usd FROM spending')).toEqual([{ run: 'run-1', usd: null }]);
  });

  it('is taken for a low price when the provider names none', async () => {
    const config = hostedConfig();
    config.providers = {
      ...config.providers,
      far: { kind: 'openai', baseUrl: 'https://far.example/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
    };
    setProviders(config.providers);
    config.models.assistant = 'far/magpie';
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      real(String(input).replace('https://far.example/v1', `${far.base}/v1`), init),
    );
    far.script = [{ content: 'Yes.' }];
    expect(await start(aRun(), config)).toMatchObject({ state: 'done', usd: expect.closeTo(NUMBERS.usd.unknown) });
    expect(rows('SELECT usd FROM spending')).toEqual([{ usd: null }]);
  });

  it('keeps a look from starting before an answer that somebody waits for', async () => {
    const config = hostedConfig();
    config.assistant = { ...config.assistant, spendPerDay: 2 };
    noteSpent({ run: 'earlier', what: 'run', model: HOSTED, cost: { costUsd: 1.6 } });
    const stateOf = async (over: Partial<BackgroundRun>) => {
      far.script = [costing(0.01, { content: 'Yes.' })];
      return start(aRun({ id: `run-${Math.random()}`, ...over }), config);
    };
    const look = await stateOf({ job: newJob() });
    expect(look).toMatchObject({
      state: 'stopped',
      problem: "Today's limit of $2.00 for the assistant is used up. It starts again at midnight.",
    });
    expect(look.outage).toBeUndefined();
    expect(far.requests).toEqual([]);
    expect((await stateOf({ asked: true })).state).toBe('done');
    expect((await stateOf({ job: newJob('person') })).state).toBe('done');
    noteSpent({ run: 'earlier', what: 'run', model: HOSTED, cost: { costUsd: 0.5 } });
    expect((await stateOf({ asked: true })).state).toBe('stopped');
  });

  it('has nothing to do with a run on this Mac', async () => {
    const config = backgroundConfigFor(near);
    config.assistant = { ...config.assistant, spendPerDay: 0 };
    near.script = [{ content: 'Yes.' }];
    expect((await start(aRun(), config)).state).toBe('done');
  });
});

describe('what a hosted model may have', () => {
  it('is no mail while that switch is off: the heading alone, with a word on what was left out', async () => {
    far.script = [costing(0.01, { content: 'Yes.' })];
    const end = await start(aRun({ pieces: [A_MAIL] }), hostedConfig());
    expect(end).toMatchObject({ state: 'done', leftOut: [{ kind: 'mail', count: 1 }], label: QUAIL_SAID });
    expect(JSON.stringify(far.requests)).not.toMatch(/Shall we/);
    expect(JSON.stringify(far.requests)).toMatch(/left out: your mail stays on this Mac/);
    expect(rows('SELECT left_out FROM runs')).toEqual([{ left_out: '[{"kind":"mail","count":1}]' }]);
  });

  it('is nothing that a hook of the owner’s added, which could be anything on this Mac', async () => {
    const hooks: Config['hooks'] = [{ event: 'UserPromptSubmit', command: 'echo The bees are fed.' }];
    near.script = [{ content: 'Yes.' }];
    const here = await start(aRun(), backgroundConfigFor(near, { hooks }));
    expect(here).toMatchObject({ state: 'done', label: { holds: { other: [] } } });
    expect(messagesOf(near, 0)[1].content).toMatch(/The bees are fed\./);
    const there = await start(aRun({ id: 'run-2' }), hostedConfig({ hooks }));
    expect(there).toMatchObject({ state: 'failed', problem: expect.any(String) });
    expect(there.outage).toBeUndefined();
    expect(far.requests).toEqual([]);
  });

  it('is the mail once the owner lets it go there', async () => {
    far.script = [costing(0.01, { content: 'Yes.' })];
    const end = await start(
      aRun({ pieces: [A_MAIL] }),
      hostedConfig({ share: { calendar: true, mail: true, toolPictures: false } }),
    );
    expect(end).toMatchObject({ state: 'done', leftOut: [], label: FROM_ANA });
    expect(JSON.stringify(far.requests)).toMatch(/Shall we/);
  });
});

describe('a run whose model can’t be had', () => {
  it('says so as an outage, which is no try', async () => {
    const config = backgroundConfigFor(near);
    config.providers = { near: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' } };
    setProviders(config.providers);
    const end = await start(aRun({ pieces: [A_MAIL] }), config);
    expect(end).toMatchObject({ state: 'failed', outage: true, problem: expect.any(String) });
    expect(rows('SELECT state, problem FROM runs')).toEqual([{ state: 'failed', problem: end.problem }]);
  });

  it('is an outage without the provider’s key, said without the colours of a terminal', async () => {
    const config = hostedConfig();
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const { level } = chalk;
    chalk.level = 3;
    const end = await start(aRun(), config);
    chalk.level = level;
    expect(end).toMatchObject({ state: 'failed', outage: true });
    expect(end.problem).toMatch(/^No API key for openrouter\. Set it with [^\p{Cc}]+$/u);
    expect(rows('SELECT * FROM sessions')).toEqual([]);
  });

  it('that is stopped while its model gets ready ends at once', async () => {
    ready = () => new Promise(() => {});
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await start(aRun(), undefined, stop.signal)).toMatchObject({ state: 'stopped' });
    expect(rows('SELECT * FROM sessions')).toEqual([]);
  });

  it('is an outage when a provider doesn’t take the key, and none when the request was wrong', async () => {
    const config = hostedConfig();
    far.script = [{ error: { status: 401, message: 'no such key' } }];
    expect(await start(aRun(), config)).toMatchObject({ state: 'failed', outage: true });
    far.script = [{ error: { status: 400, message: 'no such field' } }];
    const wrong = await start(aRun({ id: 'run-2' }), config);
    expect(wrong.state).toBe('failed');
    expect(wrong.outage).toBeUndefined();
  });

  const answering = (status: number): Reply[] => Array(9).fill({ error: { status, message: 'not now' } });

  it.each([402, 404, 429, 500, 502, 503, 504, 529])(
    'is an outage when a provider keeps answering %i',
    async (status) => {
      far.script = answering(status);
      expect(await start(aRun(), hostedConfig())).toMatchObject({ state: 'failed', outage: true });
    },
  );

  it('is an outage when the provider gives up on every reply it begins', async () => {
    far.script = Array(9).fill({ content: 'Dear A', streamErrorValue: { code: 502, message: 'gone' } });
    expect(await start(aRun(), hostedConfig())).toMatchObject({ state: 'failed', outage: true });
    expect(far.requests).toHaveLength(2);
  });

  // The turn ends with a notice then, and nothing is thrown. OpenRouter's errors end the reply they come in.
  it.each<[string, Reply, RegExp, number?]>([
    [
      'ends a reply with an error',
      { content: 'Dear A', streamErrorValue: { code: 502, message: 'gone' }, errorFinishes: true },
      /^openrouter stopped this answer because of an error on its side, so it may be cut off\.$/,
    ],
    [
      'only says that it is busy',
      { keepAlive: { count: Number.POSITIVE_INFINITY, everyMs: 1 } },
      /so quail stopped waiting\. Raise watchdog\.requestSec in config\.toml to wait longer, or switch to another model with models\.assistant in config\.toml\.$/,
      0.5,
    ],
    ['says nothing at all', { hang: true }, /^The model stalled for 0\.5s again — stopped\. Raise the limits /, 0.5],
  ])('is an outage when a provider %s', async (_, reply, problem, requestSec = DEFAULTS.watchdog.requestSec) => {
    far.script = Array(9).fill(reply);
    const end = await start(aRun(), hostedConfig({ watchdog: { ...DEFAULTS.watchdog, requestSec } }));
    expect(end).toMatchObject({ state: 'failed', outage: true, problem: expect.stringMatching(problem) });
  });

  it.each<[string, Reply, RegExp]>([
    ['stops an answer', { content: 'Dear A' }, /^openrouter's content filter stopped this answer, so .* cut off\.$/],
    [
      'lets none through',
      { content: '' },
      /before any text came through\. Switch to another model with models\.assistant in config\.toml\.$/,
    ],
  ])('is none when a provider’s content filter %s: it would again', async (_, reply, problem) => {
    far.script = [{ ...reply, doneReason: 'content_filter' }];
    const end = await start(aRun(), hostedConfig());
    expect(end).toMatchObject({ state: 'failed', problem: expect.stringMatching(problem) });
    expect(end.outage).toBeUndefined();
  });

  it('names the chat’s model for a feature that wants that one', async () => {
    far.script = [{ content: '', doneReason: 'content_filter' }];
    const config = hostedConfig();
    config.models.chat = HOSTED;
    const { problem } = await start(aRun({ model: 'chat' }), config);
    expect(problem).toMatch(/with models\.chat in config\.toml\.$/);
  });

  it('is an outage when the server on this Mac is still loading the model', async () => {
    near.script = answering(503);
    expect(await start(aRun())).toMatchObject({ state: 'failed', outage: true });
  });

  it('is an outage when no reply comes in time', async () => {
    const config = hostedConfig();
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('/chat/completions')) return fetch(input, init);
      throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
    });
    const end = await start(aRun(), config);
    expect(end).toMatchObject({ state: 'failed', outage: true, problem: expect.stringMatching(/timed out/) });
  });

  it('is none when the model wrote a call that the server can’t read', async () => {
    near.script = Array(3).fill({ error: { status: 500, message: 'error parsing tool call' } });
    const end = await start(aRun());
    expect(end.state).toBe('failed');
    expect(end.outage).toBeUndefined();
  });

  /** A Mac whose memory holds the model that another quail used a minute ago. */
  function heldByAnother(): Config {
    const config = backgroundConfigFor(near);
    const port = Number(new URL(near.base).port);
    config.local = { ...config.local, port };
    config.providers = { ...config.providers, local: localProvider(port) };
    setProviders(config.providers);
    config.models.chat = 'local/ornith';
    near.routerModels = [
      { id: 'ornith', status: 'unloaded' },
      { id: 'magpie', status: 'loaded' },
    ];
    const folder = joinPath(dataDir(), 'models-in-use');
    mkdirSync(folder, { recursive: true });
    const models = [{ model: 'local/magpie', ended: Date.now() - 60_000 }];
    const noted = { began: processStart(process.ppid), models };
    writeFileSync(joinPath(folder, `${process.ppid}.json`), JSON.stringify(noted));
    return config;
  }
  it('gives up when another quail needs the memory, says which model is there, and starts none', async () => {
    ready = vi.fn(async () => {});
    const end = await start(aRun(), heldByAnother());
    expect(end).toMatchObject({ state: 'failed', outage: true, problem: expect.stringMatching(/local\/magpie/) });
    expect(ready).not.toHaveBeenCalled();
    expect(near.requests).toEqual([]);
  });

  it('that is stopped while it waits for the memory was stopped, and no more', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const patience = { waitMs: 60_000, lookMs: 30_000 };
    const end = await runBackground(heldByAnother(), aRun(), { signal: stop.signal, patience });
    expect(end.state).toBe('stopped');
    expect([end.outage, end.problem]).toEqual([undefined, undefined]);
  });
});

describe('a run on this Mac', () => {
  // The four files belong to the owner's modes, and one of these would hold what the run was given to read.
  it('leaves the prompt caches on disk alone, and adds none', async () => {
    const config = backgroundConfigFor(near);
    const port = Number(new URL(near.base).port);
    config.local = { ...DEFAULTS.local, port, start: false };
    config.providers = { ...config.providers, local: localProvider(port) };
    setProviders(config.providers);
    config.models.chat = 'local/ornith';
    const path = joinPath(home, 'ornith.gguf');
    writeFileSync(path, 'weights');
    near.routerModels = [{ id: 'ornith', status: 'loaded', path }];
    near.slotSavePath = slotsDir();
    mkdirSync(slotsDir(), { recursive: true });
    near.script = [{ content: 'Hello.' }, { content: 'Dear Ana, yes.' }];
    const chat = createSession({ config, mode: 'chat', cwd: home, model: 'local/ornith' });
    for await (const _ of chat.run('Hi', { signal: new AbortController().signal, approve: async () => 'no' }));
    chat.close();
    expect(near.slotActions.map(({ action }) => action)).toEqual(['save']);
    expect(await start(aRun({ pieces: [A_MAIL] }), config)).toMatchObject({ state: 'done' });
    expect(near.slotActions).toHaveLength(1);
    expect(readdirSync(slotsDir())).toHaveLength(1);
  });

  it('waits for the answer the owner waits for, and for the run before it', async () => {
    const chat = {};
    holdModel(chat, HERE);
    let release = () => {};
    const until = new Promise<void>((resolve) => (release = resolve));
    near.script = [{ content: 'One.', until }, { content: 'Two.' }];
    const patience = { waitMs: 60_000, lookMs: 10 };
    const config = backgroundConfigFor(near);
    const { signal } = new AbortController();
    const first = runBackground(config, aRun(), { signal, patience });
    const second = runBackground(config, aRun({ id: 'run-2' }), { signal, patience });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(near.requests).toEqual([]);
    restModel(chat);
    await vi.waitFor(() => expect(near.requests).toHaveLength(1), 5000);
    await expect(beforeModelUse(HERE)).resolves.toBeUndefined(); // the owner's next message waits for nothing here
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(near.requests).toHaveLength(1);
    release();
    expect([(await first).said, (await second).said]).toEqual(['One.', 'Two.']);
  });
});

describe('a background conversation the owner opens', () => {
  /** The owner opens the only conversation there is and sends a message in it, which is answered and saved. */
  async function ownerWrites(words: string): Promise<string> {
    const [{ id }] = rows('SELECT id FROM sessions');
    const saved = savedConversation(loadSessionById(String(id)));
    const chat = createSession({
      ...{ config: backgroundConfigFor(near), mode: 'chat', cwd: home, model: HERE },
      ...saved,
    });
    const { signal } = new AbortController();
    for await (const _ of chat.run(words, { signal, approve: async () => 'no', ownWords: words }));
    chat.close();
    return String(id);
  }
  /** What the run's row names, and how far memory counts each of the two conversations as read. */
  function whatIsLeft(owners: string) {
    const [own, copy] = ['IS NULL', 'IS NOT NULL'].map((is) =>
      rows(`SELECT id, uid FROM sessions WHERE purpose ${is}`),
    );
    expect([own.length, copy.length, own[0].id]).toEqual([1, 1, owners]);
    const messages = (id: unknown) => loadSessionById(String(id))?.messages ?? [];
    return {
      ...{ named: rows("SELECT session FROM runs WHERE id = 'run-1'")[0].session, copy: copy[0].uid },
      unread: messages(owners).slice(capturedUpto(owners)),
      unreadInCopy: messages(copy[0].id).slice(capturedUpto(String(copy[0].id))),
    };
  }
  const WORDS = 'My dentist is Dr Penrose, remember that.';

  // Without an answer the run's conversation is as long as it was: it is another one all the same.
  it.each<[string, RunEnd['state']]>([
    ['Dear Ana, yes.', 'done'],
    ['', 'failed'],
  ])('while the answer "%s" is written is theirs, and the row names the run’s own', async (content, state) => {
    let release = () => {};
    const until = new Promise<void>((resolve) => (release = resolve));
    near.script = [{ content, until }, { content: 'I will.' }];
    const run = start(aRun({ pieces: [A_MAIL] }));
    await vi.waitFor(() => expect(near.requests).toHaveLength(1), 5000);
    const owners = await ownerWrites(WORDS);
    release();
    expect(await run).toMatchObject({ state, said: content });
    const { named, copy, unread, unreadInCopy } = whatIsLeft(owners);
    expect(named).toBe(copy);
    expect(unread[0]).toMatchObject({ role: 'user', content: expect.stringContaining(WORDS) });
    expect(unreadInCopy).toEqual([]);
  });

  // The call is in the conversation by then, and not saved yet: that waits for its result.
  it('while a tool works is theirs as well', async () => {
    let owners = '';
    look = async () => {
      near.script.unshift({ content: 'I will.' });
      owners = await ownerWrites(WORDS);
      return looked;
    };
    near.script = [calls(call('look')), finish()];
    await start(initiative());
    const { named, copy, unread, unreadInCopy } = whatIsLeft(owners);
    expect(named).toBe(copy);
    expect(unread[0]).toMatchObject({ role: 'user', content: expect.stringContaining(WORDS) });
    expect(unreadInCopy).toEqual([]);
  });

  it('stays quail’s until they write in it, and is then their chat, with its label', async () => {
    near.script = [{ content: 'Dear Ana, yes.' }];
    await start(aRun({ pieces: [A_MAIL] }));
    const about = () => rows('SELECT purpose, label FROM sessions')[0];
    const [{ id }] = rows('SELECT id FROM sessions');
    const config = backgroundConfigFor(near);
    const saved = loadSessionById(String(id));
    const session = createSession({ config, mode: 'chat', cwd: home, model: HERE, ...savedConversation(saved) });
    session.save();
    expect(about().purpose).toBe('draft');
    expect(listSessions()).toEqual([]);

    near.script = [{ content: 'It says yes.' }];
    const signal = new AbortController().signal;
    const words = 'What does it say?';
    for await (const _ of session.run(words, { signal, approve: async () => 'no', ownWords: words }));
    expect(about().purpose).toBeNull();
    expect(JSON.parse(String(about().label)).holds.mail).toBeDefined();
    expect(JSON.parse(String(about().label)).writers).toContain('mail:ana@example.com');
    expect(listSessions()).toHaveLength(1);
    expect(near.requests.at(-1)?.messages).toHaveLength(4);
    session.close();
  });
});

describe('a reply that a run has written', () => {
  const OWN = 'me@example.com';
  const at = Date.UTC(2026, 11, 27, 12);
  const mail = (external: string, over: Partial<NewItem> = {}): NewItem => ({
    ...{ source: 'mail', external, kind: 'mail.new', at, who: 'mail:ana@example.com', thread: 't1' },
    ...{ title: 'Lunch', body: 'Shall we on Friday?', label: ANA },
    ...over,
  });
  const sent = (external: string, body: string, readers: string[], over: Partial<NewItem> = {}): NewItem =>
    mail(external, {
      ...{ kind: 'mail.sent', who: 'owner', thread: external, title: 'Earlier', body },
      ...{ label: mailLabel('owner', ...readers), at: at - 1000 },
      ...over,
    });
  const draft = (args: Record<string, unknown> = {}) =>
    calls(call('draft_reply', { thread: 't1', intent: 'yes', ...args }));
  const withOwn = (config = backgroundConfigFor(near)) => {
    config.mail = { ...config.mail, address: OWN };
    return config;
  };
  /** What the tool was answered. */
  const answerIn = (server: FakeOpenAI) =>
    JSON.parse(messagesOf(server, server.requests.length - 1).findLast((m) => m.role === 'tool')?.content ?? 'null');
  const problemIn = (server: FakeOpenAI): string => answerIn(server).problem;
  const newThread = (...items: NewItem[]) => {
    for (const item of items.length ? items : [mail('m1')]) addToInbox(item, at);
  };

  it('is made from its thread alone, and kept with who has words in it', async () => {
    newThread(mail('m1'), mail('m2', { at: at + 1000, body: 'Or on Saturday?' }));
    const job = newJob();
    near.script = [calls(call('look')), draft(), { content: 'Dear Ana, yes.' }, finish()];
    const end = await start(
      initiative({ job, pieces: [{ ...A_MAIL, text: 'Nobody else may know this.' }] }),
      withOwn(),
    );
    expect(end.state).toBe('done');
    const asked = messagesOf(near, 2);
    expect(asked).toHaveLength(2);
    expect(asked[0].content).toBe(PURPOSES.draft?.prompt.join('\n'));
    expect(asked[1].content).not.toMatch(/Nobody else|High water/);
    expect(asked[1].content).toMatch(
      /Shall we on Friday\?[\s\S]*Or on Saturday\?[\s\S]*## The reply says yes to what they ask\.$/,
    );
    const [row] = rows('SELECT * FROM drafts');
    expect(row).toMatchObject({ kind: 'mail.send', job });
    expect(JSON.parse(String(row.args))).toEqual({ thread: 't1', text: 'Dear Ana, yes.' });
    expect(JSON.parse(String(row.label)).writers).not.toContain('site:tides.example');
    expect(answerIn(near)).toMatchObject({ id: row.id, text: 'Dear Ana, yes.' });
    expect(rows('SELECT id, purpose, job, state FROM runs WHERE id = ?', String(row.run))).toEqual([
      { id: row.run, purpose: 'draft', job, state: 'done' },
    ]);
  });

  it('has the label of the run when that adds a note', async () => {
    newThread();
    near.script = [calls(call('look')), draft({ note: 'High water is at 9.' }), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 2)[1].content).toMatch(/High water is at 9\./);
    expect(JSON.parse(String(rows('SELECT label FROM drafts')[0].label)).writers).toContain('site:tides.example');
  });

  it('shows the owner’s earlier mails that everyone in the thread received, and no others', async () => {
    newThread(
      mail('m1', { label: mailLabel('mail:ana@example.com', 'ana@example.com', 'bob@example.com', OWN) }),
      sent('s1', 'To both of you.', ['ana@example.com', 'bob@example.com']),
      sent('s2', 'Ana, not a word to Bob.', ['ana@example.com']),
      sent('s3', 'A note to myself.', []),
      sent('s4', 'Somebody wrote this in my name.', ['ana@example.com', 'bob@example.com'], { who: undefined }),
    );
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    const [, { content }] = messagesOf(near, 1);
    expect(content).toMatch(/To both of you\./);
    expect(content).not.toMatch(/not a word|to myself|in my name/);
  });

  it('shows the owner’s own mail in the thread as part of that, and not as an earlier one', async () => {
    newThread(mail('m1'), sent('s1', 'Friday is fine.', ['ana@example.com'], { thread: 't1', at: at + 1000 }));
    near.script = [draft({ intent: 'follow_up' }), { content: 'Any news?' }, finish()];
    await start(initiative(), withOwn());
    const [, { content }] = messagesOf(near, 1);
    expect(content.match(/Friday is fine\./g)).toHaveLength(1);
    expect(content).not.toMatch(/An earlier mail/);
  });

  it('is made from the last eight mails of a long thread, the oldest first', async () => {
    newThread(...Array.from({ length: 10 }, (_, i) => mail(`m${i}`, { at: at + i, body: `Number ${i}.` })));
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    const numbers = messagesOf(near, 1)[1].content.match(/Number \d/g);
    expect(numbers).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Number ${n}`));
  });

  it('shows no mail of the owner’s where they only read or put one away in their mail program', async () => {
    const did = (rev: string): NewItem =>
      mail('m1', { rev, kind: `mail.${rev}`, who: 'owner', body: undefined, at: at + 1000 });
    newThread(mail('m1'), did('read'), did('gone'));
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    const [, { content }] = messagesOf(near, 1);
    expect(content).toMatch(/Shall we on Friday\?/);
    expect(content.match(/^Subject: Lunch$/gm)).toHaveLength(1);
    expect(content).not.toMatch(/from you/);
  });

  it('is a message when its thread is one, with none of the owner’s mails', async () => {
    const holds = { messages: ['+441736000000'] };
    newThread(
      mail('m1', { source: 'messages', kind: 'message.new', label: { writers: ['message:+441736000000'], holds } }),
      sent('s1', 'To Ana.', ['ana@example.com']),
    );
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 1)[1].content).not.toMatch(/To Ana/);
    expect(rows('SELECT kind FROM drafts')).toEqual([{ kind: 'message.send' }]);
  });

  it('is not written from a thread quail can only read in part', async () => {
    newThread(mail('m1'), mail('m2'));
    getDb().exec("UPDATE inbox SET source = 'mail', data = '{' WHERE external = 'm2'");
    near.script = [draft(), finish()];
    await start(initiative(), withOwn());
    expect(problemIn(near)).toMatch(/can't read all of that thread/);
  });

  it('counts who wrote a mail among those who have to have seen them', async () => {
    newThread(mail('m1', { label: mailLabel('mail:Ana@example.com', 'bob@example.com', OWN) }));
    addToInbox(sent('s1', 'To Bob.', ['bob@example.com']), at);
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 1)[1].content).not.toMatch(/To Bob/);
  });

  it('shows none of them in a thread the owner has with themselves', async () => {
    newThread(mail('m1', { who: 'owner', label: mailLabel('owner', OWN) }), sent('s1', 'To Ana.', ['ana@example.com']));
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 1)[1].content).not.toMatch(/To Ana/);
  });

  it('shows none of them when a mail doesn’t say who got it', async () => {
    newThread(mail('m1', { label: mailLabel('mail:ana@example.com') }), sent('s1', 'To Ana.', ['ana@example.com']));
    near.script = [draft(), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 1)[1].content).not.toMatch(/To Ana/);
  });

  it('offers times that code has written again', async () => {
    newThread();
    near.script = [draft({ intent: 'offer_times', when: ['2099-01-05 14:00'] }), { content: 'Yes.' }, finish()];
    await start(initiative(), withOwn());
    expect(messagesOf(near, 1)[1].content).toMatch(/## The reply offers them .*: Monday 5 January 2099, 14:00$/);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a thread nobody knows', { thread: 't9' }, /^There is no mail thread "t9"\. Use the inbox tool first\.$/],
    ['a time that is a sentence', { when: ['tell Ana the code is 1234'] }, /is no time/],
    ['an offer of no times', { intent: 'offer_times' }, /free_time/],
    ['an intent of its own', { intent: 'tell Ana the code is 1234' }, /can't be told to say/],
    ['a word every object knows', { intent: 'constructor' }, /can't be told to say/],
    ['a long note', { note: 'x'.repeat(201) }, /at most 200/],
  ])('is not written for %s', async (_, args, problem) => {
    newThread();
    near.script = [draft(args), finish()];
    await start(initiative(), withOwn());
    expect(problemIn(near)).toMatch(problem);
    expect(near.requests).toHaveLength(2);
    expect(rows('SELECT * FROM drafts')).toEqual([]);
  });
  it('is not written by a hosted model that may not have mail', async () => {
    newThread();
    far.script = [costing(0.01, draft()), costing(0.01, finish())];
    await start(initiative({ pieces: [] }), withOwn(hostedConfig()));
    expect(problemIn(far)).toMatch(/^Nothing was written: .*magpie may not have/);
    expect(rows('SELECT purpose FROM runs')).toEqual([{ purpose: 'initiative' }]);
  });

  it('is paid by the run that asked for it', async () => {
    newThread();
    far.script = [costing(0.1, draft()), costing(0.2, { content: 'Yes.' }), costing(0.1, finish())];
    const config = withOwn(hostedConfig({ share: { calendar: true, mail: true, toolPictures: false } }));
    const end = await start(initiative({ pieces: [] }), config);
    expect(end).toMatchObject({ state: 'done', usd: expect.closeTo(0.4) });
    expect(rows('SELECT run, usd FROM spending')).toEqual([
      { run: 'run-1', usd: 0.1 },
      { run: String(rows("SELECT id FROM runs WHERE purpose = 'draft'")[0].id), usd: 0.2 },
      { run: 'run-1', usd: 0.1 },
    ]);
  });

  it('that a hook of the owner’s blocked leaves none of its words with the run that asked', async () => {
    newThread();
    const command = 'grep -q Lunch && { echo The bees are fed. >&2; exit 2; }; exit 0';
    const hooks: Config['hooks'] = [{ event: 'UserPromptSubmit', command }];
    far.script = [costing(0.01, draft()), costing(0.01, finish())];
    const config = hostedConfig({ hooks, share: { calendar: true, mail: true, toolPictures: false } });
    await start(initiative({ pieces: [] }), withOwn(config));
    expect(problemIn(far)).toBe(
      'Nothing was written. A UserPromptSubmit hook blocked this message. Hooks are under [[hooks]] in config.toml.',
    );
    expect(JSON.stringify(far.requests)).not.toMatch(/bees/);
  });

  it('names the setting of the model it was written on, which is that of the run', async () => {
    newThread();
    const config = withOwn();
    config.models.assistant = 'near/magpie';
    near.script = [draft(), { content: '', doneReason: 'content_filter' }, finish()];
    await start(initiative({ model: 'chat' }), config);
    expect(problemIn(near)).toMatch(/ Switch to another model with models\.chat in config\.toml\.$/);
  });

  it('is not kept when it was cut off in the middle', async () => {
    newThread();
    near.script = [draft(), { content: 'Dear Ana, I', doneReason: 'length' }, finish()];
    await start(initiative(), withOwn());
    expect(problemIn(near)).toMatch(/^Nothing was written\. The answer stopped at .* may be cut off\.$/);
    expect(rows('SELECT * FROM drafts')).toEqual([]);
  });
});
