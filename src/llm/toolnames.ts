/**
 * Every tool quail itself can have, in any mode. The names in permission rules and hooks are checked against them as the
 * settings are read (src/config/namedtools.ts), when the tools' own modules may not be loaded yet.
 * test/tool-names.test.ts keeps it complete.
 */
export const TOOL_NAMES: string[] = [
  'api_docs',
  'ask_expert',
  'ask_later',
  'ask_user',
  'assistant',
  'browser',
  'calculate',
  'call_tool',
  'code_nav',
  'company',
  'draft_reply',
  'edit_file',
  'exit_plan',
  'fetch_url',
  'finish',
  'free_time',
  'generate_image',
  'graph',
  'grep',
  'inbox',
  'jobs',
  'later',
  'list_dir',
  'list_resources',
  'location',
  'mail',
  'memory',
  'mockup',
  'money',
  'notes',
  'now',
  'places',
  'plan',
  'quote',
  'read_file',
  'read_resource',
  'reminders',
  'route',
  'run_command',
  'screen',
  'skill',
  'task',
  'tell',
  'todos',
  'tool_search',
  'view3d',
  'weather',
  'web_search',
  'write_file',
];

/**
 * Names other harnesses give the same tools, mapped to quail's tool. Models fine-tuned on those harnesses' traces fall
 * back to them, and a refusal costs a step and a strike towards the heavy-model handover, so quail runs the matching
 * tool instead. Keys are lower-case; an alias only resolves when its target is in the caller's tool set.
 */
export const TOOL_ALIASES: Record<string, string> = {
  bash: 'run_command',
  shell: 'run_command',
  sh: 'run_command',
  exec: 'run_command',
  execute: 'run_command',
  execute_command: 'run_command',
  run_shell_command: 'run_command',
  run: 'run_command',
  terminal: 'run_command',
  command: 'run_command',
  read: 'read_file',
  cat: 'read_file',
  view: 'read_file',
  open: 'read_file',
  open_file: 'read_file',
  view_file: 'read_file',
  readfile: 'read_file',
  ls: 'list_dir',
  list: 'list_dir',
  list_files: 'list_dir',
  list_directory: 'list_dir',
  listdir: 'list_dir',
  search: 'grep',
  rg: 'grep',
  ripgrep: 'grep',
  grep_search: 'grep',
  search_files: 'grep',
  find_in_files: 'grep',
  edit: 'edit_file',
  str_replace: 'edit_file',
  replace: 'edit_file',
  apply_edit: 'edit_file',
  replace_in_file: 'edit_file',
  editfile: 'edit_file',
  write: 'write_file',
  create_file: 'write_file',
  write_to_file: 'write_file',
  create: 'write_file',
  writefile: 'write_file',
};

/**
 * The namespace some models put before a tool's name: OpenAI's `functions.read_file`, Gemini's `default_api.read_file`.
 */
const NAMESPACE = /^(?:functions?|tools?|default_api)[.:/]/i;

/** Tool names to resolve against: a Set of names, or a Map keyed by them. */
export interface ToolNames {
  has(name: string): boolean;
  keys(): Iterable<string>;
}

/** The part of a tool's JSON Schema that says which arguments it takes. */
export interface ToolParameters {
  properties?: Record<string, { type?: string | string[] }>;
  required?: string[];
}

/** The tools a reply may call. One with no parameters to look up is known by its name alone. */
export interface KnownTools extends ToolNames {
  get?(name: string): ToolParameters | undefined;
}

/**
 * The tool a call's name stands for: the name itself, the same name in another case, an alias from TOOL_ALIASES, or
 * any of these behind a namespace. An alias counts only when its target is in `known`, and `calledAs` (the name as the
 * model wrote it) is returned only for that case. A name that stands for no known tool comes back as it is.
 *
 * What runs a call uses this, native or written as text, so the two accept the same names; so do telemetry, which must
 * not count a call quail ran as a parse failure, and the egress guard's look at a saved conversation. History keeps an
 * alias as the model wrote it (see underDeclaredName in client.ts); what ran is read back with ranTool (storedcall.ts).
 */
export function resolveToolName(name: string, known: ToolNames): { name: string; calledAs?: string } {
  if (known.has(name)) return { name };
  const lower = name.toLowerCase();
  const spelled = (as: string) => [...known.keys()].find((k) => k.toLowerCase() === as);
  // An MCP tool is declared as server_tool, so with a server called `tools`, tools.read_file is its read_file.
  const sameName = spelled(lower) ?? spelled(lower.replace(/[.:/]/g, '_'));
  if (sameName) return { name: sameName };
  const target = Object.hasOwn(TOOL_ALIASES, lower) ? TOOL_ALIASES[lower] : undefined;
  if (target && known.has(target)) return { name: target, calledAs: name };
  const bare = name.replace(NAMESPACE, '');
  if (bare === name) return { name };
  const behind = resolveToolName(bare, known);
  if (!known.has(behind.name)) return { name };
  return behind.calledAs ? { name: behind.name, calledAs: name } : behind;
}

/** The keys models put a call's arguments under. */
export const ARGUMENT_KEYS = ['arguments', 'parameters', 'params', 'args', 'input', 'tool_input'];

/**
 * Other harnesses' names for a required argument, keyed by the name quail uses. Small models trained on those
 * harnesses send them, and resending the same shape rarely helps, so quail renames the synonym instead of failing.
 */
const ARG_ALIASES: Record<string, string[]> = {
  path: ['file_path', 'filepath', 'filename', 'file', 'file_name', 'target_file'],
  old_string: ['old_str', 'old', 'old_text', 'search'],
  new_string: ['new_str', 'new', 'new_text', 'replacement'],
  command: ['cmd', 'shell_command', 'script'],
  content: ['file_text', 'text', 'contents', 'file_content'],
  pattern: ['query', 'regex', 'search_pattern'],
};

/**
 * Moves the value of a well-known synonym onto a required argument the call leaves out, e.g. file_path onto path.
 * Only one synonym may be present: two at once could mean either, so the call is left for zod to reject. Keys the
 * call already sends, and synonyms the schema defines itself (grep has both path and pattern), are never touched.
 * Each rename is also pushed onto `renamed` (as `file_path→path`), so telemetry can count the repairs.
 */
export function renameAliases(
  input: Record<string, unknown>,
  shape: Record<string, unknown>,
  required: ReadonlySet<string>,
  renamed?: string[],
): Record<string, unknown> {
  const out = { ...input };
  for (const key of required) {
    if (key in out) continue;
    const sent = (ARG_ALIASES[key] ?? []).filter((alias) => alias in input && !(alias in shape));
    if (sent.length !== 1) continue;
    out[key] = input[sent[0]];
    delete out[sent[0]];
    renamed?.push(`${sent[0]}→${key}`);
  }
  return out;
}

/** Whether `args` have every argument a tool with these parameters needs, under its own name or a synonym. */
export function hasRequired(takes: ToolParameters | undefined, args: Record<string, unknown>): boolean {
  const required = takes?.required ?? [];
  const named = renameAliases(args, takes?.properties ?? {}, new Set(required));
  return required.every((key) => key in named);
}

/** Whether a tool with these parameters takes an argument under `key`, its own name or a synonym; yes when unknown. */
export function takesArgument(takes: ToolParameters | undefined, key: string): boolean {
  if (!takes?.properties || Object.hasOwn(takes.properties, key)) return true;
  return !(key in renameAliases({ [key]: '' }, takes.properties, new Set(takes.required)));
}
