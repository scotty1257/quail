import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolCtx } from './helpers';

const client = vi.hoisted(() => ({
  embed: vi.fn(),
  listModels: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('../src/llm/client', () => client);

const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const journal = await import('../src/store/memory');
const { classifyFact, entitiesWithCounts, linkEntities, recordsAbout } = await import('../src/memory/classify');
const memory = await import('../src/memory');

const config = () => structuredClone(DEFAULTS);

/** The fast model's reply for a classification call; dedup calls never happen here (no embedding model). */
const shape = (s: object) => JSON.stringify(s);

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-classify-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => store.closeDb());

describe('classifyFact', () => {
  it('classifies a preference', async () => {
    client.complete.mockResolvedValue(shape({ kind: 'preference', sensitive: false, entities: [] }));
    expect(await classifyFact(config(), 'Prefers metric units.', { carries: undefined, holdsMoney: false })).toEqual({
      kind: 'preference',
      sensitive: false,
      entities: [],
    });
  });

  it('falls back to fact when the model returns junk', async () => {
    for (const reply of ['not json', shape({ kind: 'weather', sensitive: 'yes' }), shape({ entities: 3 })]) {
      client.complete.mockResolvedValueOnce(reply);
      expect(await classifyFact(config(), 'Something.', { carries: undefined, holdsMoney: false })).toEqual({
        kind: 'fact',
        sensitive: false,
        entities: [],
      });
    }
    client.complete.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await classifyFact(config(), 'Something.', { carries: undefined, holdsMoney: false })).toEqual({
      kind: 'fact',
      sensitive: false,
      entities: [],
    });
  });

  it('keeps well-formed entities and drops bad ones', async () => {
    client.complete.mockResolvedValue(
      shape({
        kind: 'relationship',
        sensitive: true,
        entities: [
          { name: 'Pepper', kind: 'pet' },
          { name: '', kind: 'pet' },
          { name: 'X', kind: 'alien' },
        ],
      }),
    );
    expect(
      (await classifyFact(config(), 'Has a beagle named Pepper.', { carries: undefined, holdsMoney: false })).entities,
    ).toEqual([{ name: 'Pepper', kind: 'pet' }]);
  });
});

describe('people and things a memory mentions', () => {
  it('links a named person once across two memories', async () => {
    client.complete.mockResolvedValue(
      shape({ kind: 'relationship', sensitive: false, entities: [{ name: 'Pepper', kind: 'pet' }] }),
    );
    const a = await memory.saveMemory(config(), 'Has a beagle named Pepper.');
    client.complete.mockResolvedValue(
      shape({ kind: 'routine', sensitive: false, entities: [{ name: 'pepper', kind: 'pet' }] }),
    );
    const b = await memory.saveMemory(config(), 'Walks pepper every morning.');
    expect(a.kind).toBe('relationship');
    expect(b.kind).toBe('routine');
    const people = entitiesWithCounts();
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({ name: 'Pepper', kind: 'pet', memories: 2 });
    expect(
      recordsAbout(people[0].id)
        .map((r) => r.text)
        .sort(),
    ).toEqual(['Has a beagle named Pepper.', 'Walks pepper every morning.']);
  });

  /** The people named in a new memory each, in order, and what the list then says. */
  const named = (...names: string[]) => {
    for (const name of names) {
      const { uid } = journal.addRecord({ text: `Called ${name} on Friday.`, source: 'user' });
      linkEntities(uid, [{ name, kind: 'person' }]);
    }
    return entitiesWithCounts().map((p) => [p.name, p.memories]);
  };

  it.each([
    ['Ольга', 'ольга', 'ОЛЬГА'],
    ['Zoë', 'ZOË', 'zoë'],
    ['ΝΊΚΟΣ', 'Νίκος', 'νίκος'],
  ])('is one person in any case, in any alphabet: %s, %s, %s', (...names) => {
    expect(named(...names)).toEqual([[names[0], 3]]);
  });

  it('is one person whichever way an accented letter was stored, under the name first written', () => {
    const [one, two] = ['NFD', 'NFC'].map((form) => 'Zoë'.normalize(form));
    expect(one).not.toBe(two);
    expect(named(one, two, two.toUpperCase())).toEqual([[one, 3]]);
    expect(named('Йонас'.normalize('NFC'), 'йонас'.normalize('NFD'))).toContainEqual(['Йонас'.normalize('NFC'), 2]);
    expect(named('Zoe')).toContainEqual(['Zoe', 1]);
  });

  it('is someone else when the name is only part of another, or holds a pattern’s sign', () => {
    expect(named('Ольга', 'Ольга Петрова', 'Оль', 'Ол*', 'ольг?')).toHaveLength(5);
  });

  it('leaves two spellings stored before as they are: each goes on under its own, and a third joins the first', () => {
    const add = store.getDb().prepare('INSERT INTO memory_entities (name, kind) VALUES (?, ?)');
    for (const name of ['Ольга', 'ольга']) add.run(name, 'person');
    expect(named('ольга', 'ольга', 'Ольга', 'ОЛЬГА', 'ОЛЬГА')).toEqual([
      ['Ольга', 3],
      ['ольга', 2],
    ]);
  });

  it('counts only active memories', () => {
    const r = journal.addRecord({ text: 'Visits Ana on Fridays.', source: 'user' });
    linkEntities(r.uid, [{ name: 'Ana', kind: 'person' }]);
    journal.forgetRecord(r.uid);
    expect(entitiesWithCounts()).toEqual([]);
  });
});

describe('saveMemory', () => {
  it('returns the record with its source, session and sensitivity', async () => {
    client.complete.mockResolvedValue(shape({ kind: 'identity', sensitive: true, entities: [] }));
    const r = await memory.saveMemory(config(), 'Has type 1 diabetes.', {
      source: 'auto',
      sessionId: 'abc123',
      carries: undefined,
      holdsMoney: false,
    });
    expect(r).toMatchObject({ text: 'Has type 1 diabetes.', kind: 'identity', sensitive: true, source: 'auto' });
    expect(r.sessionId).toBe('abc123');
  });

  it('returns the existing record for a duplicate without classifying it again', async () => {
    client.complete.mockResolvedValue(shape({ kind: 'preference', sensitive: false, entities: [] }));
    const first = await memory.saveMemory(config(), 'Likes tea.');
    client.complete.mockClear();
    const again = await memory.saveMemory(config(), 'likes tea');
    expect(again.uid).toBe(first.uid);
    expect(client.complete).not.toHaveBeenCalled();
  });
});

describe('the memory tool', () => {
  it('reports the saved id and records the tool as the source', async () => {
    const { memoryTool } = await import('../src/tools/personal');
    client.complete.mockResolvedValue(shape({ kind: 'preference', sensitive: false, entities: [] }));
    const ctx = toolCtx(tmpdir(), config());
    const out = (await memoryTool.run({ action: 'save', text: 'Prefers trains to planes.' }, ctx as never)) as {
      output: string;
    };
    const [saved] = journal.activeRecords();
    expect(out.output).toBe(`Saved memory #${saved.id}.`);
    expect(saved.source).toBe('tool');
  });
});
