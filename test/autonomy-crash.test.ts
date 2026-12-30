import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { build, type Plugin } from 'esbuild';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { checkEpoch } from '../src/autonomy/epoch';
import { OWNER_SAID } from '../src/autonomy/label';
import { runEffect, settleUnfinished } from '../src/autonomy/run';
import { dbName, dbPath, epochPath, stateDir } from '../src/paths';
import { proposeRow } from '../src/store/assistant';
import { closeDb, getDb, inTransaction, listTodos } from '../src/store/db';
import { noStandIns, outboxPerformer, putInPlace } from './fakes/performers';
import { realTempDir } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));

/**
 * An act that began is never begun again, whatever dies when (I8): tried with a quail of its own that is killed in the
 * middle, which can clean nothing up.
 */

const DAY = 24 * 3_600_000;
const repo = resolve(import.meta.dirname, '..');
const bundle = join(realTempDir('crash-bundle'), 'quail.mjs');

/**
 * Another quail, which does what is held. It ends itself at step STEP, where a step is each time something is about to
 * be written: a statement, a file that is put in its place, and just before and after the act itself.
 */
const OTHER_QUAIL = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { DatabaseSync, StatementSync } from 'node:sqlite';
  import { runEffect, settleUnfinished } from './src/autonomy/run';
  import { getDb } from './src/store/db';
  import { outboxPerformer, putInPlace } from './test/fakes/performers';

  // No caffeinate: it would outlive a quail that is killed.
  Object.defineProperty(process, 'platform', { value: 'linux' });

  let left = Infinity;
  const step = () => {
    if (--left === 0) for (;;) process.kill(process.pid, 'SIGKILL');
  };
  const countedIn = (owner, name) => {
    const real = owner[name];
    owner[name] = function (...args) {
      step();
      return real.apply(this, args);
    };
  };
  countedIn(DatabaseSync.prototype, 'exec');
  countedIn(StatementSync.prototype, 'run');
  countedIn(fs, 'renameSync');
  syncBuiltinESMExports();

  const mail = outboxPerformer(process.env.OUTBOX, step);
  if (process.env.STAYS) mail.act = () => (console.log('acts'), new Promise(() => setInterval(() => {}, 1000)));
  putInPlace('mail.send', mail);
  const held = getDb().prepare("SELECT id FROM effects WHERE state = 'held' ORDER BY id");
  if (process.env.SETTLE) await settleUnfinished(Date.now() + ${DAY});
  console.log('begins');
  left = Number(process.env.STEP ?? Infinity);
  for (const { id } of held.all()) await runEffect(id, { now: Date.now, signal: new AbortController().signal });
  console.log('finished');
`;

/** Puts the stand-ins in the place of quail's performers, as vi.mock does here. */
const standIns: Plugin = {
  name: 'stand-ins',
  setup(b) {
    b.onResolve({ filter: /^\.\/perform$/ }, () => ({ path: 'perform', namespace: 'stand-ins' }));
    b.onLoad({ filter: /./, namespace: 'stand-ins' }, () => ({
      resolveDir: repo,
      loader: 'ts',
      contents: `
        import * as real from './src/autonomy/perform/index';
        import { withStandIns } from './test/fakes/performers';
        export const { performerOf } = withStandIns(real);`,
    }));
  },
};

beforeAll(async () => {
  await build({
    stdin: { contents: OTHER_QUAIL, resolveDir: repo, loader: 'ts' },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    plugins: [standIns],
    logLevel: 'error',
  });
}, 60_000);

const running = new Set<ReturnType<typeof spawn>>();
afterEach(() => {
  for (const child of running) child.kill('SIGKILL');
  running.clear();
  closeDb();
  noStandIns();
  vi.unstubAllEnvs();
});

const outbox = () => join(dirname(dbPath()), 'outbox');
/** What is left of the locks that say that a quail is at an act on this database. */
const locks = () => (existsSync(stateDir()) ? readdirSync(stateDir()).filter((name) => name.includes(dbName())) : []);

/** A database of its own, with what a quail there would have done so far. */
function newQuail(): void {
  closeDb();
  vi.stubEnv('QUAIL_DB', join(realTempDir('crash'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(realTempDir('crash-config'), 'quail'));
  putInPlace('mail.send', outboxPerformer(outbox()));
  checkEpoch();
}

/**
 * Starts another quail on this database, and calls `onLine` when it begins, or with STAYS when it is at an act that
 * never ends. Gives a promise of whether it came to its end.
 */
function otherQuail(env: Record<string, string> = {}, onLine: (kill: () => void) => void = () => {}) {
  const child = spawn(process.execPath, [bundle], {
    env: { ...process.env, OUTBOX: outbox(), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  running.add(child);
  let finished = false;
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line === (env.STAYS ? 'acts' : 'begins')) onLine(() => child.kill('SIGKILL'));
    if (line === 'finished') finished = true;
  });
  return once(child, 'close').then(([code]) => {
    running.delete(child);
    if (!finished && code !== null) throw new Error(`The other quail ended with ${code}`);
    return finished;
  });
}

const MAIL: EffectDraft = {
  kind: 'mail.send',
  scope: 'to:ana@example.com',
  recipients: ['ana@example.com'],
  shown: { title: 'Send a mail to Ana', rows: [] },
};
const TODO: EffectDraft = {
  kind: 'todo.add',
  scope: 'todos',
  recipients: [],
  shown: { title: 'Add a to-do', rows: [] },
};

let count = 0;
function held(draft: EffectDraft): EffectRow {
  count++;
  return proposeRow(draft, {
    tool: 'tool',
    args: { action: 'add', text: `text ${count}` },
    key: `key-${count}`,
    cause: `job:${count}`,
    control: OWNER_SAID,
    content: OWNER_SAID,
    model: 'ornith',
    origin: 'initiative',
    state: 'held',
    due: Date.now(),
    by: 'owner',
  });
}

const stateOf = (id: number) => getDb().prepare('SELECT state FROM effects WHERE id = ?').get(id)?.state;
const sent = () => (existsSync(outbox()) ? readFileSync(outbox(), 'utf8').trim().split('\n') : []);
const news = () =>
  getDb()
    .prepare('SELECT kind FROM inbox ORDER BY id')
    .all()
    .map(({ kind }) => kind);

/** What this quail does when it starts after the other one died, and a day has passed. */
async function startAgain(id: number): Promise<void> {
  await settleUnfinished(Date.now() + DAY);
  await runEffect(id, { now: Date.now, signal: new AbortController().signal });
}

/**
 * Has a quail do one act and die at its first step, then another at its second, and so on until one comes to its end.
 * Gives each way in which the row was left, with how often the act had happened.
 */
async function dieAtEachStep(draft: EffectDraft, happened: () => number): Promise<string[]> {
  const found = new Set<string>();
  for (let step = 1; ; step++) {
    newQuail();
    const { id } = held(draft);
    closeDb();
    const finished = await otherQuail({ STEP: String(step) });
    const [left, before] = [stateOf(id), happened()];
    found.add(`${left}, happened ${before}`);
    expect(checkEpoch(), `step ${step}`).toBe('same');
    if (before && draft.recipients.length)
      expect(JSON.parse(readFileSync(epochPath(), 'utf8'))).toMatchObject({ sent: id, times: 1 });
    await startAgain(id);
    const [state, after] = [stateOf(id), happened()];
    // What was never begun is done now. What was begun isn't begun again, and the row says what is so.
    expect(after, `step ${step}`).toBe(left === 'held' ? 1 : before);
    expect(state, `step ${step}`).toBe(after ? 'done' : 'failed');
    expect(news(), `step ${step}`).toEqual([`effect.${state}`]);
    if (left !== 'done') expect(locks(), `step ${step}`).toEqual([]);
    if (finished) return [...found];
  }
}

describe('a quail that is killed', () => {
  it('at any step of a mail has sent it once or not at all, and the row says which', async () => {
    const left = await dieAtEachStep(MAIL, () => sent().length);
    expect(left).toEqual(['held, happened 0', 'sending, happened 0', 'sending, happened 1', 'done, happened 1']);
  }, 60_000);

  it('at any step of a change to its own records has made it whole or not at all', async () => {
    const left = await dieAtEachStep(TODO, () => listTodos().length);
    expect(left).toEqual(['held, happened 0', 'sending, happened 0', 'done, happened 1']);
  }, 60_000);

  it('again and again, at any moment, does each of 100 once and lies about none', async () => {
    newQuail();
    inTransaction(() => {
      for (let i = 0; i < 100; i++) held(MAIL);
    });
    closeDb();
    let kills = 0;
    const killSoon = (kill: () => void) => setTimeout(kill, Math.random() * 60);
    while (!(await otherQuail({ SETTLE: 'yes' }, killSoon))) kills++;
    expect(kills).toBeGreaterThan(0);
    const [done, happened] = [new Set<string>(), sent()];
    for (const { key, state } of getDb().prepare('SELECT key, state FROM effects').all())
      if (state === 'done') done.add(String(key));
      else expect(state).toBe('failed');
    expect(happened).toHaveLength(new Set(happened).size);
    expect(new Set(happened)).toEqual(done);
    expect(done.size).toBeGreaterThan(0);
  }, 120_000);
});

describe('two quails at once', () => {
  it('leave alone what the other is still at, however long ago it began, until it is gone', async () => {
    newQuail();
    const { id } = held(MAIL);
    let kill = () => {};
    let ends: Promise<boolean> = Promise.resolve(true);
    await new Promise<void>((resolve) => {
      ends = otherQuail({ STAYS: 'yes' }, (killIt) => {
        kill = killIt;
        resolve();
      });
    });
    await settleUnfinished(Date.now() + DAY);
    expect(stateOf(id)).toBe('sending');
    kill();
    expect(await ends).toBe(false);
    await settleUnfinished(Date.now() + DAY);
    expect(stateOf(id)).toBe('failed');
    expect(locks()).toEqual([]);
  }, 60_000);

  it('do each of 100 once between them', async () => {
    newQuail();
    const keys = inTransaction(() => Array.from({ length: 100 }, () => held(MAIL).key));
    closeDb();
    expect(await Promise.all([otherQuail(), otherQuail()])).toEqual([true, true]);
    expect(sent().sort()).toEqual(keys.sort());
  }, 60_000);
});
