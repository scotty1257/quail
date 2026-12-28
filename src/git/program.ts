import { trustedProgram } from '../sandbox';

/**
 * What quail starts when it starts git for itself, outside the sandbox: which program, and with which of quail's own
 * variables. src/git/ask.ts and src/git/store.ts say what git is kept from starting in its turn.
 */

/** The git to start for the project at `project`: not one that a command in the sandbox can have put on PATH. */
export const gitProgram = (project: string): string => trustedProgram('git', project);

/**
 * The variables of quail's own environment that git gets: where the owner's config and git itself are, and how far up to
 * look for a repository. Any other GIT_ variable is about another repository or run. A quail that a git hook started has
 * GIT_DIR and GIT_INDEX_FILE set: git would answer for that repository whatever the folder, and a checkpoint would be
 * staged in the owner's own index.
 */
const KEPT_VARIABLES = new Set([
  ...['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_EXEC_PATH'],
  ...['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'],
]);

/** quail's own environment, without what is about another repository. */
export const gitEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') || KEPT_VARIABLES.has(name)),
  );
