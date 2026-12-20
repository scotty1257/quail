# Extensions page: skills, MCP servers and plugins

Status: approved design, 2026-12-19. Implementers: read this whole file, then only your item's section.

## What the user gets

A new **Extensions** page in the shared React app (gear menu). It has three sections: Skills, MCP servers and
Plugins.

- **Desktop app (operator client):**
  - Create, edit and delete the user's own skills.
  - Add, edit and remove MCP servers.
  - Turn any skill, server or plugin on or off.
  - Restart MCP servers.
- **Browser on `quail web` (never an operator):** sees the lists read-only, with secrets redacted.
- **Every change applies to the next conversation.** A running session's prompt prefix (tool schemas, skill list)
  never changes; that is the cache rule in CLAUDE.md.
- **The desktop engine starts MCP servers.** Today only the terminal does. The cloud engine (`src/cli/web.ts`)
  still starts none.

## Decisions

1. **Plugins are Claude Code plugins.**
   - They are discovered from `~/.claude/plugins/installed_plugins.json`, whose shape is
     `{version: 2, plugins: {"<name>@<marketplace>": [{scope, installPath, version, ...}]}}`.
   - The plugin id is the key, for example `superpowers@anthropic-plugin-directory`.
   - quail uses the first entry whose `scope` is `user`. If no entry has that scope, it uses the first entry.
   - Its `installPath` must `realpath` to a folder inside `~/.claude/plugins`. Otherwise the plugin is skipped with a
     problem line (fail closed).
   - Each plugin folder contains:
     - `.claude-plugin/plugin.json`: `name`, `description`, `version`, `author.name`.
     - Optionally `skills/<name>/SKILL.md`, `commands/*.md`, `agents/*.md` and `.mcp.json`.
     - `hooks/`, which quail ignores; a plugin with hooks gets a problem line saying so.
2. **Plugins are off until turned on in quail.** A plugin can bring shell commands and MCP processes. An enabled
   plugin's items count as the user's own: trusted like `~/.claude/skills`.
3. **Per-item switches exist for skills and MCP servers only.** Plugin commands and agents load with their plugin
   and have no switch of their own.
4. **State.**
   - MCP server definitions stay in `config.toml` under `[mcp.servers.<name>]`. A config server's switch is its
     `enabled` key.
   - All other on/off state lives in `extensionsStatePath()`, which is `<configDir>/extensions.json`:
     ```json
     { "version": 1, "plugins": ["superpowers@anthropic-plugin-directory"], "disabled": ["skill:claude/foo", "mcp:superpowers-db"] }
     ```
   - A disabled skill id is `skill:<origin>/<name>`. A disabled plugin MCP server id is `mcp:<server name>`, where the
     server name is the one quail runs it under (see 6).
   - `<origin>` is a `SkillOrigin`:

     | Origin | Skill folder |
     |---|---|
     | `user` | `skillsDir()` |
     | `claude` | `~/.claude/skills` |
     | `agents` | `~/.agents/skills` |
     | `plugin:<id>` | that plugin's skills |
     | `project` | any project skill folder |

   - A corrupt or oversized `extensions.json` is read as `{plugins: [], disabled: []}` with a `broken` reason. In that
     state, writes refuse rather than overwrite it.
5. **A disabled skill is dropped before name clashes are resolved,** so the next source's skill of the same name wins.
   Source order is user, claude, agents, enabled plugins (sorted by id), then project. The project still replaces a
   user skill of the same name, as today.
6. **Plugin MCP servers.**
   - They are translated from `.mcp.json`, in either the flat form `{server: {...}}` or the wrapped form
     `{mcpServers: {...}}`:
     - `type: "http"` or `type: "sse"` with `url` and `headers` becomes `{url, headers}`.
     - `{command, args, env}` maps straight across.
     - `${CLAUDE_PLUGIN_ROOT}` becomes the plugin's real install path.
     - `${VAR}` becomes `$VAR`. quail's `expandEnvRefs` expands `$VAR` inside strings.
     - `${VAR:-default}` and any other `${...}` form drops that server with a problem line.
   - The server is named `<plugin name>-<server>`, sanitized to `[A-Za-z0-9_-]` and cut to 32 characters.
   - `trust` is always false for plugin servers.
   - A config server wins a name clash with a plugin server.
7. **Plugin commands are named `/<plugin name>:<file>`. Plugin agents are named `<plugin name>:<file>`.**
   - Agent frontmatter `model` is ignored.
   - Claude tool names are mapped:

     | Claude tool | quail tool |
     |---|---|
     | Read | read_file |
     | Grep | grep |
     | Glob, LS | list_dir |
     | Bash | run_command |
     | Edit, MultiEdit | edit_file |
     | Write | write_file |
     | WebFetch | fetch_url |
     | WebSearch | web_search |

   - Unknown tool names are dropped. An empty list falls back to the read-only default.
8. **Only `skillsDir()` is writable from the page.**
   - Skills under `~/.claude`, `~/.agents`, plugin folders and project folders are read-only.
   - Deleting a skill moves its folder to `skillsDir()/.trash/<name>-<timestamp>`. Folders starting with `.` are
     already skipped by the loader.
9. **MCP restart reconciles.**
   - A running client whose config is unchanged is kept, so open conversations keep using it.
   - A changed, removed or dead one is stopped with a reason. Its in-flight calls are rejected with that reason, and
     later calls get an error result.
   - New and changed servers start in parallel.
10. **Operator gating fails closed.**
    - Every mutating data method is in one `OPERATOR_METHODS` set in `src/engine/data.ts`. A non-operator gets
      `untrusted` with the message "Extensions can only be changed in the desktop app."
    - For non-operators, `extensions.list` replaces literal `env` and `headers` values with `•••` and shows `$NAME`
      references as they are.
    - Skill bodies are only sent from `extensions.get`.
11. **MCP writes read config fresh.** Every write first reads the current `config.toml` (`loadConfig()`), never the
    hub's in-memory config, which goes stale after a save. The new definition reaches servers on **Restart servers**
    (which re-reads the config) and new sessions after that.

## Shared interfaces

These are the signatures the items agree on. Keep them exactly; widen only with the lead's OK.

```ts
// src/paths.ts (item 4)
export const extensionsStatePath = () => join(configDir(), 'extensions.json');
export const claudePluginsDir = () => join(homedir(), '.claude', 'plugins'); // read when called (tests stub HOME)

// src/extensions/state.ts (item 4)
export interface ExtensionState { version: 1; plugins: string[]; disabled: string[]; broken?: string }
export function readExtensionState(): ExtensionState;              // never throws
export function setPluginEnabled(id: string, on: boolean): void;   // throws when state.broken
export function setItemEnabled(id: string, on: boolean): void;     // ids 'skill:<origin>/<name>' | 'mcp:<server>'
export const skillItemId = (origin: string, name: string) => `skill:${origin}/${name}`;
export const mcpItemId = (server: string) => `mcp:${server}`;

// src/extensions/plugins.ts (item 4)
export interface Plugin {
  id: string; name: string; description: string; version: string; author?: string;
  root: string;                                  // realpath of installPath
  skillsDir?: string; commandsDir?: string; agentsDir?: string; // set only when the folder exists
  mcp: Record<string, McpServerConfig>;          // already translated and named <plugin>-<server>
  problems: string[];
}
export interface PluginScan { plugins: Plugin[]; skipped: { id: string; reason: string }[] }
export function discoverPlugins(): PluginScan;   // never throws; every file through readSmallFile
export function enabledPlugins(state?: ExtensionState): Plugin[]; // sorted by id
export function translatePluginMcp(pluginName: string, root: string, raw: unknown):
  { servers: Record<string, McpServerConfig>; problems: string[] };
export function mapClaudeTools(names: string[]): string[];

// src/config/mcpedit.ts (item 1)
export const MCP_SERVER_NAME: RegExp;            // /^[A-Za-z0-9_-]{1,32}$/
export function mcpServerProblem(name: string, cfg: McpServerConfig): string | undefined; // user-facing sentence
export function setMcpServer(text: string, name: string, cfg: McpServerConfig): string;   // throws, pure
export function removeMcpServer(text: string, name: string): string;                      // throws, pure
export function saveMcpServer(path: string, name: string, cfg: McpServerConfig): void;
export function removeMcpServerFromFile(path: string, name: string): void;

// src/mcp/index.ts (item 2)
export interface McpStatus { name: string; state: 'running' | 'failed' | 'stopped'; error?: string;
  tools: number; resources: number; prompts: number; warnings: string[]; server?: string /* serverInfo name+version */ }
export interface McpReload { started: string[]; kept: string[]; stopped: string[]; failed: { name: string; error: string }[] }
export function startMcpServersFrom(servers: Record<string, McpServerConfig>, timeoutMs?: number): Promise<...same as startMcp...>;
export function reloadMcp(servers: Record<string, McpServerConfig>, timeoutMs?: number): Promise<McpReload>;
export function mcpStatus(): McpStatus[];
// McpClient.stop(why?: string): rejects pending calls with `why` (or a default) before clearing them.

// src/extensions/skillfile.ts (item 3)
export interface SkillDraft { name: string; description: string; body: string }
export function skillDraftProblem(d: SkillDraft): string | undefined;   // same rules the loader applies
export function serializeSkill(d: SkillDraft, previous?: string): string; // keeps other frontmatter keys of `previous`
export function saveUserSkill(d: SkillDraft, mode: 'create' | 'update'): { file: string };
export function trashUserSkill(name: string): { trashed: string };
export function readUserSkill(name: string): SkillDraft & { file: string };

// item 5: src/extensions/mcpservers.ts
export interface EffectiveServer { name: string; cfg: McpServerConfig; origin: 'config' | `plugin:${string}` }
export function effectiveMcpServers(config: Config, state?: ExtensionState, plugins?: Plugin[]): EffectiveServer[];
// includes disabled ones with cfg.enabled === false so the page can list them; startMcp filters enabled
```

## Items

Each item is one commit on its worktree branch: test first, then `npm run check` green. Do not edit CHANGELOG.md,
README.md, PLAN.md or this file. Report the branch, the commit, the tests added and a proposed CHANGELOG line.

### Wave 1 (parallel, disjoint files)

- **Item 1: TOML writer for MCP servers.**
  - Files: `src/config/mcpedit.ts` (new), `src/config/edit.ts` (exports only), a new test file.
  - Render a block as `[mcp.servers.<name>]` with scalars in this order: command, url, cwd, enabled, trust,
    inheritEnv, startup_timeout. Then `args = [...]` (JSON-quoted strings). Then `[mcp.servers.<name>.env]` and
    `[mcp.servers.<name>.headers]` sub-tables with quoted keys where needed.
  - Replace means: replace the header through every `[mcp.servers.<name>.*]` sub-table, up to the next unrelated
    header. A comment line directly above the header is kept. Comments elsewhere survive.
  - Otherwise, append at the end of the file.
  - Fail closed:
    - Throw "edit config.toml by hand" when the server exists in the parse but has no standard header (an inline
      table or dotted keys).
    - Re-parse the result. The new server must deep-equal its input, and every other table must be unchanged.
      Otherwise throw and write nothing.
  - `mcpServerProblem` requires:
    - the name to match `MCP_SERVER_NAME`
    - exactly one of command or url
    - an http(s) url
    - args to be strings only
    - env and header values to be strings
    - `startup_timeout` > 0
- **Item 2: MCP lifecycle.**
  - Files: `src/mcp/index.ts`, `src/mcp/client.ts` and tests, using the existing fake MCP fixture.
  - `startMcp(config)` keeps its signature and delegates to `startMcpServersFrom(config.mcp.servers)`.
  - `reloadMcp` reconciles by a stable JSON key of each server's config (sorted keys). It rebuilds `trusted` and
    recomputes `skipped`.
  - `stop(why)` rejects pending requests.
  - Verify, and add a test, that a tool call whose client is stopped mid-call ends as an error result the agent loop
    survives.
- **Item 3: user skill files.**
  - Files: `src/extensions/skillfile.ts` (new). In `src/custom/skills.ts`, only export `NAME`, `MAX_DESCRIPTION`,
    `MAX_BYTES` and `parseFrontmatter` if needed. Plus tests.
  - Path rules:
    - The resolved path must be inside `skillsDir()`.
    - Refuse a symlinked skill folder or SKILL.md.
    - Create refuses an existing folder. Update refuses a missing one.
  - Write the description as `JSON.stringify`, then round-trip through `parseFrontmatter` before writing.
  - Use `writePrivateFile`.
- **Item 4: plugin discovery and state.**
  - Files: `src/extensions/state.ts`, `src/extensions/plugins.ts` (new) and `src/paths.ts` (the two path functions).
    Plus tests with a temp HOME and a fabricated `~/.claude/plugins` tree.
  - Validate the JSON with zod `safeParse` and tolerate unknown fields.
  - Writes are atomic through `writePrivateFile`.

### Wave 2

- **Item 5: loader integration.**
  - Files: `src/custom/skills.ts`, `commands.ts`, `agents.ts`, `src/extensions/mcpservers.ts` (new), `src/mcp/index.ts`
    (`startMcp` uses `effectiveMcpServers`) and `src/cli/mcp.ts` (the empty-servers guard).
  - `Skill` gains `origin: SkillOrigin`, and `source` widens to `'user' | 'project' | 'plugin'`.
  - Commands and agents gain a `'plugin'` source.
  - Enabled plugin commands run their `` !`shell` `` parts like user commands.
- **Item 6: catalog.**
  - Files: `src/extensions/catalog.ts`, which builds the page model from the same loaders, plus a test that its active
    items equal what `loadSkills` and `effectiveMcpServers` load.

### Wave 3

- **Item 7: data methods and desktop MCP.**
  - Protocol, in five places plus the Swift mirror `macos/QuailProtocol/Sources/QuailProtocol/Methods.swift` and frame
    fixtures. `PROTOCOL.minor` goes from 11 to 12.
  - Methods:
    - `extensions.list {sessionId?}` returns `{skills, servers, plugins, canEdit, mcpAvailable}`.
    - `extensions.get {origin, name}` returns `{name, description, body, file, editable}`.
    - `extensions.skill.save {name, description, body, create}` (operator).
    - `extensions.skill.delete {name}` (operator).
    - `extensions.mcp.save {name, ...McpServerConfig fields, create}` (operator).
    - `extensions.mcp.remove {name}` (operator).
    - `extensions.enable {kind: 'skill' | 'server' | 'plugin', id, enabled}` (operator).
    - `extensions.restart {}` (operator) returns `{servers: McpStatus[]}`.
  - `DataContext` gains `mcp?: McpHost`, which is `{ready, status, reload}`. `SessionHub` gains `mcp?` and awaits
    `mcp.ready` before `createSession`. `electron/engine-core.ts` creates and stops the host.
  - `src/cli/web.ts` passes none, so `mcpAvailable` is false there.

### Wave 4

- **Item 8: the page.**
  - `web/src/router.ts`, `web/src/foot.ts` (`GEAR_MENU`), the `main.tsx` Body case, `web/src/extensionspage.ts` (pure
    logic) and `web/src/views/Extensions.tsx`.
  - Skill editor and MCP server form.
  - The banner reads "Changes apply to your next conversation."
  - Read-only when `canEdit` is false.
  - Mounted-page tests, and a parity inventory entry.
