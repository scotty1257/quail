import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearScratchTables } from '../src/eval';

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
});
