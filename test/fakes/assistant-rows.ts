import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { Json } from '../../src/autonomy/digest';
import type { EffectRow } from '../../src/autonomy/effect';
import { checkEpochOnce } from '../../src/autonomy/epoch';
import { OWNER_SAID } from '../../src/autonomy/label';
import type { GrantDraft } from '../../src/autonomy/offer';
import { type Config, DEFAULTS } from '../../src/config';
import { configPath } from '../../src/paths';
import * as store from '../../src/store/assistant';
import { closeDb, getDb } from '../../src/store/db';
import { effectTool } from '../../src/tools/assistant/effecttools';
import { realTempDir, stubHome } from '../helpers';
import { calm } from './effect-tools';
import { noStandIns } from './performers';

/**
 * Rows for the two commands about the assistant, /assistant and `quail assistant`, in a database of their own. A test
 * file mocks `src/autonomy/perform` and `src/tools/assistant/effecttools` with the fakes beside this, and
 * `node:child_process`, so that nothing here reaches an app.
 */

const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
/** Two in the afternoon by this Mac's clock, whatever its time zone is. */
export const NOW = new Date(2026, 11, 28, 14, 22).getTime();
export const ANA = 'ana@example.com';

export const settings = (toml = '[assistant]\non = true\n'): void => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), toml);
};

export const assistantConfig = (): Config => {
  const config = structuredClone(DEFAULTS);
  return { ...config, models: { ...config.models, chat: 'local/ornith' } };
};

/** A Mac with the assistant on and started, at NOW. */
export function assistantAtWork(): void {
  const home = realTempDir('assistant-home');
  mkdirSync(join(home, 'Quail'));
  stubHome(home);
  vi.stubEnv('QUAIL_DB', join(realTempDir('assistant'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('assistant-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('assistant-state'), 'quail'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: vi.fn(), unref: () => {} })) as never);
  settings();
  store.startRunning(NOW);
  checkEpochOnce(); // which writes the mark of a new database, once
}

export function assistantGone(): void {
  closeDb();
  noStandIns();
  calm();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
}

interface Call {
  tool: string;
  args: { [name: string]: Json };
}
export const mail = (text = 'Yes, Thursday.', to = ANA): Call => ({ tool: 'mail', args: { to, text } });
export const reminder = (title = 'Milk', list = 'Quail'): Call => ({ tool: 'reminders', args: { list, title } });
export const todo = (text = 'Call the dentist'): Call => ({ tool: 'todos', args: { action: 'add', text } });

let count = 0;
const NO_RUN = { run: { id: 'r', purpose: 'initiative', ref: '', cause: 'c', pieces: [], ownWords: '' } };

/** A row as quail writes one: a card, unless `o` says otherwise. */
export function propose({ tool, args }: Call, o: Partial<store.NewEffect> = {}, now = Date.now()): EffectRow {
  const about = { background: NO_RUN, hasRead: OWNER_SAID, config: assistantConfig() };
  const draft = effectTool(tool)?.effect?.(args as never, about as never);
  if (!draft || 'problem' in draft) throw new Error(`no draft: ${JSON.stringify(draft)}`);
  count++;
  const from = { model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: OWNER_SAID } as const;
  const own = { ...from, tool, args: draft.args ?? args, key: `key ${count}`, cause: `job:${count}` };
  return store.proposeRow(draft, { ...own, state: 'waiting', ...o } as store.NewEffect, now);
}

/** A row that goes out by itself, `due` minutes from now. */
export const goingOut = (call: Call, grant: number, due = 10) =>
  propose(call, { state: 'held', due: Date.now() + due * MINUTE, by: 'grant', grant });

/** The states a card goes through on its way to where a test wants it: the table refuses any other move. */
const WAY = {
  ...{
    sending: ['held', 'sending'],
    done: ['held', 'sending', 'done'],
    failed: ['held', 'sending', 'failed'],
    unknown: ['held', 'sending', 'unknown'],
  },
  ...{ undone: ['held', 'sending', 'done', 'undone'], stopped: ['held', 'stopped'] },
  ...{ declined: ['declined'], edited: ['edited'], expired: ['expired'] },
} as const;

/** Has a row come to an end, past every function that would do or check anything. A card gets the owner's yes first. */
export function became(row: EffectRow, state: keyof typeof WAY, o: { [column: string]: string | number } = {}): number {
  const set = (columns: { [column: string]: string | number }) => {
    const names = Object.keys(columns);
    const sql = `UPDATE effects SET ${names.map((name) => `${name} = :${name}`)} WHERE id = :id`;
    getDb()
      .prepare(sql)
      .run({ ...columns, id: row.id });
  };
  if (row.decidedBy === null && state !== 'expired')
    set({ decided_by: 'owner', decided_on: 'terminal', decided: Date.now() });
  for (const next of WAY[state]) if (next !== row.state) set({ state: next });
  set({ changed: Date.now(), ...o });
  return row.id;
}

export const stateOf = (id: number) => store.readEffect(id)?.state;

export const TO_ANA: GrantDraft = {
  ...{ kind: 'mail.send', scope: `to:${ANA}`, from: [`mail:${ANA}`], mayTell: [], mission: null, perDay: 10 },
  expires: NOW + 90 * DAY,
};
export const ADD_REMINDERS: GrantDraft = {
  ...{ kind: 'reminder.add', scope: 'list:Quail', from: 'anyone', mayTell: [], mission: null, perDay: 30 },
  expires: NOW + 365 * DAY,
};
export const mayDo = (draft: GrantDraft = TO_ANA, now = NOW) =>
  store.addGrant(draft, { said: 'Quail may do this.', on: 'desktop', now });
export const liveGrants = () => store.readGrants(Date.now());

/** A question that a run asked. Gives its id. */
export function ask(text: string, choices: string[] = []): number {
  const row = { runner: 'initiative', ref: 'x', text, choices: JSON.stringify(choices), state: 'open' };
  const when = { until: Date.now() + DAY, made: Date.now(), changed: Date.now() };
  const all = { ...row, ...when, label: JSON.stringify(OWNER_SAID) };
  const names = Object.keys(all);
  const sql = `INSERT INTO questions (${names}) VALUES (${names.map((name) => `:${name}`)})`;
  return Number(getDb().prepare(sql).run(all).lastInsertRowid);
}
