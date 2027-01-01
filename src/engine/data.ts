import { realpathSync } from 'node:fs';
import type { EggLook } from '../art/egglook';
import type { Surface } from '../autonomy/desk';
import { type Config, followServers, type Mode, readConfig, routeModel } from '../config';
import { saveConfigValue, saveThinkLevel, type TomlScalar } from '../config/edit';
import { CONFIG_FIELDS, type ConfigField, saveField } from '../config/fields';
import { MCP_SERVER_NAME, mcpServerProblem, removeMcpServerFromFile, saveMcpServer } from '../config/mcpedit';
import { savedNotes, savedValues } from '../config/saved';
import { NAME as SKILL_NAME, scanSkills } from '../custom/skills';
import { doctorMarkdown, runDoctor } from '../doctor';
import type { Check } from '../doctor/check';
import { buildCatalog } from '../extensions/catalog';
import { effectiveMcpServers } from '../extensions/mcpservers';
import { discoverPlugins } from '../extensions/plugins';
import { readUserSkill, saveUserSkill, trashUserSkill } from '../extensions/skillfile';
import { mcpItemId, setItemEnabled, setPluginEnabled, skillItemId } from '../extensions/state';
import { gitGlances } from '../git/glance';
import { inspectConversation } from '../interaction/describe';
import { completePaths, createPathCache } from '../interaction/mentionpaths';
import { listModelChoices, PICKER_CATALOGUE_MAX_AGE_MS } from '../interaction/modellist';
import { cutSessionRows } from '../interaction/sessionrows';
import { BLANK_TITLE, sessionTitle, wholeCharacters } from '../interaction/text';
import { levelRefusal, offeredLevels, startingLevel, type ThinkLevel, thinkOf } from '../llm/thinklevels';
import type { McpHost } from '../mcp/host';
import type { McpServerConfig } from '../mcp/transport';
import { saveMemory } from '../memory';
import { entitiesWithCounts, recordsAbout } from '../memory/classify';
import { undoOwnChange } from '../memory/commands';
import { recentEpisodes, searchEpisodes } from '../memory/episodes';
import { rebuildProfile, storedProfile } from '../memory/profile';
import { isLoadKey, isTuneKey, reloadTuned, saveTune, tuneView, untunable } from '../models/tune';
import { ModelInUse, unloadModels } from '../models/unload';
import { configPath } from '../paths';
import { realTarget } from '../pathutil';
import {
  addFromPage,
  noSchedulesHere,
  type Parts,
  removeFromPage,
  runFromPage,
  type Said,
  thisMac,
} from '../schedule/manage';
import { type ScheduleRow, scheduleRows } from '../schedule/state';
import { type AddForm, WHEN_EXAMPLES } from '../schedule/when';
import * as store from '../store/db';
import { folded } from '../store/match';
import {
  activeRecords,
  editRecord,
  forgetRecord,
  type MemoryRecord,
  recordByUid,
  recordHistory,
  restoreRecord,
} from '../store/memory';
import { readTelemetry } from '../telemetry';
import { statsByModel } from '../telemetry/perf';
import { isInside } from '../tools/fs';
import { tildify } from '../util/format';
import { isStrong, mayBeOn, WORKS_ON_THE_MAC } from './assistant';
import { type Input, queueLabel, savedQueue } from './input';
import { isAboutMoney, isMoneyRequest, ONLY_THE_APP, serveMoney } from './money';
import type { ErrorCode } from './protocol/errors';
import type { Frame } from './protocol/frames';
import { modeSchema } from './protocol/intents';
import type { MethodResult, SessionRow, TuneView, WaitedMessages } from './protocol/results';
import { SCHEDULE_LIMITS } from './protocol/version';
import { firstThatFit, REPLY_ROOM, replyBytes } from './replysize';
import type { StatementUploads } from './uploads';
import { cloneProject, hasProject, listProjects, removeProject } from './workspace';

type RequestFrame = Extract<Frame, { kind: 'request' }>;

/** The methods this module serves: the pages' data, as opposed to a conversation's turns. */
export const DATA_METHODS = [
  'sessions.list',
  'sessions.inspect',
  'sessions.rename',
  'sessions.pin',
  'sessions.delete',
  'memory.list',
  'memory.add',
  'memory.edit',
  'memory.forget',
  'memory.restore',
  'memory.undo',
  'memory.history',
  'memory.people',
  'memory.profile',
  'episodes.list',
  'todos.set',
  'config.fields',
  'config.set',
  'thinking.get',
  'thinking.set',
  'tune.get',
  'tune.set',
  'tune.reload',
  'schedules.list',
  'schedules.add',
  'schedules.run',
  'schedules.remove',
  'money.overview',
  'money.transactions',
  'money.edit',
  'money.unpair',
  'money.pair',
  'money.account.save',
  'money.account.remove',
  'money.balance',
  'money.budget',
  'money.holding.save',
  'money.holding.remove',
  'money.rules',
  'money.rule.remove',
  'money.upload',
  'money.preview',
  'money.import',
  'money.imports',
  'money.undo',
  'money.suggest',
  'money.layout',
  'doctor.run',
  'stats.get',
  'models.list',
  'models.unload',
  'files.complete',
  'projects.list',
  'projects.clone',
  'projects.remove',
  'projects.glance',
  'projects.pin',
  'projects.egg',
  'extensions.list',
  'extensions.get',
  'extensions.skill.save',
  'extensions.skill.delete',
  'extensions.mcp.save',
  'extensions.mcp.remove',
  'extensions.enable',
  'extensions.restart',
] as const;

export type DataMethod = (typeof DATA_METHODS)[number];
export type DataRequest = Extract<RequestFrame, { method: DataMethod }>;

/** Whether a request is one of the data methods, which the hub serves without a conversation. */
export function isDataRequest(frame: RequestFrame): frame is DataRequest {
  return (DATA_METHODS as readonly string[]).includes(frame.method);
}

/** The data methods that change what sessions.list answers: once one is done, the hub tells every client. */
const CHANGES_SAVED: ReadonlySet<string> = new Set(['sessions.pin', 'sessions.rename', 'sessions.delete']);

/** Whether a data request that succeeded changed the saved conversations. */
export const changesSaved = (frame: DataRequest): boolean => CHANGES_SAVED.has(frame.method);

/** What a data method needs from whoever serves it (the hub). */
export interface DataContext {
  config: Config;
  /** The folder of a conversation this client follows, or undefined for any other id. */
  cwdOf(sessionId: string): string | undefined;
  /** Whether a conversation is running now: a running one can't be deleted from under its clients. */
  isLive(sessionId: string): boolean;
  /** Gives a running conversation its new title, so its next save keeps it; false when it is not running. */
  renameLive?(sessionId: string, title: string): boolean;
  /** Whether any running conversation is working: a turn, a command or a waiting approval. Unsaid counts as yes. */
  working?(): boolean;
  /** Closes a running conversation that is not working (saved, its pages told); false when a turn or approval holds it. */
  closeIdle?(sessionId: string): Promise<boolean>;
  /** Closes the idle running conversations in a folder, so a project they use can be removed. */
  closeIdleIn?(folder: string): Promise<void>;
  /** The real folders of the running conversations: a project one of them uses can't be removed. */
  liveCwds?: () => string[];
  /** The real path of a folder that is there and that quail may work in (the hub's roots). Unsaid counts as none. */
  usableFolder?(folder: string): string | undefined;
  /** Ends the client's search before this one, which it typed over, and gives the signal that will end this one. */
  searching?: () => AbortSignal;
  /** Replaces the doctor's checks (the tests: the real ones probe the machine). */
  doctor?: () => Promise<Check[]>;
  /**
   * Whether the client is the desktop app on this machine (the hub's transport says so, never a frame). An operator
   * may change the machine settings in OPERATOR_ONLY; absent means a browser client, which may not.
   */
  operator?: boolean;
  /**
   * Where the owner is, by the client's connection: a browser is 'passkey' for five minutes after a check, and 'web'
   * otherwise. What NEEDS_STRONG names can be changed from a strong one (isStrong).
   */
  surface(): Surface;
  /** Whether the assistant works in this process (the desktop app's). Unsaid counts as no: it can't be switched on. */
  hasAssistant?: boolean;
  /** Replaces fetch for the hosted model catalogues (the tests: the real ones are on the network). */
  catalogFetch?: typeof fetch;
  /**
   * Gives the open conversations a setting that was just changed in `config`, and returns what the change does not
   * reach, in a sentence.
   */
  applySetting?(key: string): string | undefined;
  /** The engine's MCP servers, when it runs them (the desktop app); quail web runs none. */
  mcp?: McpHost;
  /**
   * Brings those servers in line with the Extensions page's switches after one changed, without taking a server from
   * under an open conversation (the hub knows which those are).
   */
  applySwitches?: () => Promise<void>;
  /** Replaces launchd and the program a scheduled question runs (the tests: the real ones are the owner's). */
  mac?: Parts;
  /** The bank statements this client is sending. Unsaid, it can send none. */
  uploads?: StatementUploads;
  /** The model of the open conversation, which a job of the fast model must not push out of memory. */
  modelInUse?(): string | undefined;
}

export type DataResult =
  | { ok: true; result: MethodResult<DataMethod> }
  | { ok: false; error: { code: ErrorCode; message: string } };

/**
 * Settings the browser may not change: they say what runs on the machine without a person (auto-approval, the
 * sandbox, permissions), what the machine starts and listens on (local.*, startOllama, whether pictures are drawn on it,
 * their server and its model, the search URL it fetches), which servers the owner's mail goes through (mail.*), or which
 * of quail's tools' pictures may leave it (share.toolPictures).
 * The owner sets those in config.toml on the machine, or in the desktop app (an operator client); a stolen session
 * cookie must not be enough to widen them.
 */
const OPERATOR_ONLY =
  /^(local\.|sandbox$|autoApprove|permissions\.|share\.toolPictures$|startOllama$|images\.(local|server|model)$|web\.searxngUrl$|mail\.|live\.wakeWord$)/;

/**
 * What quail does by itself, looks at, records and lets out, and the models that get it. The owner may change these
 * from a browser after a check with their passkey in the last five minutes: the cookie alone doesn't show who is there.
 * That is for config.set and for a slash command that saves a setting (CommandHost.maySave). What a program that a
 * conversation ran writes in config.toml doesn't come by here (docs/web-seam.md).
 */
export const NEEDS_STRONG =
  /^(assistant\.|sources\.|share\.|recall\.|live\.(transport|model|speakerCheck)$|models\.assistant$)/;

/** The switches among them that are a check themselves: turning one off lets more through, not less. */
const IS_A_CHECK: ReadonlySet<string> = new Set(['live.speakerCheck']);

/** Less than before, which nobody has to prove who they are for: the owner in a hurry has no time for a passkey. */
const onlyTurnsOff = (key: string, value: TomlScalar): boolean => value === false && !IS_A_CHECK.has(key);

/** The switches that start something. Where no assistant works, they would say it is on, and nothing would happen. */
const STARTS_IT = /^(assistant\.on$|sources\.)/;

/**
 * Whether it changes what the assistant may do or who gets what it reads. The chat's model does while the assistant is
 * on: it does the work when there is no models.assistant, and what the owner wants done with the model here.
 */
const needsStrong = (key: string): boolean => NEEDS_STRONG.test(key) || (key === 'models.chat' && mayBeOn());

/** Why this client may not set that, or undefined when it may. */
export function settingRefusal(
  ctx: Pick<DataContext, 'operator' | 'surface' | 'hasAssistant'>,
  key: string,
  value: TomlScalar,
): Extract<DataResult, { ok: false }> | undefined {
  if (ctx.operator) return undefined;
  if (OPERATOR_ONLY.test(key))
    return failure('untrusted', `${key} can only be changed in config.toml on the machine quail runs on.`);
  if (!needsStrong(key) || onlyTurnsOff(key, value)) return undefined;
  if (STARTS_IT.test(key) && !ctx.hasAssistant) return failure('unavailable', WORKS_ON_THE_MAC);
  return isStrong(ctx.surface())
    ? undefined
    : failure('needsPasskey', 'Confirm it is you, to change what quail may do.');
}

/** One @-mention file list per folder, shared by every client: listing is what's slow, not filtering. */
const mentionPaths = createPathCache();

/** Serve one data method. Never throws: a failure is an error result with a sentence that says what to do. */
export async function serveData(ctx: DataContext, frame: DataRequest): Promise<DataResult> {
  try {
    return await dispatch(ctx, frame);
  } catch (e) {
    return failure('unavailable', `That could not be done: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function dispatch(ctx: DataContext, frame: DataRequest): Promise<DataResult> {
  const refusal = operatorRefusal(ctx, frame);
  if (refusal) return refusal;
  if (isMoneyRequest(frame)) return serveMoney(ctx, frame);
  switch (frame.method) {
    case 'sessions.list':
      return sessionsList(ctx, frame.params);
    case 'sessions.inspect':
      return sessionsInspect(frame.params.sessionId);
    case 'sessions.rename':
      return sessionsRename(ctx, frame.params.sessionId, frame.params.title);
    case 'sessions.pin':
      return sessionsPin(frame.params.sessionId, frame.params.pinned);
    case 'sessions.delete':
      return sessionsDelete(ctx, frame.params.sessionIds);
    case 'memory.list':
      return memoryList(frame.params);
    case 'memory.add':
      return ok<'memory.add'>({ memory: await saveMemory(ctx.config, frame.params.text) });
    case 'memory.edit':
      return memoryEdit(frame.params);
    case 'memory.forget':
      return withMemory(frame.params.uid, (r) => ok<'memory.forget'>({ forgotten: forgetRecord(r.uid) }));
    case 'memory.restore':
      return withMemory(frame.params.uid, (r) => ok<'memory.restore'>({ restored: restoreRecord(r.uid) }));
    case 'memory.undo': {
      const done = undoOwnChange('page');
      return ok<'memory.undo'>({ notice: done.notice?.text ?? done.markdown ?? '' });
    }
    case 'memory.history':
      return withMemory(frame.params.uid, (r) => ok<'memory.history'>({ memory: r, events: recordHistory(r.uid) }));
    case 'memory.people':
      return ok<'memory.people'>({ people: entitiesWithCounts() });
    case 'memory.profile':
      return ok<'memory.profile'>({
        profile: (frame.params.rebuild ? await rebuildProfile(ctx.config) : storedProfile()) ?? null,
      });
    case 'episodes.list': {
      const episodes = frame.params.query ? searchEpisodes(frame.params.query, 20) : recentEpisodes(20);
      // Not what each had read, which is for quail's own guards.
      const shown = episodes.map(({ label: _, ...e }) => ({ ...e, saved: store.hasSession(e.sessionId) }));
      return ok<'episodes.list'>({ episodes: shown });
    }
    case 'todos.set':
      return todosSet(frame.params.id, frame.params.done);
    case 'config.fields': {
      const saved = savedValues(ctx.config, configPath());
      const noteOf = savedNotes(configPath());
      return ok<'config.fields'>({
        fields: CONFIG_FIELDS.map((f) => {
          const value = saved(f);
          const note = noteOf(f, value);
          return { ...fieldWithValue(f, value, ctx.operator === true), ...(note && { note }) };
        }),
      });
    }
    case 'config.set':
      return configSet(ctx, frame.params.key, frame.params.value);
    case 'thinking.get':
      return ok<'thinking.get'>(thinkingShown(ctx, frame.params));
    case 'thinking.set':
      return thinkingSet(ctx, frame.params);
    case 'tune.get':
      return tuneGet(ctx, frame.params);
    case 'tune.set':
      return tuneSet(ctx, frame.params);
    case 'tune.reload':
      return tuneReload(ctx, frame.params);
    case 'schedules.list':
      return schedulesList(ctx);
    case 'schedules.add':
      return schedulesAdd(ctx, frame.params);
    case 'schedules.run':
      return schedulesRun(ctx, frame.params.id);
    case 'schedules.remove':
      return onThisMac(() => told(removeFromPage(frame.params.id, macOf(ctx))));
    case 'doctor.run': {
      const checks = await (ctx.doctor ?? (() => runDoctor(ctx.config, { tty: null })))();
      return ok<'doctor.run'>({ checks, markdown: doctorMarkdown(checks) });
    }
    case 'stats.get': {
      const days = frame.params.days ?? 7;
      return ok<'stats.get'>({ days, models: statsByModel(readTelemetry({ days })) });
    }
    case 'models.list':
      return modelsList(ctx);
    case 'models.unload':
      return modelsUnload(ctx);
    case 'projects.list':
      return projectsList();
    case 'projects.clone':
      return projectsClone(frame.params.url, frame.params.name);
    case 'projects.remove':
      return projectsRemove(ctx, frame.params.name);
    case 'projects.glance':
      return projectsGlance(ctx, frame.params.paths);
    case 'projects.pin':
      return projectsPin(frame.params.name, frame.params.pinned);
    case 'projects.egg':
      return projectsEgg(frame.params.name, frame.params.egg);
    case 'files.complete': {
      const cwd = ctx.cwdOf(frame.params.sessionId);
      if (cwd === undefined) return failure('notFound', 'No open conversation has that session id.');
      return ok<'files.complete'>({ paths: completePaths(mentionPaths(cwd), frame.params.prefix) });
    }
    case 'extensions.list':
      return extensionsList(ctx, frame.params.sessionId);
    case 'extensions.get':
      return frame.params.kind === 'skill'
        ? extensionsGetSkill(ctx, frame.params)
        : extensionsGetServer(frame.params.name);
    case 'extensions.skill.save': {
      const { create, ...draft } = frame.params;
      return sentenceOnThrow(() => {
        const { file } = saveUserSkill(draft, create ? 'create' : 'update');
        return ok<'extensions.skill.save'>({ saved: true, file: tildify(file) });
      });
    }
    case 'extensions.skill.delete':
      return sentenceOnThrow(() => {
        trashUserSkill(frame.params.name);
        return ok<'extensions.skill.delete'>({ deleted: true });
      });
    case 'extensions.mcp.save':
      return withServersFollowed(ctx, extensionsMcpSave(frame.params));
    case 'extensions.mcp.remove':
      return withServersFollowed(ctx, extensionsMcpRemove(frame.params.name));
    case 'extensions.enable':
      return extensionsEnable(ctx, frame.params);
    case 'extensions.restart':
      if (!ctx.mcp) return failure('unavailable', 'MCP servers run in the desktop app.');
      // First, for a conversation opened while they restart; the file may have been edited by hand, too.
      followServers(ctx.config);
      return ok<'extensions.restart'>({ servers: await ctx.mcp.reload() });
  }
}

/** `served`, the reply to a change of the MCP servers in config.toml, once the running config has them too. */
function withServersFollowed(ctx: DataContext, served: DataResult): DataResult {
  if (served.ok) followServers(ctx.config);
  return served;
}

/**
 * The Extensions page's methods only the desktop app (the operator) may call: every one that changes a file or the
 * running servers. A browser on quail web reads the page and changes nothing, so a stolen session cookie can't add an
 * MCP server (a command the machine runs) or switch a plugin on.
 */
const OPERATOR_METHODS: ReadonlySet<DataMethod> = new Set([
  'extensions.skill.save',
  'extensions.skill.delete',
  'extensions.mcp.save',
  'extensions.mcp.remove',
  'extensions.enable',
  'extensions.restart',
]);

/**
 * Whether a method is about the scheduled questions: one makes launchd run quail later by itself, and the list says
 * what the owner asks and when. A browser gets none of it, also from a `quail web` that runs on the owner's Mac. By the
 * start of its name, so that one added later is refused too.
 */
const isAboutSchedules = (method: DataMethod): boolean => method.startsWith('schedules.');

/** Why a browser can't set what a model loads with: it is what the machine runs, as `local.*` is. */
const LOADING_IN_THE_APP = 'Change this in the Quail app or the terminal.';

/**
 * The refusal for a client that isn't the operator calling an operator method, reading a server's definition (its env
 * and headers can hold literal secrets), changing how a model loads and when, or asking anything about the scheduled
 * questions or about money; undefined when the call may go on. Anything but an explicit `operator: true` is a browser.
 */
function operatorRefusal(ctx: DataContext, frame: DataRequest): DataResult | undefined {
  if (ctx.operator === true) return undefined;
  if (OPERATOR_METHODS.has(frame.method)) {
    return failure('untrusted', 'Extensions can only be changed in the desktop app.');
  }
  if (isAboutMoney(frame.method)) return failure('untrusted', ONLY_THE_APP);
  if (isAboutSchedules(frame.method)) {
    return failure('untrusted', 'Scheduled questions can only be seen and changed in the Quail app on your Mac.');
  }
  if (frame.method === 'extensions.get' && frame.params.kind !== 'skill') {
    return failure('untrusted', "An MCP server's settings can only be seen in the desktop app.");
  }
  if (frame.method === 'tune.reload') return failure('untrusted', 'Reload it in the Quail app or the terminal.');
  if (frame.method === 'models.unload') return failure('untrusted', 'Unload it in the Quail app or the terminal.');
  if (frame.method === 'tune.set' && isTuneKey(frame.params.key) && isLoadKey(frame.params.key)) {
    return failure('untrusted', LOADING_IN_THE_APP);
  }
  return undefined;
}

/**
 * The models a conversation on this engine can run on, with the facts the pickers filter on (lab, local or remote,
 * price), and the model each mode starts on unless session.open names another. `incomplete: true` is added when a
 * hosted catalogue could not be read, so a picker can say the list may be missing models.
 */
async function modelsList(ctx: DataContext): Promise<DataResult> {
  const { models, incomplete } = await listModelChoices(ctx.config, {
    fetchImpl: ctx.catalogFetch,
    catalogueMaxAgeMs: PICKER_CATALOGUE_MAX_AGE_MS,
  });
  const defaults = Object.fromEntries(
    modeSchema.options.map((mode) => [mode, routeModel(ctx.config, ctx.config.models[mode])]),
  );
  // Only the mark: which catalogue failed, and how, stays on the engine.
  return ok<'models.list'>({ models, defaults, ...(incomplete ? { incomplete: true } : {}) });
}

/** Takes the model out of memory; `busy` while something uses it. operatorRefusal has kept a browser from it. */
async function modelsUnload(ctx: DataContext): Promise<DataResult> {
  try {
    return ok<'models.unload'>({ note: await unloadModels(ctx.config) });
  } catch (e) {
    return failure(e instanceof ModelInUse ? 'busy' : 'unavailable', e instanceof Error ? e.message : String(e));
  }
}

/**
 * The saved conversations, each with its optional one-sentence `description`: the pinned ones first, most recently
 * pinned first and however old, then the newest of the rest, `limit` in all (cutSessionRows says who gives way). The
 * one named by `include` is among them however old it is, if it is saved. A search's hits stay in their own order,
 * and one found in its messages carries `snippet`, the text round the words. A pinned row carries `pinnedAt`, when it
 * was pinned, and one with messages waiting unsent says how many. Only the rows that are sent are described, after
 * the limit and the mode filter (see describeSessions for what a description costs). With a `folder` all of this is
 * of the conversations of that very folder alone, as its card counts them (namesOf). A search its client typed over
 * ends, and is answered as `stale`. A search of the `titles` alone is the action search's, one for each key: it reads
 * no messages, so its rows are sent as they are, and it ends no other search.
 */
async function sessionsList(
  ctx: DataContext,
  params: { mode?: string; query?: string; limit?: number; include?: string; titles?: boolean; folder?: string },
): Promise<DataResult> {
  const limit = params.limit ?? 50;
  const query = params.query?.trim();
  const paths = params.folder === undefined ? undefined : namesOf(params.folder);
  if (query && params.titles)
    return ok<'sessions.list'>({ sessions: store.searchTitles(query, limit, params.mode, paths) });
  const pinned = store.pinnedSessions(params.mode, paths);
  const pinnedAt = pinTimes(pinned);
  let rows: store.SearchHit[];
  if (query) {
    const typedOver = ctx.searching?.();
    try {
      rows = await store.searchSessions(query, limit, typedOver, paths);
    } catch (e) {
      if (typedOver?.aborted) return failure('stale', 'A newer search took the place of this one.');
      throw e;
    }
    if (params.mode) rows = rows.filter((r) => r.mode === params.mode);
  } else {
    // Asked for as many more as are pinned, so the rest still fill the limit once the pinned ones are taken out.
    const rest = store.listSessions(params.mode, limit + pinned.length, paths).filter((r) => !pinnedAt.has(r.id));
    const { include } = params;
    const known = include === undefined || pinnedAt.has(include) || rest.some((r) => r.id === include);
    const older = known ? undefined : store.sessionRow(include);
    if (older && (paths?.includes(older.cwd) ?? true)) rest.push(older);
    rows = cutSessionRows<store.SearchHit>(
      pinned.map(({ pinnedAt: _, ...row }) => row),
      rest,
      limit,
      include,
    );
  }
  return ok<'sessions.list'>({ sessions: asListed(rows, pinnedAt) });
}

/**
 * The paths a folder's conversations are saved under: a conversation keeps its folder's real path, and a page may know
 * the folder by a symlink to it. Every answer about one folder goes by these, so that they agree.
 */
const namesOf = (folder: string) => [folder, realTarget(folder) ?? folder];

/** When each pinned conversation was pinned, by its id. */
const pinTimes = (pinned: store.PinnedSession[]) => new Map(pinned.map((p) => [p.id, p.pinnedAt]));

/** Rows as every list sends them: described, with when each was pinned, and how many messages wait in it unsent. */
function asListed(rows: store.SearchHit[], pinnedAt: ReadonlyMap<string, number>): SessionRow[] {
  const queued = store.queuedCounts();
  return store.describeSessions(rows).map((row) => {
    const at = pinnedAt.get(row.id);
    const waiting = queued.get(row.id);
    return { ...row, ...(at === undefined ? {} : { pinnedAt: at }), ...(waiting ? { waiting } : {}) };
  });
}

/**
 * Pins a saved conversation to the top of the lists, or unpins it, by its whole id: it must be saved exactly as
 * written, or nothing changes. The messages are not read, so a damaged conversation pins like any other.
 */
function sessionsPin(id: string, pinned: boolean): DataResult {
  if (!store.hasSession(id) || !store.pinSession(id, pinned)) {
    return failure('notFound', 'No saved conversation has that id.');
  }
  return ok<'sessions.pin'>({ pinned });
}

/**
 * One saved conversation at a glance, for a list's Quick inspect: the row sessions.list sends, how many messages
 * there are to read, and the first and last of them, each cut short. It reads the saved row and opens nothing, so
 * the conversation does not start running. The id must be whole: a page must never be shown a conversation it did
 * not name. A row whose saved messages cannot be read is refused with the sentence every surface says about it
 * (store.damagedSessionText), not the parser's own words.
 */
function sessionsInspect(id: string): DataResult {
  let saved: ReturnType<typeof store.loadSessionById>;
  try {
    saved = store.loadSessionById(id);
  } catch (e) {
    if (!(e instanceof store.DamagedSession)) throw e;
    return failure('unavailable', e.message);
  }
  if (!saved) return failure('notFound', 'No saved conversation has that id.');
  const { mode, model, title, cwd, created, updated } = saved;
  const [session] = store.describeSessions([{ id, mode, model, title, cwd, created, updated }]);
  return ok<'sessions.inspect'>({ session, ...inspectConversation(saved.messages) });
}

/**
 * Renames a saved conversation. One that is open is renamed in memory too: its next save writes its own title back
 * over the row, so renaming the row alone would be undone by the next message. A conversation with no saved row yet
 * (nothing said) is renamed in memory only.
 */
function sessionsRename(ctx: DataContext, id: string, wanted: string): DataResult {
  const title = sessionTitle(wanted);
  if (!title) return failure('invalid', BLANK_TITLE);
  const live = ctx.renameLive?.(id, title) === true;
  const saved = store.renameSession(id, title);
  return live || saved
    ? ok<'sessions.rename'>({ renamed: true })
    : failure('notFound', 'No saved conversation has that id.');
}

/**
 * Deletes saved conversations by their whole ids. Every id must be saved exactly as written before anything is
 * deleted: a prefix from a page must never delete a conversation it didn't name. Neither the check nor the delete
 * reads the messages, so a conversation whose saved messages are damaged, the one that most needs deleting, goes
 * like any other (loadSession would throw on it, and matches a prefix besides).
 *
 * The reply hands back the messages that waited in them, as a page that never opened the conversation has them from
 * nowhere else. When they would not fit in it, nothing is deleted.
 */
async function sessionsDelete(ctx: DataContext, sessionIds: string[]): Promise<DataResult> {
  const ids = [...new Set(sessionIds)];
  // An open one may be unsaved, or saved and empty: closing it settles whether there is anything left to delete.
  const missing = ids.find((id) => !ctx.isLive(id) && !store.hasSession(id));
  if (missing !== undefined) return failure('notFound', `No saved conversation has the id ${missing}.`);
  for (const id of ids.filter((i) => ctx.isLive(i))) {
    // A conversation nobody is working in is closed (saved, its pages told) as part of the delete. One with a turn,
    // a command or an approval running stays, and without a way to close one, every open one stays.
    if (!ctx.closeIdle) return failure('busy', 'That conversation is open. Close it, then delete it.');
    if (!(await ctx.closeIdle(id))) {
      return failure(
        'busy',
        'That conversation is working or waiting for an answer. Stop it or answer it, then delete it.',
      );
    }
  }
  return store.inTransaction(() => deleteHandingBack(ids));
}

/**
 * Deletes the saved conversations and hands back what waited in them. Another window that has one open still lists its
 * messages, so each is claimed here. Called in one transaction, or that window could send one between the two.
 */
function deleteHandingBack(ids: string[]): DataResult {
  // One that a killed engine was sending waits too.
  store.returnAllUnsent();
  const waiting = ids.flatMap(waitingIn);
  const waited = waiting.map(handedBack);
  if (replyBytes(waited) > REPLY_ROOM) {
    return failure(
      'tooLarge',
      'The messages waiting in that conversation are too long to hand back. Open it and send or remove them, then delete it.',
    );
  }
  for (const { uid, queue } of waiting) store.claimMessages(uid, queue);
  return ok<'sessions.delete'>({ deleted: store.deleteSessionsById(ids), ...(waited.length ? { waited } : {}) });
}

/** A conversation that has messages waiting in it. */
type Waiting = { sessionId: string; uid: string | null; queue: Input[] };

/** The saved conversation with the messages waiting in it, when any does. */
function waitingIn(sessionId: string): Waiting[] {
  const saved = store.queuedIn(sessionId);
  const queue = savedQueue(saved?.queued ?? null);
  return saved && queue.length ? [{ sessionId, uid: saved.uid, queue }] : [];
}

/** What waited, as the reply to the delete says it. */
function handedBack({ sessionId, queue }: Waiting): WaitedMessages {
  const images = queue.map((input) => input.images?.length ?? 0);
  return { sessionId, items: queue.map(queueLabel), ...(images.some((n) => n > 0) ? { images } : {}) };
}

async function projectsList(): Promise<DataResult> {
  const projects = await listProjects();
  const pins = store.pinnedProjects();
  const eggs = store.projectEggs();
  return ok<'projects.list'>({
    projects: projects.map((project) => {
      const pinnedAt = pins.get(project.name);
      const egg = eggs.get(project.name);
      return {
        ...project,
        ...(pinnedAt === undefined ? {} : { pinnedAt }),
        ...(egg ? { egg } : {}),
        ...store.lastUseIn(namesOf(project.path)),
      };
    }),
  });
}

/** How many conversations a project's card has. */
const ON_A_CARD = 3;

/**
 * What the Projects page's cards say of the folders asked about. Any client may ask, about any path. The conversations
 * are among those sessions.list sends it anyway, each with its folder. git is asked only inside the roots, where the
 * client may open a conversation that asks it the same, and says no more than a branch and a number; it starts no
 * program that a config names (gitGlance). A folder it says nothing of is one of several things, so the answer tells
 * nobody whether one outside the roots exists.
 */
async function projectsGlance(ctx: DataContext, paths: string[]): Promise<DataResult> {
  // By the real path that was judged: a symlink may lead elsewhere by the time git follows it.
  const git = await gitGlances(paths.map((path) => ctx.usableFolder?.(path)));
  // Read once git is done, so that they are as they stand when the page gets them.
  const pinnedAt = pinTimes(store.pinnedSessions());
  const projects = paths.map((path, i) => {
    const { total, latest } = store.sessionsIn(namesOf(path), ON_A_CARD);
    return { path, ...(git[i] && { git: git[i] }), total, conversations: asListed(latest, pinnedAt) };
  });
  return ok<'projects.glance'>({ projects });
}

/**
 * Pins a clone to the top of the Projects page, or unpins it. Any client may, as any may pin a conversation or remove
 * the clone: it changes only which card comes first, and takes no name that projects.list doesn't send.
 */
function projectsPin(name: string, pinned: boolean): DataResult {
  if (!hasProject(name)) return failure('notFound', `There is no project called ${name}.`);
  store.pinProject(name, pinned);
  return ok<'projects.pin'>({ pinned });
}

/** Gives a clone the egg its owner chose, or with null the one of its name. Any client may, as it may pin the clone. */
function projectsEgg(name: string, egg: EggLook | null): DataResult {
  if (!hasProject(name)) return failure('notFound', `There is no project called ${name}.`);
  store.setProjectEgg(name, egg ?? undefined);
  return ok<'projects.egg'>({ egg });
}

async function projectsClone(url: string, name: string | undefined): Promise<DataResult> {
  try {
    return ok<'projects.clone'>({ project: await cloneProject(url, name) });
  } catch (e) {
    // cloneProject's messages are one sentence each: git's reason, or quail's own refusal.
    return failure('invalid', firstLine(e));
  }
}

async function projectsRemove(ctx: DataContext, name: string): Promise<DataResult> {
  try {
    const removed = await removeProject(name, async (path) => {
      // Conversations nobody is working in are closed first; one that is working keeps the project.
      await ctx.closeIdleIn?.(path);
      const open = (ctx.liveCwds?.() ?? []).map(realOrSelf);
      return open.some((cwd) => isInside(path, cwd));
    });
    // The folder is gone by now, whoever removed it: a new clone under its name is another project.
    store.pinProject(name, false);
    store.setProjectEgg(name, undefined);
    return removed
      ? ok<'projects.remove'>({ removed: true })
      : failure('notFound', `There is no project called ${name}.`);
  } catch (e) {
    const message = firstLine(e);
    return failure(/is working or waiting/.test(message) ? 'busy' : 'untrusted', message);
  }
}

/** A git error's first line: the rest is git's progress noise and paths the page doesn't need. */
function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0];
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The active memories that match, newest first, as many as fit in one frame; `more` says how many did not. `after`
 * goes on from a memory an earlier reply gave: found by its place in time, so one forgotten since still marks it.
 */
function memoryList(params: { kind?: string; query?: string; entity?: number; after?: string }): DataResult {
  let records = params.entity === undefined ? activeRecords() : recordsAbout(params.entity);
  if (params.kind) records = records.filter((r) => r.kind === params.kind);
  const query = folded(params.query?.trim() ?? '');
  if (query) records = records.filter((r) => folded(r.text).includes(query));
  const list = (rest: MemoryRecord[]) => {
    // Always at least one, so a client asking for the rest gets there.
    const memories = firstThatFit(rest, REPLY_ROOM, 1);
    const more = rest.length - memories.length;
    return ok<'memory.list'>({ memories, ...(more ? { more } : {}) });
  };
  if (params.after === undefined) return list(records);
  return withMemory(params.after, (last) =>
    list(records.filter((r) => r.created < last.created || (r.created === last.created && r.id < last.id))),
  );
}

/**
 * Changes a fact's words. One that another device or conversation forgot or replaced since the page loaded is left as
 * it is, as `/memory edit` leaves it: the change would be saved where nothing shows or uses it. So is one that no
 * longer says what the edit was made from (`was`, 1.25), unless it already says the new words.
 */
function memoryEdit({ uid, text, was }: { uid: string; text: string; was?: string }): DataResult {
  return withMemory(uid, (r) => {
    if (r.status !== 'active')
      return failure(
        'notFound',
        'This fact was forgotten or replaced after the page loaded, so your change was not saved. To keep it, copy your text and add it as a new fact.',
      );
    if (was !== undefined && r.text !== was && r.text !== text.trim())
      return failure(
        'stale',
        'This fact changed after the page loaded, so your change was not saved. Look at what it says now, then save again to replace it.',
      );
    return ok<'memory.edit'>({ memory: editRecord(r.uid, text) });
  });
}

function withMemory(uid: string, then: (r: MemoryRecord) => DataResult): DataResult {
  const record = recordByUid(uid);
  return record ? then(record) : failure('notFound', 'No memory has that id. Reload the memory page.');
}

/**
 * Ticks or unticks one todo, as the todos tool's own done does, and answers with the todo read back, so a page shows
 * what the list holds. Any client may, as any may edit the memories; no conversation is told (the model sees it in
 * the next chat message's context, or when it lists). An id not on the list changes nothing, and no reply quotes a
 * todo that is gone.
 */
function todosSet(id: number, done: boolean): DataResult {
  const set = store.setTodoDone(id, done);
  // Taken here, by the clock the frames are stamped with, so a page can tell a card made before this from a later one.
  const at = Date.now();
  const todo = set ? store.todoById(id) : undefined;
  if (!todo) return failure('notFound', 'This todo is no longer on your list.');
  const { text, due } = todo;
  return ok<'todos.set'>({ todo: { id, text, ...(due ? { due } : {}), done: todo.done === 1 }, at });
}

/**
 * A setting as the settings page shows it: its value, and whether this client may change it. One that takes a passkey
 * can be: the page asks for that when the owner changes it.
 */
function fieldWithValue(field: ConfigField, value: TomlScalar, operator: boolean) {
  return { ...field, value, editable: operator || !OPERATOR_ONLY.test(field.key) };
}

/**
 * Saves one setting to config.toml, and gives it to the open conversations, when this client may set it
 * (settingRefusal). Text loses the spaces around it, as in the terminal's settings and `quail config set`: " model ",
 * pasted, would name no model.
 */
function configSet(ctx: DataContext, key: string, value: TomlScalar): DataResult {
  const field = CONFIG_FIELDS.find((f) => f.key === key);
  if (!field) return failure('invalid', `There is no setting called ${key}.`);
  const refusal = settingRefusal(ctx, key, value);
  if (refusal) return refusal;
  return sentenceOnThrow(() => {
    const changes = saveField(configPath(), ctx.config, field, typeof value === 'string' ? value.trim() : value);
    const note = [changes, ctx.applySetting?.(field.key)].filter(Boolean).join(' ');
    return ok<'config.set'>({ saved: true, applies: field.applies, ...(note && { note }) });
  });
}

type Tuned = { model: string; mode: Mode };

/** The level a new conversation on the model starts at in the mode, and the levels the model takes. */
function thinkingShown({ config }: DataContext, { model, mode }: Tuned) {
  const routed = routeModel(config, model);
  return { think: thinkOf(startingLevel(config, routed, mode)), thinkLevels: [...offeredLevels(config, routed)] };
}

/**
 * Saves how much a model thinks, as `/think` does in a conversation, so the next one on it starts there. Nothing here
 * waits, so a conversation opened right after the pick has it.
 */
function thinkingSet(ctx: DataContext, { level, ...asked }: Tuned & { level: ThinkLevel }): DataResult {
  const { config } = ctx;
  const model = routeModel(config, asked.model);
  const refusal = levelRefusal(model, level, offeredLevels(config, model));
  if (refusal) return failure('invalid', refusal);
  try {
    saveThinkLevel(configPath(), model, level);
  } catch (e) {
    return failure('invalid', `Couldn't save it to ${tildify(configPath())}: ${e instanceof Error ? e.message : e}`);
  }
  config.thinking.models[model] = level;
  return ok<'thinking.set'>(thinkingShown(ctx, asked));
}

/**
 * The /tune dialog's rows for this client. A browser's loading rows are locked, and say where to change them; one that
 * can't be changed there either keeps its own reason.
 */
async function tuneShown(ctx: DataContext, { model, mode }: Tuned): Promise<TuneView> {
  const view = await tuneView(ctx.config, model, mode);
  if (ctx.operator === true) return view;
  const rows = view.rows.map((r) => (isLoadKey(r.key) ? { ...r, locked: r.locked ?? LOADING_IN_THE_APP } : r));
  return { ...view, rows };
}

async function tuneGet(ctx: DataContext, tuned: Tuned): Promise<DataResult> {
  const why = untunable(ctx.config, tuned.model);
  if (why) return failure('invalid', why);
  return ok<'tune.get'>({ view: await tuneShown(ctx, tuned) });
}

/** Saves one value of a model, or takes it out (null); operatorRefusal has kept a browser from the loading ones. */
async function tuneSet(ctx: DataContext, params: Tuned & { key: string; value: number | null }): Promise<DataResult> {
  const { model, key, value } = params;
  if (!isTuneKey(key)) return failure('invalid', `There is no value called ${key} to tune.`);
  // saveTune takes undefined for a reset, so only null may become it.
  const wanted = value === null ? undefined : typeof value === 'number' ? value : Number.NaN;
  try {
    saveTune(configPath(), ctx.config, model, key, wanted);
  } catch (e) {
    return failure('invalid', e instanceof Error ? e.message : String(e));
  }
  return ok<'tune.set'>({ view: await tuneShown(ctx, params) });
}

/** Has the model load again with its saved values, which would cut off a reply that is streaming from it. */
async function tuneReload(ctx: DataContext, tuned: Tuned): Promise<DataResult> {
  const why = untunable(ctx.config, tuned.model);
  if (why) return failure('invalid', why);
  if (ctx.working?.() !== false) return failure('busy', "Quail is working. Reload when it's done.");
  let note: string;
  try {
    note = await reloadTuned(ctx.config, tuned.model);
  } catch (e) {
    return failure('unavailable', e instanceof Error ? e.message : String(e));
  }
  return ok<'tune.reload'>({ view: await tuneShown(ctx, tuned), note });
}

const macOf = (ctx: DataContext): Parts => ctx.mac ?? thisMac();

/** `act`, unless this computer has no launchd to start a schedule. */
function onThisMac(act: () => DataResult): DataResult {
  const nowhere = noSchedulesHere();
  return nowhere === undefined ? act() : failure('unavailable', nowhere);
}

/** What came of an action on a scheduled question, as its reply. */
const told = ({ ok: done, text, gone }: Said): DataResult =>
  done ? ok<'schedules.add' | 'schedules.remove'>({ note: text }) : failure(gone ? 'notFound' : 'unavailable', text);

const schedulesRun = (ctx: DataContext, id: number): DataResult =>
  onThisMac(() => {
    const { started, ...said } = runFromPage(id, ctx.config, macOf(ctx));
    if (!said.ok) return told(said);
    return ok<'schedules.run'>({ note: said.text, ...(started === undefined ? {} : { started }) });
  });

function schedulesList(ctx: DataContext): DataResult {
  if (noSchedulesHere() !== undefined) return ok<'schedules.list'>({ schedules: null, examples: [] });
  const schedules = scheduleRows(macOf(ctx).launchd).map(scheduleForPage);
  return ok<'schedules.list'>({ schedules, examples: [...WHEN_EXAMPLES] });
}

/** A row with no link to a conversation deleted since, and no more of the question than the page's form takes. */
function scheduleForPage({ session, prompt, ...row }: ScheduleRow): ScheduleRow {
  const shown = wholeCharacters(prompt, SCHEDULE_LIMITS.questionChars);
  return {
    ...row,
    prompt: shown === prompt ? prompt : `${shown}…`,
    ...(session !== undefined && store.hasSession(session) ? { session } : {}),
  };
}

const schedulesAdd = (ctx: DataContext, form: AddForm): DataResult =>
  onThisMac(() => {
    const added = addFromPage(form, ctx.config, macOf(ctx));
    return 'refused' in added ? ok<'schedules.add'>({ refused: added.refused }) : told(added);
  });

/** What a browser sees instead of a server's own error: its stderr or a url in the message can hold a secret. */
const REDACTED_SERVER_ERROR = 'It failed to start; details are in the desktop app.';

/**
 * The Extensions page for this client: every skill, server and plugin, read fresh from disk, with the servers'
 * running state when this engine runs them. The project's skills are listed only for a conversation this client
 * follows. A browser gets each server's error replaced by a generic sentence.
 */
function extensionsList(ctx: DataContext, sessionId: string | undefined): DataResult {
  const cwd = sessionId === undefined ? undefined : ctx.cwdOf(sessionId);
  const catalog = buildCatalog(cwd, ctx.mcp?.status());
  const operator = ctx.operator === true;
  const servers = operator
    ? catalog.servers
    : catalog.servers.map((s) => (s.error === undefined ? s : { ...s, error: REDACTED_SERVER_ERROR }));
  return ok<'extensions.list'>({ ...catalog, servers, canEdit: operator, mcpAvailable: ctx.mcp !== undefined });
}

/**
 * One skill's text, found by origin and name among the skills a scan sees (loaded, turned off or shadowed); never by
 * a path from the client. A user skill is read straight from its file, so one with a problem can still be opened and
 * fixed. Only the operator's user skills are editable.
 */
function extensionsGetSkill(
  ctx: DataContext,
  params: { origin: string; name: string; sessionId?: string },
): DataResult {
  const { origin, name } = params;
  if (!SKILL_NAME.test(name)) return failure('invalid', `"${name}" isn't a skill name.`);
  const editable = origin === 'user' && ctx.operator === true;
  if (origin === 'user') {
    return sentenceOnThrow(() => {
      const skill = readUserSkill(name);
      return ok<'extensions.get'>({ kind: 'skill', ...skill, file: tildify(skill.file), editable });
    });
  }
  const cwd = params.sessionId === undefined ? undefined : ctx.cwdOf(params.sessionId);
  const scan = scanSkills(cwd);
  const found = [...scan.skills, ...scan.disabled, ...scan.shadowed.map((s) => s.skill)].find(
    (s) => s.origin === origin && s.name === name,
  );
  if (!found) return failure('notFound', `There is no skill ${origin}/${name}. Reload the Extensions page.`);
  const { description, body, file } = found;
  return ok<'extensions.get'>({ kind: 'skill', name, description, body, file: tildify(file), editable });
}

/** A config.toml server's whole definition, from the file as it is now, for its edit form (operator only). */
function extensionsGetServer(name: string): DataResult {
  const servers = readConfig(configPath()).mcp?.servers ?? {};
  if (!Object.hasOwn(servers, name)) return failure('notFound', `There is no MCP server named ${name} in config.toml.`);
  return ok<'extensions.get'>({ kind: 'server', name, server: servers[name] });
}

/** The params of extensions.mcp.save: the server's name, whether it is new, and its definition. */
type McpSaveParams = Extract<DataRequest, { method: 'extensions.mcp.save' }>['params'];

/**
 * Adds or replaces a config.toml server, checked against config.toml as it is now (never the engine's copy, as the
 * file may have been edited by hand). A new server may not take a name a plugin server already runs under:
 * config.toml's would win and the plugin's would silently stop. An edit that says nothing of `enabled` leaves the
 * server switched off or on as it is by now: the switch is on the row, and may have been pressed while the form was
 * open. Nor does the form know what the server is kept away from (`permissions`, `sandbox`), so a program keeps that
 * too. Nothing starts until Restart servers.
 */
function extensionsMcpSave(params: McpSaveParams): DataResult {
  const { name, create, ...fields } = params;
  const cfg = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as McpServerConfig;
  const config = readConfig(configPath());
  const exists = Object.hasOwn(config.mcp?.servers ?? {}, name);
  if (create && exists) return failure('invalid', `There is already an MCP server named ${name}; pick another name.`);
  if (!create && !exists) return failure('notFound', `There is no MCP server named ${name} in config.toml.`);
  if (create) {
    const plugin = effectiveMcpServers(config).find((s) => s.name === name && s.origin !== 'config');
    if (plugin) {
      return failure(
        'invalid',
        `The ${plugin.origin.slice('plugin:'.length)} plugin has a server named ${name}; pick another name.`,
      );
    }
  }
  const saved = exists ? config.mcp?.servers?.[name] : undefined;
  if (saved?.enabled !== undefined) cfg.enabled ??= saved.enabled;
  if (cfg.command !== undefined) {
    if (saved?.permissions !== undefined) cfg.permissions = saved.permissions;
    if (saved?.sandbox !== undefined) cfg.sandbox = saved.sandbox;
  }
  const problem = mcpServerProblem(name, cfg);
  if (problem) return failure('invalid', problem);
  return sentenceOnThrow(() => {
    saveMcpServer(configPath(), name, cfg);
    return ok<'extensions.mcp.save'>({ saved: true, applies: 'restart' });
  });
}

/** Removes a config.toml server. A running one keeps running until Restart servers. */
function extensionsMcpRemove(name: string): DataResult {
  if (!Object.hasOwn(readConfig(configPath()).mcp?.servers ?? {}, name)) {
    return failure('notFound', `There is no MCP server named ${name} in config.toml.`);
  }
  return sentenceOnThrow(() => {
    removeMcpServerFromFile(configPath(), name);
    return ok<'extensions.mcp.remove'>({ removed: true });
  });
}

/** The params of extensions.enable: what is switched, and to which side. */
type EnableParams = Extract<DataRequest, { method: 'extensions.enable' }>['params'];

/** A skill's origin as its on/off id spells it: one of the skill folders, or an installed plugin's. */
const SKILL_ORIGIN = /^(user|claude|agents|project|plugin:[^\s/]{1,300})$/;

/**
 * Turns a skill, MCP server or plugin on or off for new conversations. A config.toml server's switch is its
 * `enabled` key there; a plugin server's and a skill's are in extensions.json. A plugin server that config.toml has
 * switched off is switched on there as well. Ids are checked against their forms and, for servers and plugins, against
 * what is installed: an id nothing knows is refused, not saved. The reply to a server's or a plugin's waits for the
 * servers it starts, so the list the page reads next shows how they run.
 */
async function extensionsEnable(ctx: DataContext, params: EnableParams): Promise<DataResult> {
  const saved = saveSwitch(params);
  if (saved.ok && params.kind !== 'skill') {
    followServers(ctx.config);
    await ctx.applySwitches?.();
  }
  return saved;
}

/** Checks and saves one switch where its kind is kept. */
function saveSwitch({ kind, id, enabled }: EnableParams): DataResult {
  /** Runs `write`, then replies with the new state. */
  const save = (write: () => void) =>
    sentenceOnThrow(() => {
      write();
      return ok<'extensions.enable'>({ enabled });
    });
  if (kind === 'skill') {
    const at = id.lastIndexOf('/');
    const origin = id.slice(0, at);
    const name = id.slice(at + 1);
    if (at < 0 || !SKILL_ORIGIN.test(origin) || !SKILL_NAME.test(name)) {
      return failure('invalid', `"${id}" isn't a skill id; it is <origin>/<name>.`);
    }
    return save(() => setItemEnabled(skillItemId(origin, name), enabled));
  }
  if (kind === 'plugin') {
    if (!discoverPlugins().plugins.some((p) => p.id === id)) {
      return failure('notFound', `No installed Claude Code plugin is called ${id}.`);
    }
    // The servers are brought in line from config.toml right after the save. When it can't be read this throws first,
    // so the switch isn't saved by a request that is answered with an error.
    readConfig(configPath());
    return save(() => setPluginEnabled(id, enabled));
  }
  const config = readConfig(configPath());
  const server = effectiveMcpServers(config).find((s) => s.name === id);
  if (!server) return failure('notFound', `There is no MCP server named ${id}.`);
  const saveInConfig = () => saveConfigValue(configPath(), `mcp.servers.${id}`, 'enabled', enabled);
  if (server.origin !== 'config') {
    const isOffInConfig = config.mcp.servers[id]?.enabled === false;
    return save(() => {
      if (isOffInConfig) saveInConfig();
      setItemEnabled(mcpItemId(id), enabled);
    });
  }
  if (!MCP_SERVER_NAME.test(id)) {
    return failure('invalid', `The server ${id} has a name quail can't write; edit config.toml by hand.`);
  }
  return save(saveInConfig);
}

/**
 * Runs a call into the settings or extension modules and replies with what it returns. They throw sentences written for
 * the page (a clash, a link refused, a broken extensions.json), so a throw is that sentence as an `invalid` reply.
 */
function sentenceOnThrow(write: () => DataResult): DataResult {
  try {
    return write();
  } catch (e) {
    return failure('invalid', e instanceof Error ? e.message : String(e));
  }
}

/**
 * An ok reply to the method named as M, checked against its declared result (protocol/results.ts). M has no default
 * to infer from, so every call names its method and a reply can't drift from what the pages read.
 */
function ok<M extends DataMethod = never>(result: NoInfer<MethodResult<M>>): DataResult {
  return { ok: true, result };
}

function failure(code: ErrorCode, message: string): Extract<DataResult, { ok: false }> {
  return { ok: false, error: { code, message } };
}
