import { join } from 'node:path';
import { dbName, stateDir } from '../paths';

/**
 * The file whose lock (src/store/oslock.ts) says which quail is the keeper: one for each database, so quails that share
 * one have one keeper between them, and a test's never meets the owner's.
 */
export const keeperLockPath = (): string => join(stateDir(), `keeper-${dbName()}.lock`);
