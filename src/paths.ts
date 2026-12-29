import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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

/** Caches quail can rebuild, kept apart from the user's data so they can be deleted whole. */
export const cacheDir = () => join(dataDir(), 'cache');

/** The profile of the Chrome window the browser tool drives: its cookies and sign-ins, which no tool may read. */
export const browserDir = () => join(dataDir(), 'browser');

/** llama-server's saved prompt caches (`--slot-save-path`, src/llm/slotcache.ts). */
export const slotsDir = () => join(cacheDir(), 'slots');

/** Input history shared by every session. */
export const historyPath = () => join(dataDir(), 'history.jsonl');

/**
 * The voice models (whisper.cpp's ggml file, the Caramel-2 folder): QUAIL_VOICE_DIR, else voice in the data directory.
 * The Fly image bakes them into /app/voice, off the volume, so a deploy updates them and they cost no volume space.
 */
export const voiceDir = () => process.env.QUAIL_VOICE_DIR || join(dataDir(), 'voice');

/** The repositories `quail web` clones to work on: QUAIL_PROJECTS_DIR, else projects in the data directory. */
export const projectsDir = () => process.env.QUAIL_PROJECTS_DIR || join(dataDir(), 'projects');

/** The on/off switches for plugins, skills and plugin MCP servers (src/extensions/state.ts). */
export const extensionsStatePath = () => join(configDir(), 'extensions.json');

/** Where Claude Code installs its plugins; quail reads `installed_plugins.json` here (src/extensions/plugins.ts). */
export const claudePluginsDir = () => join(homedir(), '.claude', 'plugins');
