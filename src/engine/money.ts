import { existsSync } from 'node:fs';
import type { Config } from '../config';
import { listModels } from '../llm/client';
import { remoteModel } from '../llm/providers';
import { fastModel } from '../models/providerstart';
import { suggestCategories } from '../money/categorise';
import { isCurrency } from '../money/cells';
import { localDay, monthOf } from '../money/dates';
import { hasMoney } from '../money/db';
import { investedByDay, overviewOf, usualSpending } from '../money/figures';
import { applyImport, listImports, previewImport, undoImport } from '../money/import';
import { addHolding, portfolio } from '../money/prices';
import {
  alwaysCategorise,
  countTransactions,
  editTransactions,
  getLayout,
  getPrice,
  listAccounts,
  listHoldings,
  listRules,
  listTransactions,
  moneyData,
  pairAgain,
  removeAccount,
  removeHolding,
  removeRule,
  saveAccount,
  setBalance,
  setBudget,
  setLayout,
  unpairTransfer,
} from '../money/records';
import { MoneyRefusal } from '../money/refusal';
import { type Account, DEFAULT_LAYOUT, type Holding, type Preview, type TypedHolding } from '../money/types';
import { moneyBackupsDir, moneyDbPath } from '../paths';
import { noSchedulesHere } from '../schedule/manage';
import { surface } from '../util/surface';
import { within } from '../util/within';
import type { DataContext, DataRequest, DataResult } from './data';
import type { ErrorCode } from './protocol/errors';
import type { Method } from './protocol/intents';
import type { MethodResult } from './protocol/results';
import { firstThatFit, REPLY_ROOM, replyBytes } from './replysize';
import type { StatementUploads } from './uploads';

/*
 * The Money page's requests (protocol 1.36): each is checked here and handed to src/money, which does the work. They
 * are for the desktop app on the owner's Mac alone. data.ts refuses every other client before a request gets here.
 */

type MoneyMethod = Extract<Method, `money.${string}`>;
export type MoneyRequest = Extract<DataRequest, { method: MoneyMethod }>;
type Params<M extends MoneyMethod> = Extract<MoneyRequest, { method: M }>['params'];

/** What anyone but the app on the owner's Mac is told. */
export const ONLY_THE_APP = 'Money can only be seen and changed in the Quail app on your Mac.';

/** Whether a method is about money, by the start of its name, so that one added later is kept from others too. */
export const isAboutMoney = (method: string): boolean => method.startsWith('money.');

export const isMoneyRequest = (frame: DataRequest): frame is MoneyRequest => isAboutMoney(frame.method);

/**
 * Serves one of them, on the owner's Mac only: `quail web`, or an engine on another system, never makes a money.db.
 * Never throws, and an error that isn't written for the owner is not passed on.
 */
export async function serveMoney(ctx: DataContext, frame: MoneyRequest): Promise<DataResult> {
  if (surface() === 'web' || noSchedulesHere() !== undefined) return failure('unavailable', ONLY_THE_APP);
  try {
    // The type of HANDLERS pairs each method with its params, which tsc can't follow through a union.
    const serve = HANDLERS[frame.method] as (params: unknown, ctx: DataContext) => Reply<MoneyMethod>;
    return { ok: true, result: await serve(frame.params, ctx) };
  } catch (e) {
    return refusalFor(e);
  }
}

type Reply<M extends MoneyMethod> = MethodResult<M> | Promise<MethodResult<M>>;

const HANDLERS: { [M in MoneyMethod]: (params: Params<M>, ctx: DataContext) => Reply<M> } = {
  'money.overview': overview,
  'money.transactions': transactions,
  'money.edit': edit,
  'money.unpair': ({ id }) => ({ done: unpairTransfer(id) }),
  'money.pair': ({ id, with: otherId }) => ({ done: pairAgain(id, otherId) }),
  'money.account.save': saveOneAccount,
  'money.account.remove': ({ id }) => ({ removed: removeAccount(id) }),
  'money.balance': ({ accountId, cents, on }) => {
    accountWith(accountId);
    setBalance(accountId, cents, on);
    return { account: accountWith(accountId) };
  },
  'money.budget': ({ category, cents }) => {
    setBudget(category, cents);
    return { category, cents };
  },
  'money.holding.save': async (typed) => named(await addHolding(holdingOf(typed), new AbortController().signal)),
  'money.holding.remove': ({ id }) => {
    const holding = listHoldings().find((h) => h.id === id);
    if (!holding || !removeHolding(id)) throw new MoneyRefusal('That holding is no longer there.');
    return named(holding);
  },
  'money.rules': () => ({ rules: listRules() }),
  'money.rule.remove': ({ id }) => {
    removeRule(id);
    return { rules: listRules() };
  },
  'money.upload': (part, ctx) => ({ received: uploadsOf(ctx).add(part) }),
  'money.preview': ({ upload, accountId, mapping }, ctx) =>
    inOneFrame(previewImport(accountId, uploadsOf(ctx).text(upload), mapping)),
  'money.import': ({ upload, accountId, mapping }, ctx) => {
    const uploads = uploadsOf(ctx);
    const imported = applyImport(accountId, uploads.text(upload), mapping);
    uploads.remove(upload);
    return imported;
  },
  'money.imports': () => ({ imports: listImports() }),
  'money.undo': ({ importId }) => undoImport(importId),
  'money.suggest': (_, ctx) => suggest(ctx.config, ctx.modelInUse?.()),
  'money.layout': ({ layout }) => ({ layout: setLayout(layout) }),
};

/** How long the page waits for Yahoo before it gets the prices known already. */
const PRICES_WAIT_MS = 3000;

async function overview({ month }: Params<'money.overview'>): Promise<MethodResult<'money.overview'>> {
  const data = hasMoney() ? moneyData(await portfolio(new AbortController().signal, PRICES_WAIT_MS)) : undefined;
  // Looking at the page makes no file.
  const layout = existsSync(moneyDbPath()) ? getLayout() : [...DEFAULT_LAYOUT];
  if (!data) return { overview: null, layout, usual: [], invested: [] };
  const today = localDay(Date.now());
  const shown = month ?? monthOf(today);
  return {
    overview: overviewOf(data, shown, today),
    layout,
    usual: usualSpending(data, shown, today),
    invested: investedByDay(data, today),
  };
}

const PAGE_ROWS = 100;

function transactions({ before, ...filter }: Params<'money.transactions'>): MethodResult<'money.transactions'> {
  const found = listTransactions({ ...filter, before, limit: PAGE_ROWS + 1 });
  // At least one, so a page asking for the rest gets there. A bank can write any length of text.
  const rows = firstThatFit(found.slice(0, PAGE_ROWS), REPLY_ROOM, 1);
  const last = rows.at(-1);
  return {
    rows,
    total: countTransactions(filter),
    ...(last && rows.length < found.length && { next: { on: last.on, id: last.id } }),
  };
}

function edit({ ids, always, category, note }: Params<'money.edit'>): MethodResult<'money.edit'> {
  if (!always) return { changed: editTransactions(ids, { category, note }) };
  if (!category) throw new MoneyRefusal('Choose a category to always use.');
  return { changed: alwaysCategorise(ids, { category, note }) };
}

function accountWith(id: number): Account {
  const account = listAccounts().find((a) => a.id === id);
  if (!account) throw new MoneyRefusal('That account is no longer there.');
  return account;
}

function saveOneAccount(params: Params<'money.account.save'>): MethodResult<'money.account.save'> {
  const { currency, id: changed } = params;
  if (currency !== undefined && !isCurrency(currency))
    throw new MoneyRefusal(`Quail doesn't know the currency ${currency}. Use the code of one, like USD.`);
  if (currency === undefined && changed === undefined && !hasMoney())
    throw new MoneyRefusal('Choose the currency of your accounts.');
  const { id, signsKept } = saveAccount(params);
  return { account: accountWith(id), ...(signsKept && { signsKept }) };
}

/** The holding that was typed: the protocol lets through one with either its units or its fund. */
const holdingOf = ({ units = '', fund, ...rest }: Params<'money.holding.save'>): TypedHolding =>
  fund ? { ...rest, fund } : { ...rest, units };

const named = (holding: Holding) => ({
  ...holding,
  name: holding.fund?.name ?? getPrice(holding.symbol)?.name ?? holding.symbol,
});

function uploadsOf(ctx: DataContext): StatementUploads {
  if (!ctx.uploads) throw new Error('This client can send no statement.');
  return ctx.uploads;
}

/** How many skipped lines a preview too long for one frame still lists. */
const SKIPPED_SHOWN = 200;

/** The preview, with as many of its rows as one frame takes and how many were left out. */
function inOneFrame(preview: Preview): MethodResult<'money.preview'> {
  if (replyBytes(preview) <= REPLY_ROOM) return { ...preview };
  const { read, skipped: allSkipped } = preview;
  const skipped = allSkipped.slice(0, SKIPPED_SHOWN);
  const allRows = read.kind === 'rows' ? read.rows : [];
  const holding = (rows: typeof allRows): MethodResult<'money.preview'> => ({
    ...preview,
    skipped,
    read: read.kind === 'rows' ? { ...read, rows, skipped } : read,
    leftOut: { rows: allRows.length - rows.length, skipped: allSkipped.length - skipped.length },
  });
  const room = REPLY_ROOM - replyBytes(holding([]));
  if (room < 0)
    throw new MoneyRefusal('This file has texts too long to show. Check that it is a statement from your bank.');
  return holding(firstThatFit(allRows, room));
}

/** The run under way, which a second request shares. */
let suggesting: Promise<MethodResult<'money.suggest'>> | undefined;

function suggest(config: Config, inUse: string | undefined): Promise<MethodResult<'money.suggest'>> {
  suggesting ??= suggestNow(config, inUse).finally(() => {
    suggesting = undefined;
  });
  return suggesting;
}

/** How long Ollama may take to say which models it has. */
const MODELS_WAIT_MS = 5000;

/** Until Ollama has said that a model runs here, it counts as one that doesn't. So it is asked first. */
async function suggestNow(config: Config, inUse: string | undefined): Promise<MethodResult<'money.suggest'>> {
  const isAsked = remoteModel(fastModel(config, inUse)) === undefined;
  const models = isAsked ? await within(MODELS_WAIT_MS, listModels(config.host)).catch(() => undefined) : [];
  const done = await suggestCategories(config, new AbortController().signal, inUse);
  if ('refused' in done && !models) return { refused: 'Ollama is not answering. Start it, then try again.' };
  return done;
}

// --- What went wrong ---

const failure = (code: ErrorCode, message: string): DataResult => ({ ok: false, error: { code, message } });

/** SQLite's codes for a file that is in use, and for one that is damaged, is no database or can't be read. */
const BUSY = [5, 6];
const UNREADABLE = [10, 11, 14, 26];
/** What the file system says of a file that can't be opened. */
const NOT_OPENED = ['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'];

/** The error as the page may show it: a refusal's own sentence, and one written here for anything else. */
function refusalFor(e: unknown): DataResult {
  if (e instanceof MoneyRefusal) return failure('invalid', e.message);
  const { code, errcode } = (e ?? {}) as { code?: unknown; errcode?: unknown };
  // The low byte is the kind of error; the rest says more of it.
  const kind = typeof errcode === 'number' ? errcode & 0xff : -1;
  if (BUSY.includes(kind)) return failure('busy', 'Your money records are in use. Try again in a moment.');
  if (UNREADABLE.includes(kind) || NOT_OPENED.includes(String(code))) return failure('unavailable', howToGoBack());
  return failure('unavailable', 'Quail could not do that with your money records. Try again.');
}

/**
 * What to do about a file that can't be read. SQLite would write a log that was left beside it into the copy put in its
 * place, and ruin that too, so all three files go. Any quail that still has the file open would write to it, so each
 * has to quit first. The copy stays in its folder, in case this one goes wrong as well.
 */
function howToGoBack(): string {
  const db = moneyDbPath();
  return `Quail can't read your money records. To go back to the last backup, quit Quail and every quail in a terminal, move ${db}, ${db}-wal and ${db}-shm to another folder, and copy the newest file in ${moneyBackupsDir()} to ${db}.`;
}
