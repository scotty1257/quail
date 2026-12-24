import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as strip from '../src/interaction/strip';
import * as store from '../src/store/db';

// Counts how often the search strips a message: SQLite asks for the hit's text once to match it and again for its
// snippet, and only the first may do the work.
vi.mock('../src/interaction/strip', async (original) => {
  const real = await original<typeof import('../src/interaction/strip')>();
  return { ...real, searchableText: vi.fn(real.searchableText), searchableToolText: vi.fn(real.searchableToolText) };
});

afterEach(() => store.closeDb());

it('strips each message that holds the words once, the hit’s included', async () => {
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-db-')), 'quail.db'));
  const context = '<context>\n- lives in Lisbon (#3)\n</context>\n\n';
  store.saveSession({ id: 'once0001', mode: 'chat', model: 'm', title: 'Trip', cwd: '/x' }, [
    { role: 'user', content: `${context}what should I do?` },
    { role: 'user', content: `${context}book a table in Lisbon` },
    { role: 'tool', content: 'Lisbon, Portugal' },
  ]);
  vi.mocked(strip.searchableText).mockClear();
  vi.mocked(strip.searchableToolText).mockClear();
  expect(await store.searchSessions('lisbon')).toMatchObject([{ id: 'once0001', snippet: 'book a table in Lisbon' }]);
  expect(vi.mocked(strip.searchableText).mock.calls.map(([text]) => text)).toEqual([
    `${context}what should I do?`,
    `${context}book a table in Lisbon`,
  ]);
  expect(strip.searchableToolText).not.toHaveBeenCalled();
});
