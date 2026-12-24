import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearScratchTables } from '../src/eval';
import * as store from '../src/store/db';

describe('eval and bench clear tables only in a scratch database', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses when the database isn't a temporary one", () => {
    vi.stubEnv('QUAIL_DB', '/definitely/not/temp/quail.db');
    expect(() => clearScratchTables()).toThrow(/temporary/);
  });

  it('clears an in-memory database', () => {
    vi.stubEnv('QUAIL_DB', ':memory:');
    expect(() => clearScratchTables()).not.toThrow();
  });

  it('starts the next task’s todos at 1 again, though a deleted todo’s id is not given out twice', () => {
    vi.stubEnv('QUAIL_DB', ':memory:');
    store.closeDb();
    store.deleteTodo(store.addTodo('Water the plants'));
    store.addTodo('Call the dentist');
    clearScratchTables();
    expect(store.addTodo('Water the plants')).toBe(1);
    store.closeDb();
  });
});
