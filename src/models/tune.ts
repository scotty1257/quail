import { type Config, followTune, type LocalServer, type Mode, type SamplingKey } from '../config';
import { removeConfigValue, saveConfigValue } from '../config/edit';
import { fits, type Limits, limitsOf, wantedNumber } from '../config/ranges';
import { shortModel } from '../custom/agents';
import type { Sampling } from '../llm/backend';
import { isHosted, remoteModel } from '../llm/providers';
import { reloadAlone } from '../llm/reloadgate';
import { configPath } from '../paths';
import { tildify } from '../util/format';
import { codeSpan } from '../util/mdtext';
import { ggufSampling } from './gguf';
import { whileUsing } from './inuse';
import {
  iniSafe,
  LOCAL_CTX_SIZE,
  llamaHealth,
  type ModelListEntry,
  managedLocal,
  modelsFolderPath,
  readModelList,
  singleModelMessage,
  writeModelsPreset,
} from './llamastart';
import {
  askToLoad,
  ctxSizeLimits,
  localContextWindow,
  localSampling,
  missingLocalModel,
  modelPathFor,
  scanModelsDir,
  tunedBatchSize,
  tunedCtxSize,
} from './local';
import { QWEN4_BATCH, type RecommendedSampling } from './sampling';

/**
 * /tune: each local model's own values, which the owner sets by hand. The answering values (sampling) go with every
 * request, from the next one on, and are no part of the prompt. The loading values (context window, prompt batch) go
 * into the models preset of quail's own llama-server (writeModelsPreset), so the model has to load again to get them.
 * This file holds all that the surfaces share: which values there are, what applies now, what the model's maker
 * suggests, saving and reloading. Where a value is unset, everything is as it was without /tune.
 */

type LoadKey = 'ctxSize' | 'batchSize';
export type TuneKey = SamplingKey | LoadKey;

export interface TuneRow {
  key: TuneKey;
  group: 'Answering' | 'Loading';
  label: string;
  /** What the value does, in a sentence or two. */
  help: string;
  min: number;
  max: number;
  integer: boolean;
  /** The owner's value; absent when nothing is set. */
  value?: number;
  /**
   * What applies now, in words: '0.8', '0.2 in code mode', '1 thinking, 0.7 direct', "the server's own". A loading
   * value the running server hasn't read yet is '65536 after a reload'.
   */
  now: string;
  /** What the maker suggests; `value` is what m sets, absent when m resets the row. */
  maker?: { text: string; value?: number };
  /** Why this row can't be changed. */
  locked?: string;
}

export interface TuneView {
  model: string;
  /** The model's name, short enough for a heading. */
  name: string;
  rows: TuneRow[];
  /**
   * The running server has other load values for the model than the saved ones (reloadTuned gives it those), whether
   * the model is loaded with them or would be at the next message.
   */
  reload: boolean;
}

interface Kind {
  label: string;
  help: string;
  /** The llama-server flags that set it, as `[local] args` and the router's list write them. */
  flags: string[];
  /** What llama-server 1.2.0 uses when neither the request, its flags nor the GGUF say. */
  usual: number;
}

const ANSWERING: Record<SamplingKey, Kind> = {
  temperature: {
    label: 'Temperature',
    help: 'How freely the model picks its words: low keeps to the likeliest ones, high varies more.',
    flags: ['--temp', '--temperature'],
    usual: 0.8,
  },
  topP: {
    label: 'Top-p',
    help: 'Picks from the likeliest words that together reach this share. 1 turns it off.',
    flags: ['--top-p'],
    usual: 0.95,
  },
  topK: {
    label: 'Top-k',
    help: 'Picks from this many of the likeliest words. 0 turns it off.',
    flags: ['--top-k'],
    usual: 40,
  },
  minP: {
    label: 'Min-p',
    help: 'Leaves out words less likely than this share of the likeliest one. 0 turns it off.',
    flags: ['--min-p'],
    usual: 0.05,
  },
  presencePenalty: {
    label: 'Presence penalty',
    help: 'Above 0 it holds back words the reply already has, below 0 it favours them. 0 turns it off.',
    flags: ['--presence-penalty'],
    usual: 0,
  },
  repeatPenalty: {
    label: 'Repeat penalty',
    help: 'Above 1 it holds back words used a moment ago, against loops. 1 turns it off.',
    flags: ['--repeat-penalty'],
    usual: 1,
  },
};

const LOADING: Record<LoadKey, Kind> = {
  ctxSize: {
    label: 'Context window',
    help: 'How many tokens of the conversation the model can see. A larger window takes more memory.',
    flags: ['-c', '--ctx-size'],
    usual: LOCAL_CTX_SIZE,
  },
  batchSize: {
    label: 'Prompt batch size',
    help: 'How many tokens of a prompt the model reads at a time. More is faster and takes more memory.',
    flags: ['-ub', '--ubatch-size'],
    usual: 512,
  },
};

const SAMPLING_KEYS = Object.keys(ANSWERING) as SamplingKey[];
const LOAD_KEYS = Object.keys(LOADING) as LoadKey[];

/** Whether a value is one the model loads with, rather than one that goes with each request. */
export const isLoadKey = (key: TuneKey): key is LoadKey => Object.hasOwn(LOADING, key);

/** Whether `key`, as a client sent it, names one of /tune's values. */
export const isTuneKey = (key: string): key is TuneKey => Object.hasOwn(ANSWERING, key) || Object.hasOwn(LOADING, key);

/** The id of a `local/<id>` model in the folder. */
const idOf = (model: string) => model.slice('local/'.length);

/** Why /tune has nothing for `model`, as a sentence to show: it is hosted, or not in the models folder. */
export function untunable(config: Config, model: string): string | undefined {
  if (isHosted(model))
    return `${model} is a hosted model, and /tune is for local ones. Switch to a local model with /model.`;
  const local = managedLocal(config, model);
  if (!local) return undefined;
  return missingLocalModel(idOf(model), scanModelsDir(modelsFolderPath(local)), local.models);
}

/** The owner's sampling value for a model, when it is a number the limits allow. */
function ownSampling(config: Config, model: string, key: SamplingKey): number | undefined {
  const values = config.tune[key];
  const value = Object.hasOwn(values, model) ? values[model] : undefined;
  return fits(value, limitsOf(`tune.${key}`)) ? value : undefined;
}

/**
 * The sampling a request to `model` carries: the owner's values, over the ones recommended for it (Qwen4, which differ
 * with thinking) or the temperature of its mode. With nothing set it is what quail sent before /tune, and what it still
 * sends to a hosted model.
 */
export function requestSampling(config: Config, model: string, mode: Mode, think: boolean): RecommendedSampling {
  const sampling = { ...(localSampling(config, model, think) ?? { temperature: config.temperature[mode] }) };
  if (isHosted(model)) return sampling;
  for (const key of SAMPLING_KEYS) {
    const own = ownSampling(config, model, key);
    if (own !== undefined) sampling[key] = own;
  }
  return sampling;
}

/** The number a flag has in an argument list (`-c 32768`, `-c=32768`): the last one, which is the one that counts. */
function flagNumber(args: string[], flags: string[]): number | undefined {
  const at = args.findLastIndex((a) => flags.includes(a.split('=', 1)[0]));
  if (at < 0) return undefined;
  const equals = args[at].indexOf('=');
  const text = (equals < 0 ? args[at + 1] : args[at].slice(equals + 1))?.trim();
  return text && Number.isFinite(Number(text)) ? Number(text) : undefined;
}

/** The two values of a model that answers otherwise when it thinks, or the one when they are the same. */
const pairText = (thinking: number, direct: number) =>
  thinking === direct ? String(thinking) : `${thinking} thinking, ${direct} direct`;

/** What the rows of the answering group say for a model where nothing is set, and what its maker suggests. */
type Suggested = Record<SamplingKey, Pick<TuneRow, 'now' | 'maker'>>;

/** For a model on a server quail can't look into: only the temperature is quail's, sent with every request. */
function elsewhere(config: Config, mode: Mode): Suggested {
  const rows = Object.fromEntries(SAMPLING_KEYS.map((key) => [key, { now: "the server's own" }])) as Suggested;
  return { ...rows, temperature: { now: `${config.temperature[mode]} in ${mode} mode` } };
}

/**
 * For a model on quail's own llama-server, which fills in what a request leaves out: from its flags, else the maker's
 * values in the GGUF, else its own defaults.
 */
function onOwnServer(config: Config, local: LocalServer, model: string, mode: Mode): Suggested {
  const path = modelPathFor(modelsFolderPath(local), idOf(model));
  const maker: Sampling & { temperature?: number } = path ? ggufSampling(path) : {};
  const thinking = localSampling(config, model, true);
  const direct = localSampling(config, model, false);
  const row = (key: SamplingKey): Pick<TuneRow, 'now' | 'maker'> => {
    const suggestedOrUsual = maker[key] ?? ANSWERING[key].usual;
    const filledIn = flagNumber(local.args, ANSWERING[key].flags) ?? suggestedOrUsual;
    // quail already sends the maker's values for such a model, and one number can't stand for both: m resets the row.
    if (thinking?.[key] !== undefined || direct?.[key] !== undefined) {
      const pair = (left: number) => pairText(thinking?.[key] ?? left, direct?.[key] ?? left);
      return { now: pair(filledIn), maker: { text: pair(suggestedOrUsual) } };
    }
    const now = key === 'temperature' ? `${config.temperature[mode]} in ${mode} mode` : String(filledIn);
    const suggested = maker[key];
    if (!fits(suggested, limitsOf(`tune.${key}`))) return { now };
    return { now, maker: { text: String(suggested), value: suggested } };
  };
  return Object.fromEntries(SAMPLING_KEYS.map((key) => [key, row(key)])) as Suggested;
}

function answeringRows(config: Config, model: string, mode: Mode): TuneRow[] {
  const local = managedLocal(config, model);
  const unset = local ? onOwnServer(config, local, model, mode) : elsewhere(config, mode);
  return SAMPLING_KEYS.map((key) => {
    const value = ownSampling(config, model, key);
    const { label, help } = ANSWERING[key];
    return {
      ...{ key, group: 'Answering', label, help, ...limitsOf(`tune.${key}`), ...unset[key] },
      ...(value === undefined ? {} : { value, now: String(value) }),
    };
  });
}

/** The owner's load value for a model, as the preset has it. */
const ownLoad = (local: LocalServer, id: string, key: LoadKey): number | undefined =>
  key === 'ctxSize' ? tunedCtxSize(local, id) : tunedBatchSize(local, id);

/** The load value quail's preset gives a model, or llama-server's default where the preset has none. */
function presetLoad(config: Config, local: LocalServer, model: string, key: LoadKey): number {
  const own = ownLoad(local, idOf(model), key);
  if (own !== undefined) return own;
  if (key === 'ctxSize') return localContextWindow(config, model) ?? LOADING.ctxSize.usual;
  // Only a Qwen4 model has recommended sampling, and only its section has a batch.
  return localSampling(config, model, false) ? QWEN4_BATCH : LOADING.batchSize.usual;
}

/** Why a load value of `model` can't be set: quail doesn't load it, or the preset can't carry the value. */
function loadLocked(config: Config, model: string, key: LoadKey): string | undefined {
  const local = managedLocal(config, model);
  if (!local)
    return `${model} runs on ${remoteModel(model) ? 'a server of its own' : 'Ollama'}, so quail can't change how it loads.`;
  const flag = local.args.map((a) => a.split('=', 1)[0]).findLast((name) => LOADING[key].flags.includes(name));
  if (flag) return `Set by ${flag} in [local] args. Take it out there to change it here.`;
  if (!iniSafe(idOf(model)))
    return "llama-server's list of models can't hold this name. Rename the model in its folder, without [ ] = ; or #.";
  const { min, max } = ctxSizeLimits(local, idOf(model));
  if (key === 'ctxSize' && max < min)
    return `The model was trained for ${max} tokens, and quail needs a window of ${min} or more.`;
  return undefined;
}

/** What a value of `model` may be: a window goes up to what the model was trained for. */
function limitsFor(config: Config, model: string, key: TuneKey): Limits {
  const local = managedLocal(config, model);
  if (key === 'ctxSize' && local) return ctxSizeLimits(local, idOf(model));
  return limitsOf(isLoadKey(key) ? `local.${key}` : `tune.${key}`);
}

/**
 * Whether /tune sets the context window of `model`, so advice to change it names /tune. For any other model it is a
 * `[context]` entry, which tells quail the window its server has.
 */
export const tunesWindow = (config: Config, model: string): boolean => !loadLocked(config, model, 'ctxSize');

/** The arguments of the model's server, as the router lists them. */
const argsOf = (entry: ModelListEntry): string[] =>
  Array.isArray(entry.status?.args) ? entry.status.args.filter((a) => typeof a === 'string') : [];

/**
 * Whether a model's server with `args` runs with the load value the preset gives. A flag that isn't listed only counts
 * against a value the owner set: a server quail didn't start needn't list the usual ones.
 */
function runsWith(config: Config, local: LocalServer, model: string, key: LoadKey, args: string[]): boolean {
  if (loadLocked(config, model, key)) return true;
  const running = flagNumber(args, LOADING[key].flags);
  if (running === undefined) return ownLoad(local, idOf(model), key) === undefined;
  return running === presetLoad(config, local, model, key);
}

/** What the router says of the model `id`; undefined when it doesn't list it, or the list isn't a router's. */
const entryIn = (list: Awaited<ReturnType<typeof readModelList>>, id: string): ModelListEntry | undefined =>
  list && 'router' in list ? list.router.find((e) => e.id === id) : undefined;

/**
 * The arguments quail's llama-server runs the model with, or would at the next message; undefined when nothing answers
 * or it doesn't list the model.
 */
async function serverArgs(local: LocalServer, id: string): Promise<string[] | undefined> {
  const entry = entryIn(await readModelList(local.port, 1000), id);
  return entry && argsOf(entry);
}

function loadingRow(config: Config, local: LocalServer, model: string, key: LoadKey, running?: string[]): TuneRow {
  const { label, help, flags } = LOADING[key];
  const value = ownLoad(local, idOf(model), key);
  const locked = loadLocked(config, model, key);
  const applies = (locked && flagNumber(local.args, flags)) ?? presetLoad(config, local, model, key);
  const waits = running !== undefined && !runsWith(config, local, model, key, running);
  return {
    ...{ key, group: 'Loading', label, help, ...limitsFor(config, model, key) },
    ...(value === undefined ? {} : { value }),
    now: waits ? `${applies} after a reload` : String(applies),
    ...(locked ? { locked } : {}),
  };
}

/**
 * The values of `model` as every surface shows them, with those another quail saved meanwhile (followTune). Asks quail's
 * llama-server what it runs the model with, for a second at most; a model on any other server has the answering rows only.
 */
export async function tuneView(config: Config, model: string, mode: Mode): Promise<TuneView> {
  try {
    followTune(config);
  } catch {
    // The values quail runs with are still the ones to show; saving says what is wrong with the file.
  }
  const view = { model, name: shortModel(model), rows: answeringRows(config, model, mode), reload: false };
  const local = managedLocal(config, model);
  if (!local) return view;
  const running = await serverArgs(local, idOf(model));
  view.rows.push(...LOAD_KEYS.map((key) => loadingRow(config, local, model, key, running)));
  view.reload = !!running && !LOAD_KEYS.every((key) => runsWith(config, local, model, key, running));
  return view;
}

/** What the owner typed for a row: the number, or the sentence that says what would fit. */
export function parseTuneInput(row: TuneRow, text: string): { ok: true; value: number } | { ok: false; error: string } {
  if (row.locked) return { ok: false, error: row.locked };
  const value = text.trim() === '' ? Number.NaN : Number(text);
  return fits(value, row) ? { ok: true, value } : { ok: false, error: `Use ${wantedNumber(row)}.` };
}

/**
 * Save a value for `model` in config.toml, or take it out when `value` is undefined, and change `config` in place, so
 * every conversation on it has the value from its next request on. Throws a sentence, with nothing changed, when the
 * value doesn't fit, the row can't be changed or the file can't be edited safely.
 */
export function saveTune(path: string, config: Config, model: string, key: TuneKey, value: number | undefined): void {
  const refused = untunable(config, model) ?? (isLoadKey(key) ? loadLocked(config, model, key) : undefined);
  if (refused) throw new Error(refused);
  const [table, id, values] = isLoadKey(key)
    ? [`local.${key}`, idOf(model), config.local[key]]
    : [`tune.${key}`, model, config.tune[key]];
  if (value === undefined) {
    removeConfigValue(path, table, id);
    delete values[id];
    return;
  }
  const limits = limitsFor(config, model, key);
  if (!fits(value, limits)) throw new Error(`Use ${wantedNumber(limits)}.`);
  saveConfigValue(path, table, id, value);
  values[id] = value;
}

/** How long the router may take to read its preset again: it first stops the model whose values changed. */
const RELOAD_TIMEOUT_MS = 30_000;

let reloads = 0;
/**
 * How many times this quail had the server take new load values. A window a server named before the last of them may be
 * gone, so a conversation that remembers one (Session.windowOf) asks again.
 */
export const reloadCount = (): number => reloads;

/**
 * Give quail's llama-server the saved load values, and load `model` again when it was loaded. Resolves to the sentence
 * to show, and throws with one when the values didn't get there, or while a request to a local model is out: its reply
 * would be cut off. Requests made meanwhile wait (reloadgate.ts). The caller asks only while quail is idle, since a turn
 * that runs a tool has no request out.
 */
export const reloadTuned = (config: Config, model: string): Promise<string> =>
  reloadAlone(() => whileUsing(model, () => reloadNow(config, model), 'loading'));

async function reloadNow(config: Config, model: string): Promise<string> {
  const refused = untunable(config, model);
  if (refused) throw new Error(refused);
  const local = managedLocal(config, model);
  if (!local) throw new Error(loadLocked(config, model, 'ctxSize'));
  const { port } = local;
  const before = await readModelList(port);
  if (!before && (await llamaHealth(port)) === 'down')
    return "llama-server isn't running. It has the new values when quail next starts it.";
  if (before && 'single' in before) throw new Error(singleModelMessage(port, before.single));
  followTune(config);
  writeModelsPreset(local);
  const after = await readModelList(port, RELOAD_TIMEOUT_MS, { reload: true });
  if (!after) throw new Error(`llama-server on port ${port} didn't answer. Try again in a moment.`);
  const entry = entryIn(after, idOf(model));
  if (!entry || !LOAD_KEYS.every((key) => runsWith(config, local, model, key, argsOf(entry))))
    throw new Error(
      `llama-server on port ${port} isn't the one quail started, so it can't take the new values. Stop it, and quail starts its own.`,
    );
  reloads++;
  const name = shortModel(model);
  // Only a model that was in memory: loading any other would put out the one that is.
  const asked =
    entryIn(before, idOf(model))?.status?.value === 'loaded' ? await askToLoad(port, idOf(model)) : undefined;
  return asked?.kind === 'accepted' || asked?.kind === 'running'
    ? `${name} is loading with the new values.`
    : `${name} loads with the new values at your next message.`;
}

/** The view as Markdown, for a front end without a panel. */
export function tuneMarkdown(view: TuneView): string {
  const table = (group: TuneRow['group']) => {
    const rows = view.rows.filter((r) => r.group === group);
    if (!rows.length) return [];
    const lines = rows.map((r) => `| ${r.label} | ${r.now} | ${r.maker?.text ?? '–'} |`);
    return [`| ${group} | Now | Maker suggests |`, '| --- | --- | --- |', ...lines, ''];
  };
  const locked = view.rows.flatMap((r) => (r.locked ? [`- ${r.label}: ${r.locked}`] : []));
  const file = codeSpan(tildify(configPath()));
  return [
    `**Tune** ${codeSpan(view.name)}`,
    '',
    ...table('Answering'),
    ...table('Loading'),
    ...(locked.length ? [...locked, ''] : []),
    `_Change a value with /tune in the terminal or the Quail app, or in ${file} (\`[tune.temperature]\`, \`[local.ctxSize]\`)._`,
  ].join('\n');
}
