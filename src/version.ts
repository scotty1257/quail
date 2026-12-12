import pkg from '../package.json';

/** quail's version: package.json is the only place it is written by hand (scripts/sync-version.mjs checks the rest). */
export const QUAIL_VERSION: string = pkg.version;
