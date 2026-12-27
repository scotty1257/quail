import pkg from '../package.json';

/** quail's version: package.json is the only place it is written by hand (scripts/sync-version.mjs checks the rest). */
export const QUAIL_VERSION: string = pkg.version;

/** Where quail lives: what its map requests say of it, and the pages the app's Help menu opens. */
export const REPOSITORY_URL = 'https://github.com/scotty1257/quail';
