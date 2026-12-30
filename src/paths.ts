import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Where quail keeps its files. Every location is a function that reads the environment when called, never a constant
 * computed at import time: tests (and `quail eval`/`quail bench`, which switch QUAIL_DB) set these variables after
 * the modules load, and a constant would still point at the developer's real folders. This module imports nothing
 * from quail, so any module can use it without an import cycle.
 */

const xdg = (envVar: string, fallback: string) => process.env[envVar] || join(homedir(), fallback);

/** Settings, keys, profiles and the user's own commands and agents: QUAIL_CONFIG_DIR, else $XDG_CONFIG_HOME/quail. */
export const configDir = () => process.env.QUAIL_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'quail');

/** The database, history, telemetry, checkpoints and caches: QUAIL_DATA_DIR, else $XDG_DATA_HOME/quail. */
export const dataDir = () => process.env.QUAIL_DATA_DIR || join(xdg('XDG_DATA_HOME', '.local/share'), 'quail');

/**
 * Locks and other marks of what runs now: QUAIL_STATE_DIR, else $XDG_STATE_HOME/quail. Not in the data folder, whose
 * time SQLite changes, nor in ~/Library/Caches, which macOS may clear: two processes would then hold two files.
 */
export const stateDir = () => process.env.QUAIL_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'quail');

/** The user's config file. */
export const configPath = () => join(configDir(), 'config.toml');

/** Free-form notes on how quail should talk to the user. */
export const personaPath = () => join(configDir(), 'persona.md');

/** User-level custom slash commands (`*.md`). */
export const commandsDir = () => join(configDir(), 'commands');

/** User-level custom agents (`*.md`). */
export const agentsDir = () => join(configDir(), 'agents');

/** User-level skills: one folder per skill, holding its `SKILL.md` and any files it uses. */
export const skillsDir = () => join(configDir(), 'skills');

/**
 * Every folder user skills load from, earliest first: quail's own, then the ones Claude Code (`~/.claude/skills`) and
 * other Agent Skills tools (`~/.agents/skills`) use, so skills installed for them work here too. On a name clash the
 * earlier folder wins.
 */
export const userSkillDirs = () => [
  skillsDir(),
  join(homedir(), '.claude', 'skills'),
  join(homedir(), '.agents', 'skills'),
];

/** API keys saved with `quail setup <provider>` or /connect. */
export const credentialsPath = () => join(configDir(), 'credentials.json');

/** Model profiles from `quail profile`: QUAIL_PROFILES_DIR overrides the folder on its own. */
export const profilesDir = () => process.env.QUAIL_PROFILES_DIR || join(configDir(), 'profiles');

/** The SQLite database: QUAIL_DB when set (`:memory:` works), else quail.db in the data directory. */
export const dbPath = () => process.env.QUAIL_DB ?? join(dataDir(), 'quail.db');

/** The Money page's records, apart from quail.db so they never sync: QUAIL_MONEY_DB, else money.db in dataDir(). */
export const moneyDbPath = () => process.env.QUAIL_MONEY_DB || join(dataDir(), 'money.db');

/** The copies of the money records, beside them (backUpMoney in src/money/db.ts). */
export const moneyBackupsDir = () => join(dirname(moneyDbPath()), 'money-backups');

/**
 * Where long tool output goes in a conversation with money records, in place of the scratch folder that every
 * conversation may read (scratchRoot in src/tools/output.ts).
 */
export const moneyScratchDir = () => join(dirname(moneyDbPath()), 'money-scratch');

/** The real path of a file or folder, also of one that isn't there yet: making it must not change the answer. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const above = dirname(path);
    return above === path ? path : join(realPath(above), basename(path));
  }
}

/**
 * One name for one database, for the files beside it that belong to it alone (its lock, its epoch file): the first 8
 * characters of the sha256 of the real path of its folder, so a link to the folder gives the same name.
 */
export const dbName = (): string =>
  createHash('sha256')
    .update(realPath(resolve(dirname(dbPath()))))
    .digest('hex')
    .slice(0, 8);

/**
 * What tells quail that its database was replaced or set back: the same mark is in the database (src/autonomy/epoch.ts).
 * In the config folder, since what loses the one shouldn't lose the other.
 */
export const epochPath = () => join(configDir(), `assistant-${dbName()}.json`);

/** The password quail signs in to the owner's mail with. In a file of its own, so no config or log ever shows it. */
export const mailPasswordPath = () => join(configDir(), 'mail-password');

/** The record of what the owner saw and wrote on this Mac, and its index. */
export const recallDir = () => join(dataDir(), 'recall');

/** What the owner showed quail once, one folder for each time, until it is a skill or thrown away. */
export const demosDir = () => join(dataDir(), 'demos');

/** The copies of files quail needs to undo what it did to them. */
export const keptDir = () => join(dataDir(), 'kept');

/** Every picture drawn on this Mac, and the words it was made from (src/images/library.ts). */
export const picturesDir = () => join(dataDir(), 'pictures');

/** A file or folder that is private, and what it holds. */
export interface PrivatePath {
  path: string;
  holds: string;
  /** `path` is only how the names of such files start. */
  isStart?: true;
}

const MONEY_RECORDS = 'your money records';

/** The files of the database at `file`, and what is left of a damaged one that was set aside (src/store/db.ts). */
function databaseFiles(file: string, holds: string): PrivatePath[] {
  if (!file || file === ':memory:') return [];
  const path = resolve(file);
  // Where it is a link, SQLite keeps the others beside the file it leads to, and a damaged one is set aside there.
  const databases = [...new Set([path, realPath(path)])];
  return [
    ...databases.flatMap((db) => ['', '-wal', '-shm', '-journal'].map((end) => ({ path: db + end, holds }))),
    ...databases.map((db) => ({ path: `${db}.corrupt-`, holds, isStart: true as const })),
  ];
}

/**
 * quail's own files that are as private as the owner's mail, and what they hold. What asks before it reads
 * (src/tools/sensitive.ts) and what the sandbox closes (src/sandbox.ts) both go by this list and PRIVATE_LIBRARY.
 */
export function ownPrivatePaths(): PrivatePath[] {
  return [
    ...databaseFiles(dbPath(), 'your conversations and what you allowed quail to do by itself'),
    ...databaseFiles(moneyDbPath(), MONEY_RECORDS),
    { path: moneyBackupsDir(), holds: MONEY_RECORDS },
    { path: moneyScratchDir(), holds: MONEY_RECORDS },
    { path: epochPath(), holds: 'what you allowed quail to do by itself' },
    { path: mailPasswordPath(), holds: 'the password of your mail' },
    // What a crash in the middle of writing it leaves beside it (writePrivateFile).
    { path: join(configDir(), '.mail-password.'), holds: 'the password of your mail', isStart: true },
    { path: recallDir(), holds: 'what you saw and wrote on this Mac' },
    { path: demosDir(), holds: 'what you showed quail' },
    { path: keptDir(), holds: 'the files quail kept so that it can undo what it did' },
    { path: picturesDir(), holds: 'the pictures you had drawn and what you asked for' },
    { path: slotsDir(), holds: 'how your conversations with local models begin' },
    // Also what a chat model is not to hear: the words of /image, and those of any conversation.
    { path: historyPath(), holds: 'what you typed to quail' },
    // What a crash leaves when the file is made shorter.
    { path: join(dataDir(), '.history.jsonl.'), holds: 'what you typed to quail', isStart: true },
  ];
}

/** The stores of checkpoints, one git repository for each project (src/git/checkpoints.ts). */
export const checkpointsDir = () => join(dataDir(), 'checkpoints');

/** Caches quail can rebuild, kept apart from the user's data so they can be deleted whole. */
export const cacheDir = () => join(dataDir(), 'cache');

/** The profile of the Chrome window the browser tool drives: its cookies and sign-ins, which no tool may read. */
export const browserDir = () => join(dataDir(), 'browser');

/** llama-server's saved prompt caches (`--slot-save-path`, src/llm/slotcache.ts). */
export const slotsDir = () => join(cacheDir(), 'slots');

/** Input history shared by every session. */
export const historyPath = () => join(dataDir(), 'history.jsonl');

/**
 * The voice models (whisper.cpp's ggml file, the Qwen3-TTS model and its venv): QUAIL_VOICE_DIR, else voice in the data directory.
 * The Fly image bakes them into /app/voice, off the volume, so a deploy updates them and they cost no volume space.
 */
export const voiceDir = () => process.env.QUAIL_VOICE_DIR || join(dataDir(), 'voice');

/** The repositories `quail web` clones to work on: QUAIL_PROJECTS_DIR, else projects in the data directory. */
export const projectsDir = () => process.env.QUAIL_PROJECTS_DIR || join(dataDir(), 'projects');

/** The on/off switches for plugins, skills and plugin MCP servers (src/extensions/state.ts). */
export const extensionsStatePath = () => join(configDir(), 'extensions.json');

/** Where Claude Code installs its plugins; quail reads `installed_plugins.json` here (src/extensions/plugins.ts). */
export const claudePluginsDir = () => join(homedir(), '.claude', 'plugins');
