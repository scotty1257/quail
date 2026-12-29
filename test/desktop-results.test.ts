import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { serveData } from '../src/engine/data';
import { decodeFrame } from '../src/engine/protocol/frames';
import type { Method } from '../src/engine/protocol/intents';
import type {
  Episode,
  ExtensionPluginRow,
  ExtensionServerRow,
  ExtensionSkillRow,
  ExtensionsList,
  McpServerDefinition,
  McpServerStatus,
  MemoryEvent,
  MemoryRecord,
  MethodResult,
  MethodResults,
  ScheduleRow,
  SessionRow,
  TuneView,
} from '../src/engine/protocol/results';
import type { Catalog, CatalogPlugin, CatalogServer, CatalogSkill } from '../src/extensions/catalog';
import type { McpStatus } from '../src/mcp';
import type { McpServerConfig } from '../src/mcp/transport';
import { storeEpisode } from '../src/memory/episodes';
import type { TuneView as EngineTuneView } from '../src/models/tune';
import type { ScheduleRow as EngineScheduleRow } from '../src/schedule/state';
import * as store from '../src/store/db';
import { addRecord, editRecord } from '../src/store/memory';
import type { Connection } from '../web/src/connection';

/*
 * The reply types the engine builds against and the web client reads (src/engine/protocol/results.ts). tsc checks
 * the handlers that build them; these check what tsc can't: that every method has one, and that rows read from SQLite
 * (cast there, not checked) really carry the fields the pages read.
 */

describe('method results', () => {
  it('declares a result for every method, and no other', () => {
    expectTypeOf<keyof MethodResults>().toEqualTypeOf<Method>();
  });

  it('declares results a reply frame can carry', () => {
    expectTypeOf<MethodResult<Method>>().toExtend<Record<string, unknown>>();
  });

  it('restates the Extensions rows the engine builds, so a catalog field the page reads cannot drift', () => {
    expectTypeOf<Catalog>().toExtend<Omit<ExtensionsList, 'canEdit' | 'mcpAvailable'>>();
    expectTypeOf<CatalogSkill>().toExtend<ExtensionSkillRow>();
    expectTypeOf<CatalogServer>().toExtend<ExtensionServerRow>();
    expectTypeOf<CatalogPlugin>().toExtend<ExtensionPluginRow>();
    expectTypeOf<McpStatus>().toExtend<McpServerStatus>();
    expectTypeOf<McpServerConfig>().toEqualTypeOf<McpServerDefinition>();
  });

  it("restates the /tune dialog's rows as the engine builds them", () => {
    expectTypeOf<EngineTuneView>().toEqualTypeOf<TuneView>();
  });

  it('restates the scheduled questions as the engine builds them', () => {
    expectTypeOf<EngineScheduleRow>().toEqualTypeOf<ScheduleRow>();
  });

  it("types the web client's request by its method", () => {
    const list = (c: Connection) => c.request('memory.list', {});
    expectTypeOf(list).returns.toEqualTypeOf<Promise<{ memories: MemoryRecord[]; more?: number }>>();
    const live = (c: Connection) => c.request('session.live', {});
    expectTypeOf(live).returns.resolves.toHaveProperty('roots').toEqualTypeOf<string[]>();
  });
});

/** The keys of T, listed: tsc fails when the list and the type drift apart. */
function keysOf<T>() {
  return <const K extends readonly (keyof T)[]>(keys: K & ([keyof T] extends [K[number]] ? unknown : never)) => keys;
}

const SESSION_KEYS = keysOf<SessionRow>()([
  'id',
  'mode',
  'model',
  'title',
  'cwd',
  'created',
  'updated',
  'description',
  'pinnedAt',
  'snippet',
  'waiting',
]);
const MEMORY_KEYS = keysOf<MemoryRecord>()([
  'uid',
  'text',
  'kind',
  'source',
  'sessionId',
  'sensitive',
  'status',
  'created',
]);
const EVENT_KEYS = keysOf<MemoryEvent>()(['uid', 'op', 'at', 'origin', 'record']);
const EPISODE_KEYS = keysOf<Episode>()(['sessionId', 'title', 'summary', 'at', 'saved']);
/** The keys each row type marks optional, which a row may leave out. */
const SESSION_OPTIONAL: readonly (keyof SessionRow)[] = ['description', 'pinnedAt', 'snippet', 'waiting'];

/** The keys of `keys` a row is missing, leaving out `optional`, the ones its own type marks optional. */
function missing(row: unknown, keys: readonly string[], optional: readonly string[] = []): string[] {
  const has = row as Record<string, unknown>;
  return keys.filter((k) => !optional.includes(k) && !(k in has));
}

describe('data replies carry the fields their result declares', () => {
  const config = (): Config => ({ ...structuredClone(DEFAULTS), memory: { capture: 'off', remote: '' } });
  let n = 0;

  beforeEach(() => {
    const data = mkdtempSync(join(tmpdir(), 'quail-results-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-results-config-')));
    vi.stubEnv('QUAIL_DEVICE', 'test-device');
    store.closeDb();
  });

  async function result<M extends Method>(method: M, params: Record<string, unknown>): Promise<MethodResult<M>> {
    n += 1;
    const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: `r${n}`, method, params }));
    if (!decoded.ok) throw new Error(`${method} does not decode: ${decoded.message}`);
    const ctx = { config: config(), cwdOf: () => undefined, isLive: () => false, surface: () => 'web' as const };
    const served = await serveData(ctx, decoded.frame as Parameters<typeof serveData>[1]);
    if (!served.ok) throw new Error(`${method}: ${served.error.message}`);
    return served.result as MethodResult<M>;
  }

  it('sessions.list rows', async () => {
    store.saveSession({ id: 's-one', mode: 'chat', model: 'small', title: 'First', cwd: '/tmp' }, [
      { role: 'user', content: 'hello' },
    ]);
    const { sessions } = await result('sessions.list', {});
    expect(sessions).toHaveLength(1);
    expect(missing(sessions[0], SESSION_KEYS, SESSION_OPTIONAL)).toEqual([]);
  });

  it('memory.list records and memory.history events', async () => {
    const record = addRecord({ text: 'Lives in Porto', source: 'user' });
    editRecord(record.uid, 'Lives in Lisbon');
    const { memories } = await result('memory.list', {});
    expect(missing(memories[0], MEMORY_KEYS)).toEqual([]);
    const { events } = await result('memory.history', { uid: record.uid });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(missing(e, EVENT_KEYS)).toEqual([]);
    expect(typeof events.at(-1)?.record.text).toBe('string');
  });

  it('episodes.list rows', async () => {
    storeEpisode({
      sessionId: 's-ep',
      title: 'Trip',
      summary: 'Planned a trip.',
      topics: ['travel'],
      mode: 'chat',
      cwd: '/tmp',
      at: 1,
    });
    const { episodes } = await result('episodes.list', {});
    expect(missing(episodes[0], EPISODE_KEYS)).toEqual([]);
  });
});
