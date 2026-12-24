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

/**
 * The tool a call's name stands for: the name itself, the same name in another case, an alias from TOOL_ALIASES, or
 * any of these behind a namespace. An alias counts only when its target is in `known`, and `calledAs` (the name as the
 * model wrote it) is returned only for that case. A name that stands for no known tool comes back as it is.
 *
 * Every reader of a call's name uses this, for native calls and for calls written as text, so the two accept the same
 * names. Telemetry uses it too, so a call quail ran is never counted as a parse failure for a name it resolved.
 */
export function resolveToolName(name: string, known: ToolNames): { name: string; calledAs?: string } {
  if (known.has(name)) return { name };
  const lower = name.toLowerCase();
  const sameName = [...known.keys()].find((k) => k.toLowerCase() === lower);
  if (sameName) return { name: sameName };
  const target = Object.hasOwn(TOOL_ALIASES, lower) ? TOOL_ALIASES[lower] : undefined;
  if (target && known.has(target)) return { name: target, calledAs: name };
  const bare = name.replace(NAMESPACE, '');
  if (bare === name) return { name };
  const behind = resolveToolName(bare, known);
  if (!known.has(behind.name)) return { name };
  return behind.calledAs ? { name: behind.name, calledAs: name } : behind;
}
