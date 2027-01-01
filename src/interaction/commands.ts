/**
 * The slash-command catalogue as plain data. The Mac app reads it to build its command list and help without loading
 * the Ink TUI, so this module imports nothing: the TUI builds SLASH_COMMANDS from it and pairs each entry with its
 * handler. Keep it free of UI and runtime imports, or the app would load them too.
 */

/**
 * What a command takes after its name. `none` takes no argument, `words` takes keyword subcommands or on/off
 * (`/jobs kill 2`, `/plan show`), `text` takes free text (`/rename <title>`, `/model <id>`), and `path` takes a file
 * path (`/export [html] [path]`).
 */
export type CommandArgs = 'none' | 'words' | 'text' | 'path';

/** Where a command sits in the Mac app's menus and inspectors, so related commands group together. */
export type CommandCategory =
  | 'help'
  | 'conversation'
  | 'model'
  | 'permissions'
  | 'inspect'
  | 'restore'
  | 'output'
  | 'sessions'
  | 'personal'
  | 'setup';

/** One built-in slash command, described without any code that runs it. */
export interface CommandDescriptor {
  /** Stable key for the command: `slash:` plus its name. */
  id: string;
  name: string;
  /** Other typed names that run the command; `[]` when there are none. */
  aliases: readonly string[];
  /** Its name in the action search (⌘P, or ctrl+p in the terminal): what it does, in a few words. */
  title: string;
  /** The line /help shows for it. */
  help: string;
  /** What the action search asks for before it runs the command, which does nothing without words after its name. */
  needsWords?: string;
  /** It changes the conversation or files under the agent's feet, so it waits until quail is idle. */
  waitsForIdle: boolean;
  category: CommandCategory;
  args: CommandArgs;
  /** Where the native Mac app offers this command. */
  destination: string;
  /** It is about the computer quail runs on, so only who is at it is offered it (CommandHost.atThisMachine). */
  atThisMachine?: true;
}

/** Builds a descriptor, filling `id` from the name so the two can't drift apart. */
function command(
  name: string,
  fields: Omit<CommandDescriptor, 'id' | 'name' | 'aliases' | 'waitsForIdle'> &
    Partial<Pick<CommandDescriptor, 'aliases' | 'waitsForIdle'>>,
): CommandDescriptor {
  return { id: `slash:${name}`, name, aliases: [], waitsForIdle: false, ...fields };
}

/**
 * The built-in commands in the order /help lists them. The TUI's SLASH_COMMANDS is built from this list, so the order
 * and the help text here are what users see.
 */
export const COMMAND_DESCRIPTORS: readonly CommandDescriptor[] = [
  command('/help', {
    title: 'Show commands and shortcuts',
    aliases: ['/?'],
    help: 'show commands and shortcuts',
    category: 'help',
    args: 'none',
    destination: 'Help → Quail Commands',
  }),
  command('/code', {
    title: 'Switch to code mode',
    help: 'switch this conversation to code mode (edit files, run commands)',
    waitsForIdle: true,
    category: 'conversation',
    args: 'none',
    destination: 'Conversation → Mode',
  }),
  command('/work', {
    title: 'Switch to work mode',
    help: 'switch this conversation to work mode (documents and research in this folder)',
    waitsForIdle: true,
    category: 'conversation',
    args: 'none',
    destination: 'Conversation → Mode',
  }),
  command('/chat', {
    title: 'Switch to chat mode',
    help: 'switch this conversation to chat mode (the personal assistant)',
    waitsForIdle: true,
    category: 'conversation',
    args: 'none',
    destination: 'Conversation → Mode',
  }),
  command('/model', {
    title: 'Change model',
    help: 'switch model (no argument: pick from a list, hosted ones included); /model save makes it the default',
    waitsForIdle: true,
    category: 'model',
    args: 'text',
    destination: 'Model button → Models & Providers',
  }),
  command('/connect', {
    title: 'Connect a hosted provider',
    help: 'set a hosted provider’s API key: /connect openrouter or /connect nvidia',
    category: 'model',
    args: 'words',
    destination: 'Model button → Models & Providers',
  }),
  command('/heavy', {
    title: 'Turn the heavy model on or off',
    help: 'toggle the heavy model for hard problems',
    waitsForIdle: true,
    category: 'model',
    args: 'words',
    destination: 'Model button → Models & Providers',
  }),
  command('/think', {
    title: 'Change how much the model thinks',
    help: 'set how much the model thinks: off, low, medium, high or on',
    category: 'model',
    args: 'words',
    destination: 'Model button → Models & Providers',
  }),
  command('/tune', {
    title: 'Tune the model',
    help: 'set this model’s temperature, context window and more',
    category: 'model',
    args: 'none',
    destination: 'Model button → Models & Providers',
  }),
  command('/unload', {
    title: 'Unload the model',
    help: 'take the model out of memory until your next message',
    category: 'model',
    args: 'none',
    destination: 'Model button → Models & Providers',
    atThisMachine: true,
  }),
  command('/output', {
    title: 'Show the last tool’s output',
    help: "the last tool's whole output",
    category: 'output',
    args: 'none',
    destination: 'Tool row disclosure',
  }),
  command('/image', {
    title: 'Draw a picture',
    help: 'draw a picture on this Mac: /image [--best | --max] [--2mp | --4mp] [--portrait | --landscape] <what to draw>; @photo.png to edit one',
    needsWords: 'What to draw',
    category: 'output',
    args: 'text',
    destination: 'Composer: /image, drawn in the conversation',
    atThisMachine: true,
  }),
  command('/auto', {
    title: 'Turn auto mode on or off',
    help: 'toggle auto mode (approve edits & commands)',
    category: 'permissions',
    args: 'words',
    destination: 'Permission-mode picker',
  }),
  command('/plan', {
    title: 'Turn plan mode on or off',
    help: 'toggle plan mode (read-only, then approve a plan); /plan show | clear',
    category: 'permissions',
    args: 'words',
    destination: 'Permission-mode picker',
  }),
  command('/agents', {
    title: 'List subagents',
    help: 'list subagents (add your own in .quail/agents/)',
    category: 'inspect',
    args: 'none',
    destination: 'Session inspector → Agents',
  }),
  command('/mcp', {
    title: 'List MCP servers',
    help: 'MCP servers and their tools',
    category: 'inspect',
    args: 'none',
    destination: 'Session inspector → Tool Servers',
  }),
  command('/jobs', {
    title: 'Show background commands',
    help: 'background commands: /jobs, /jobs kill <n>, /jobs <n> (output)',
    category: 'inspect',
    args: 'words',
    destination: 'Session inspector → Jobs',
  }),
  command('/permissions', {
    title: 'Show permission rules',
    aliases: ['/hooks'],
    help: 'show permission rules, hooks and checks',
    category: 'permissions',
    args: 'none',
    destination: 'Project → Permissions & Trust',
  }),
  command('/trust', {
    title: 'Trust this project',
    help: 'trust this project: its settings, instructions, agents, skills, command shell and models, and language servers',
    category: 'permissions',
    args: 'none',
    destination: 'Project → Permissions & Trust',
  }),
  command('/web', {
    title: 'Change when quail searches the web',
    help: 'web grounding for ask and chat: off → auto → always',
    category: 'model',
    args: 'words',
    destination: 'Grounding menu',
  }),
  command('/say', {
    title: 'Read answers aloud',
    help: 'read answers aloud (macOS say): /say, /say stop',
    category: 'model',
    args: 'words',
    destination: 'Speech menu',
  }),
  command('/retry', {
    title: 'Retry the last message',
    help: 'run your last message again (undoing that turn first)',
    waitsForIdle: true,
    category: 'restore',
    args: 'none',
    destination: 'Conversation → Restore',
  }),
  command('/edit', {
    title: 'Edit a message you sent',
    help: 'put a message you sent back in the prompt to change and send again: /edit [n]',
    waitsForIdle: true,
    category: 'restore',
    args: 'words',
    destination: 'Conversation → Restore',
  }),
  command('/delete', {
    title: 'Delete a message you sent',
    help: 'delete a message you sent, its answer and everything after it: /delete [n]',
    waitsForIdle: true,
    category: 'restore',
    args: 'words',
    destination: 'Conversation → Restore',
  }),
  command('/fork', {
    title: 'Fork the conversation',
    help: 'go on in a copy of this conversation, up to message n: /fork [n]',
    waitsForIdle: true,
    category: 'conversation',
    args: 'words',
    destination: 'Fork under an answer',
  }),
  command('/rewind', {
    title: 'Rewind to an earlier turn',
    help: 'restore files + conversation to an earlier turn',
    waitsForIdle: true,
    category: 'restore',
    args: 'none',
    destination: 'Conversation → Restore',
  }),
  command('/undo', {
    title: 'Undo the last file change',
    help: 'revert the last file change',
    waitsForIdle: true,
    category: 'restore',
    args: 'none',
    destination: 'Conversation → Restore',
  }),
  command('/diff', {
    title: 'Show what changed',
    help: 'what changed this session (/diff turn: last turn · /diff git: vs. HEAD)',
    category: 'inspect',
    args: 'words',
    destination: 'Changes inspector',
  }),
  command('/clear', {
    title: 'Clear the conversation',
    help: 'start a fresh conversation',
    waitsForIdle: true,
    category: 'conversation',
    args: 'none',
    destination: 'Conversation menu',
  }),
  command('/compact', {
    title: 'Compact the conversation',
    help: 'summarize the conversation to free context',
    waitsForIdle: true,
    category: 'conversation',
    args: 'none',
    destination: 'Conversation menu',
  }),
  command('/perf', {
    title: 'Show speed and cache reuse',
    help: 'cache reuse, prefill and decode for this session',
    category: 'inspect',
    args: 'none',
    destination: 'Context & Performance popover',
  }),
  command('/context', {
    title: 'Show what fills the context',
    help: 'where the context goes: prompt, tools, messages, results',
    category: 'inspect',
    args: 'none',
    destination: 'Context & Performance popover',
  }),
  command('/resume', {
    title: 'Resume an earlier conversation',
    help: 'resume an earlier session',
    waitsForIdle: true,
    category: 'sessions',
    args: 'words',
    destination: 'Session browser',
  }),
  command('/sessions', {
    title: 'Search past conversations',
    help: 'search past sessions: /sessions <words>',
    waitsForIdle: true,
    category: 'sessions',
    args: 'text',
    destination: 'Session browser',
  }),
  command('/rename', {
    title: 'Rename the conversation',
    needsWords: 'New title',
    help: 'name this session: /rename <title>',
    category: 'conversation',
    args: 'text',
    destination: 'Editable title',
  }),
  command('/copy', {
    title: 'Copy the last answer',
    help: 'copy the last answer (/copy code · /copy <n> · /copy list · /copy html)',
    category: 'output',
    args: 'words',
    destination: 'Transcript context menu → Copy',
  }),
  command('/export', {
    title: 'Export the conversation',
    help: 'save this conversation as Markdown, or as a web page to send: /export html [path]',
    waitsForIdle: true,
    category: 'output',
    args: 'path',
    destination: 'File → Export as Markdown… and Export as HTML…',
  }),
  command('/memory', {
    title: 'Show what quail remembers',
    aliases: ['/memories'],
    help: 'what quail remembers (search · edit · forget · undo · history · profile · people)',
    category: 'personal',
    args: 'words',
    destination: 'Personal inspector',
  }),
  command('/todos', {
    title: 'Show open todos',
    help: 'show open todos',
    category: 'personal',
    args: 'none',
    destination: 'Personal inspector',
  }),
  command('/schedule', {
    title: 'Show scheduled questions',
    help: 'questions quail asks itself at set times (add "weekdays 8:00" "What is due today?" · run 1 · rm 1)',
    category: 'personal',
    args: 'text',
    destination: 'Personal inspector',
  }),
  command('/assistant', {
    title: 'Show what quail does by itself',
    help: 'what waits for your answer and what goes out (yes 12 · no 12 · back 41 · now 41 · told · why 31 · summary · watching · did · may · pause 1h · resume)',
    category: 'personal',
    args: 'words',
    destination: 'Assistant page',
  }),
  command('/tell-me-when', {
    title: 'Tell me when a mail comes',
    help: 'have quail watch your mail and tell you: /tell-me-when the invoice from vattenfall.se comes, by 8 January',
    needsWords: 'What to tell you about',
    category: 'personal',
    args: 'text',
    destination: 'Composer: /tell-me-when, asked before it is kept',
  }),
  command('/config', {
    title: 'Show where the config files are',
    help: 'show config file locations',
    category: 'setup',
    args: 'none',
    destination: 'Settings → Files',
  }),
  command('/settings', {
    title: 'Open settings',
    help: 'change settings (models, approvals, interface, voice…) and save them to config.toml',
    category: 'setup',
    args: 'none',
    destination: 'Quail → Settings',
  }),
  command('/view3d', {
    title: 'Open a 3D part',
    help: 'open a 3D part (STEP, IGES, STL, OBJ, PLY, 3MF, glTF) for quail to look at: /view3d <path>; alone, says what is open',
    waitsForIdle: true,
    category: 'conversation',
    args: 'path',
    destination: 'Conversation → 3D Viewer',
  }),
  command('/mockup', {
    title: 'Show mockups',
    help: 'show the mockups the model made (/mockup), or remove them all (/mockup clear)',
    waitsForIdle: true,
    category: 'conversation',
    args: 'words',
    destination: 'Conversation → Mockups',
  }),
  command('/doctor', {
    title: 'Check quail’s setup',
    help: 'check llama-server (or Ollama), models, config, keys, MCP, skills, voice, git, sandbox and terminal',
    category: 'setup',
    args: 'none',
    destination: 'Help → Diagnostics',
  }),
  command('/exit', {
    title: 'Leave quail',
    aliases: ['/quit'],
    help: 'quit',
    category: 'conversation',
    args: 'none',
    destination: 'File → Close Conversation',
  }),
];

/** The descriptor a typed word runs, matched by its name or an alias; undefined for anything else. */
export function descriptorFor(word: string): CommandDescriptor | undefined {
  return COMMAND_DESCRIPTORS.find((d) => d.name === word || d.aliases.includes(word));
}
