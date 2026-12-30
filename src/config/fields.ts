import { saveConfigValue, type TomlScalar } from './edit';
import type { Config } from './index';
import { RANGES } from './ranges';
import { droppedAtStart, putOutOfUse, type Unused } from './startcheck';

export type FieldKind = 'bool' | 'choice' | 'number' | 'text';

export interface ConfigField {
  /** Dotted path in Config, also the TOML location: 'maxSteps' (top level) or 'ui.mouse' ([ui] mouse). */
  key: string;
  /** Heading the settings page groups by. */
  section: string;
  /** Short, sentence case. */
  label: string;
  /** One line, plain English, says what it does. */
  help: string;
  kind: FieldKind;
  /** For 'choice'. */
  choices?: string[];
  /** For 'number'. */
  min?: number;
  max?: number;
  integer?: boolean;
  /** 'now': the running session picks it up when the config object changes; 'restart': next time quail starts. */
  applies: 'now' | 'restart';
}

/** The config check's own limits for a number, so the panel takes every value config.toml may hold. */
function limits(key: string): { min: number; max: number } {
  const [min, max] = RANGES[key];
  return { min, max };
}

/**
 * The list the settings page edits, in the order it shows them. Anything that changes the system prompt or the
 * tool list (names, tools.surface, think) must be 'restart', so a running session's cached prompt prefix stays
 * byte-identical (CLAUDE.md "The cache prefix is sacred"). 'now' is only for values the session reads each time it
 * uses them. The one exception is assistant.on, which starts and stops the assistant at once: a conversation reads it
 * for its tools once, when it is made (toolsFor in src/modes/index.ts), and keeps the `reminders` it got.
 */
export const CONFIG_FIELDS: ConfigField[] = [
  {
    key: 'models.code',
    section: 'Models',
    label: 'Code model',
    help: 'The model that edits and runs code.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.work',
    section: 'Models',
    label: 'Work model',
    help: 'The model for work mode: documents and research in a folder.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.chat',
    section: 'Models',
    label: 'Chat model',
    help: 'The model for chat mode.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.ask',
    section: 'Models',
    label: 'Ask model',
    help: 'The model for one-shot answers (quail ask).',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.heavy',
    section: 'Models',
    label: 'Heavy model (escalation)',
    help: 'The bigger model a struggling turn is handed to. A hosted one also answers ask_expert.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.agent',
    section: 'Models',
    label: 'Subagent model',
    help: "The model subagents run on. Empty uses the session's own model, so nothing has to swap in.",
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.assistant',
    section: 'Models',
    label: 'Assistant model',
    help: 'The model for what the assistant does by itself. Empty uses the chat model.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'models.fast',
    section: 'Models',
    label: 'Fast model',
    help: 'A quick model for summaries, memories and web grounding. A conversation on another local model uses its own for these, so nothing has to swap in.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'local.models',
    section: 'Local server',
    label: 'Models folder',
    help: 'The folder of GGUF models llama-server serves as local/<name>. ~ is your home folder.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'local.port',
    section: 'Local server',
    label: 'Port',
    help: 'The port llama-server listens on, on this machine.',
    kind: 'number',
    ...limits('local.port'),
    integer: true,
    applies: 'restart',
  },
  {
    key: 'local.start',
    section: 'Local server',
    label: 'Start llama-server if it is not running',
    help: 'Start llama-server in the background when a local/… model needs it. It keeps running after quail exits.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'local.slotCache',
    section: 'Local server',
    label: 'Keep the prompt cache on disk',
    help: 'A new session loads the system prompt and tools from disk instead of re-reading them. Takes effect when quail next starts llama-server.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'autoApprove',
    section: 'Approvals',
    label: 'Start code and work mode in auto mode',
    help: 'Code and work mode start with edits and commands approved without asking.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'autoApproveNetwork',
    section: 'Approvals',
    label: 'Run web tools without asking',
    help: 'Web search and page fetches run without an approval prompt.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'sandbox',
    section: 'Approvals',
    label: 'Sandbox auto-run commands',
    help: 'Auto-approved commands and language servers run in a sandbox that only writes inside the project.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'checkpoints',
    section: 'Approvals',
    label: 'Checkpoints for /rewind',
    help: 'Snapshot the project before each code or work turn so /rewind can restore it.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'permissions.askNetworkAfterSecrets',
    section: 'Approvals',
    label: 'Ask before network calls after secrets',
    help: 'After a secret is read, network calls ask first, even in auto mode.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'imageModel',
    section: 'Agent',
    label: 'Image model',
    help: 'The OpenRouter model generate_image uses when pictures are not drawn on this Mac.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'maxSteps',
    section: 'Agent',
    label: 'Max steps per turn',
    help: 'How many model steps one turn may take before quail stops it.',
    kind: 'number',
    ...limits('maxSteps'),
    integer: true,
    applies: 'now',
  },
  {
    key: 'escalateAfter',
    section: 'Agent',
    label: 'Escalate after failures (0 = never)',
    help: 'Failures in one turn before it turns to the heavy model.',
    kind: 'number',
    ...limits('escalateAfter'),
    integer: true,
    applies: 'now',
  },
  {
    key: 'escalation',
    section: 'Agent',
    label: 'When a turn is stuck',
    help: 'consult asks the heavy model for advice and carries on; handover gives it the rest of the turn.',
    kind: 'choice',
    choices: ['consult', 'handover'],
    applies: 'now',
  },
  {
    key: 'grounding',
    section: 'Agent',
    label: 'Web grounding for ask and chat',
    help: 'How ask and chat search the web: off (never), auto (when the model needs to) or always (before each answer).',
    kind: 'choice',
    choices: ['off', 'auto', 'always'],
    applies: 'now',
  },
  {
    key: 'think.code',
    section: 'Agent',
    label: 'Thinking in code mode',
    help: 'Let the code model reason before it answers.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'think.work',
    section: 'Agent',
    label: 'Thinking in work mode',
    help: 'Let the work model reason before it answers.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'think.chat',
    section: 'Agent',
    label: 'Thinking in chat mode',
    help: 'Let the chat model reason before it answers.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'think.ask',
    section: 'Agent',
    label: 'Thinking in ask mode',
    help: 'Let the ask model reason before it answers.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'tools.surface',
    section: 'Agent',
    label: 'Tool list shown to the model',
    help: 'core shows a short tool list plus a search for the rest; all shows every tool up front.',
    kind: 'choice',
    choices: ['core', 'all'],
    applies: 'restart',
  },
  {
    key: 'prompts.style',
    section: 'Agent',
    label: "Code mode's rules",
    help: 'checklist suits small local models, prose suits hosted ones; auto picks by the model.',
    kind: 'choice',
    choices: ['auto', 'checklist', 'prose'],
    applies: 'restart',
  },
  {
    key: 'images.local',
    section: 'Pictures',
    label: 'Draw pictures on this Mac',
    help: 'Pictures are drawn here and nothing is sent anywhere. Off, quail makes them through OpenRouter with the image model.',
    kind: 'bool',
    // The conversations that are open were told what a picture costs and whether it leaves the Mac.
    applies: 'restart',
  },
  {
    key: 'images.model',
    section: 'Pictures',
    label: 'Picture model folder',
    help: 'The folder with the files of the model that draws. ~ is your home folder.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'images.server',
    section: 'Pictures',
    label: 'Picture server file',
    help: 'The sd-server program of stable-diffusion.cpp, which runs the model. ~ is your home folder.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'web.provider',
    section: 'Web',
    label: 'Search provider',
    help: 'Which service web search uses; none turns web search off.',
    kind: 'choice',
    choices: ['auto', 'tinyfish', 'ollama', 'brave', 'firecrawl', 'searxng', 'duckduckgo', 'none'],
    applies: 'restart',
  },
  {
    key: 'web.searxngUrl',
    section: 'Web',
    label: 'SearXNG URL',
    help: 'The address of your SearXNG server, used when the provider is searxng.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'assistant.on',
    section: 'Assistant',
    label: 'Turn on the assistant',
    help: 'The main switch for everything the assistant does. A chat that is already open goes on without it.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'assistant.initiative',
    section: 'Assistant',
    label: 'Speak up and prepare things',
    help: 'Quail tells you what is worth knowing and prepares things unasked. Off, it only does what you ask for.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'sources.calendar',
    section: 'Assistant',
    label: 'Look at your calendar',
    help: 'The assistant reads your calendar by itself, to notice what is next, what moved and what overlaps.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'sources.reminders',
    section: 'Assistant',
    label: 'Look at your reminders',
    help: 'The assistant reads your reminders by itself, to notice what is due.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'sources.mail',
    section: 'Assistant',
    label: 'Look at your mail',
    help: 'The assistant reads your mail by itself, to notice what needs an answer. Run quail mail setup first.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'assistant.quietHours',
    section: 'Assistant',
    label: 'Quiet hours',
    help: 'When the assistant keeps quiet, such as 22:00-7:30. Empty means never.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'assistant.digests',
    section: 'Assistant',
    label: 'Summaries at',
    help: 'When a summary of the day comes, such as 8:00, 18:00. Empty means none.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'assistant.spendPerDay',
    section: 'Assistant',
    label: 'Spend at most (dollars a day)',
    help: "What the assistant's own work on hosted models may cost in a day. Then it stops there until midnight.",
    kind: 'number',
    ...limits('assistant.spendPerDay'),
    applies: 'now',
  },
  {
    key: 'assistant.noticeDetails',
    section: 'Assistant',
    label: 'Details in notifications',
    help: 'Notifications say what they are about, also where others can see your screen. Off, they only say that something waits.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'assistant.phone',
    section: 'Assistant',
    label: 'Show it on your phone',
    help: 'What waits for you also shows on your phone, through quail on the web. Run quail remote login first.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'assistant.openAtLogin',
    section: 'Assistant',
    label: 'Open Quail when you log in',
    help: 'The assistant works only while Quail is open, so this opens it when you log in to your Mac.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'assistant.travelBy',
    section: 'Assistant',
    label: 'How you get around',
    help: 'With car, bike or foot quail says when to leave for something in your calendar. With off it only says when that starts.',
    kind: 'choice',
    choices: ['off', 'car', 'bike', 'foot'],
    applies: 'now',
  },
  {
    key: 'assistant.travelFrom',
    section: 'Assistant',
    label: 'The address you leave from',
    help: 'Where you usually set out. Empty uses your location, if that is an address.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'share.calendar',
    section: 'Sharing',
    label: 'Share your calendar',
    help: "Your calendar may go to a model that isn't on this Mac, and into the words of a web search.",
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'share.mail',
    section: 'Sharing',
    label: 'Share your mail',
    help: "Your mail may go to a model that isn't on this Mac.",
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'share.toolPictures',
    section: 'Sharing',
    label: 'Share tools’ pictures',
    help: 'Pictures of web pages, mockups, 3D views and picture files may go to a hosted model. The screen tool’s never do.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'mail.address',
    section: 'Mail',
    label: 'Your mail address',
    help: 'The address quail reads and sends mail with. quail mail setup fills in this section and asks for the password.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'mail.user',
    section: 'Mail',
    label: 'Sign in as',
    help: 'The name to sign in with at your mail server. Empty uses the address.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'mail.imap',
    section: 'Mail',
    label: 'Incoming server',
    help: 'The IMAP server that receives your mail, such as imap.example.com:993.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'mail.smtp',
    section: 'Mail',
    label: 'Outgoing server',
    help: 'The SMTP server that sends your mail, such as smtp.example.com:465.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'mail.trust',
    section: 'Mail',
    label: 'Server that checks senders',
    help: 'The server whose word quail takes on who sent a mail. quail mail setup finds it.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'ui.fullscreen',
    section: 'Interface',
    label: 'Fullscreen',
    help: 'Draw in the terminal’s alternate screen with a scrollable transcript.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'ui.mouse',
    section: 'Interface',
    label: 'Mouse wheel scrolling',
    help: 'The mouse wheel scrolls the transcript in fullscreen (hold Option or Shift to select text).',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'ui.notify',
    section: 'Interface',
    label: 'Notify when a long turn ends',
    help: 'Ring the bell and update the terminal title when a long turn finishes.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'ui.preserveScrollback',
    section: 'Interface',
    label: 'Keep scrollback on resize (inline)',
    help: "Inline mode only: a resize clears the screen but keeps what the terminal held before quail. Off wipes the scrollback too, so the transcript isn't repeated.",
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'ui.notifyAfter',
    section: 'Interface',
    label: 'Notify after (seconds)',
    help: 'Turns shorter than this do not notify. 0 notifies every time.',
    kind: 'number',
    ...limits('ui.notifyAfter'),
    integer: true,
    applies: 'restart',
  },
  {
    key: 'ui.notifyStyle',
    section: 'Interface',
    label: 'Notification style',
    help: 'bell rings the terminal, system posts a notification, both does each.',
    kind: 'choice',
    choices: ['bell', 'system', 'both'],
    applies: 'restart',
  },
  {
    key: 'ui.links',
    section: 'Interface',
    label: 'Clickable links',
    help: 'Make links in answers clickable: auto detects the terminal, on and off force it.',
    kind: 'choice',
    choices: ['auto', 'on', 'off'],
    applies: 'restart',
  },
  {
    key: 'ui.background',
    section: 'Interface',
    label: 'Terminal background',
    help: 'Whether quail picks colors for a dark or a light terminal.',
    kind: 'choice',
    choices: ['auto', 'dark', 'light'],
    applies: 'restart',
  },
  {
    key: 'voice.speak',
    section: 'Voice',
    label: 'Read answers aloud',
    help: 'In the terminal, speak each answer with the Caramel-2 voice or macOS say (see Speech engine). The app and quail web read answers aloud on your device instead.',
    kind: 'bool',
    applies: 'now',
  },
  {
    key: 'voice.engine',
    section: 'Voice',
    label: 'Speech engine',
    help: 'caramel makes a natural voice on this machine from the Caramel-2 model (macOS say stands in until it is set up). say always uses macOS say.',
    kind: 'choice',
    choices: ['caramel', 'say'],
    applies: 'restart',
  },
  {
    key: 'voice.input',
    section: 'Voice',
    label: 'Voice input (ctrl+t)',
    help: 'Press ctrl+t in the prompt to dictate with whisper.cpp.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'voice.name',
    section: 'Voice',
    label: 'Voice name',
    help: 'With caramel, a Caramel-2 voice: caramel-2-female or caramel-2-male. With say, a macOS voice such as Samantha; empty or a Caramel-2 name uses the system voice.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'voice.tone',
    section: 'Voice',
    label: 'Delivery tone',
    help: 'With caramel, how the voice delivers: normal, thinking, happy, excited, serious or shout.',
    kind: 'choice',
    choices: ['normal', 'thinking', 'happy', 'excited', 'serious', 'shout'],
    applies: 'restart',
  },
  {
    key: 'voice.bestOf',
    section: 'Voice',
    label: 'Takes to pick from',
    help: 'With caramel, how many takes to make and keep the cleanest of, from 1 to 4. 1 is one take, about twice as fast.',
    kind: 'number',
    min: 1,
    max: 4,
    integer: true,
    applies: 'restart',
  },
  {
    key: 'voice.rate',
    section: 'Voice',
    label: 'Speaking rate',
    help: 'With say, words per minute, such as 180; below 50 uses the system rate.',
    kind: 'number',
    min: 0,
    max: 500,
    applies: 'restart',
  },
  {
    key: 'voice.ttsModel',
    section: 'Voice',
    label: 'Caramel-2 repo folder',
    help: 'The caramel-2 folder (the repo with caramel.py and weights/). Empty looks for it in the voice folder of the data directory.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'userName',
    section: 'You',
    label: 'Your name',
    help: 'How the assistant addresses you.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'memory.capture',
    section: 'You',
    label: 'Remember things about you',
    help: 'auto saves facts from your conversations as you talk (/memory undo takes them back), ask offers them when a chat ends, off saves only what you ask for.',
    kind: 'choice',
    choices: ['auto', 'ask', 'off'],
    applies: 'now',
  },
  {
    key: 'assistantName',
    section: 'You',
    label: 'Assistant name',
    help: 'The name the assistant uses for itself.',
    kind: 'text',
    applies: 'restart',
  },
  {
    key: 'location',
    section: 'You',
    label: 'Your location',
    help: 'The town or address you are in, for the weather, places near you, directions and quail today. If empty, quail goes by your IP address (on quail web it asks you), and quail today skips the weather.',
    kind: 'text',
    applies: 'now',
  },
  {
    key: 'warmup',
    section: 'Housekeeping',
    label: 'Load the model at startup',
    help: 'Load the model in the background when quail starts, so the first answer is quicker.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'startOllama',
    section: 'Housekeeping',
    label: 'Start Ollama if it is not running',
    help: 'Start ollama serve when an Ollama model (a bare name like qwen3.5:4b) needs it.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'telemetry',
    section: 'Housekeeping',
    label: 'Local performance log',
    help: 'Record per-request timings in a local log. Nothing leaves this machine.',
    kind: 'bool',
    applies: 'restart',
  },
  {
    key: 'telemetryDays',
    section: 'Housekeeping',
    label: 'Keep the log (days, 0 = forever)',
    help: 'Performance log entries older than this are deleted.',
    kind: 'number',
    ...limits('telemetryDays'),
    integer: true,
    applies: 'restart',
  },
  {
    key: 'checkpointDays',
    section: 'Housekeeping',
    label: 'Keep checkpoints (days, 0 = forever)',
    help: 'Checkpoints of projects untouched for this long are deleted.',
    kind: 'number',
    ...limits('checkpointDays'),
    integer: true,
    applies: 'restart',
  },
];

/** The value of a field in `config`, read by its dotted key path. */
export function fieldValue(config: Config, field: ConfigField): TomlScalar {
  const { table, name } = splitKey(field.key);
  const scope = table === undefined ? config : config[table as keyof Config];
  return (scope as unknown as Record<string, TomlScalar>)[name];
}

/**
 * The value for what the user typed, or an error sentence to show. The typed text is trimmed, and then it is held
 * to the same rules saveField applies.
 */
export function parseFieldInput(
  field: ConfigField,
  input: string,
): { ok: true; value: TomlScalar } | { ok: false; error: string } {
  const value = typedValue(field, input.trim());
  const error = validateValue(field, value);
  return error ? { ok: false, error } : { ok: true, value };
}

/** The next value when the user presses enter or space, or ←/→, on a bool or choice field. Other kinds are returned as they are. */
export function cycleField(field: ConfigField, current: string | boolean, dir: 1 | -1 = 1): TomlScalar {
  if (field.kind === 'bool') return !current;
  if (field.kind !== 'choice' || !field.choices) return current;
  const choices = field.choices;
  const at = choices.indexOf(String(current));
  if (at < 0) return choices[0];
  return choices[(at + dir + choices.length) % choices.length];
}

/**
 * Write the value to the config file at `path`, and for a setting that applies now, set it on `config` in place. The
 * value is checked first, and a value that can't be saved throws with nothing written and `config` unchanged. Returns
 * what else the save changes, as a sentence for each saved setting that can't be used with the new value.
 */
export function saveField(path: string, config: Config, field: ConfigField, value: TomlScalar): string | undefined {
  const { table, name } = splitKey(field.key);
  const error = validateValue(field, value) ?? droppedAtStart(path, table, name, value);
  if (error) throw new Error(error);
  const note = outOfUseNote(putOutOfUse(path, table, name, value), value);
  saveConfigValue(path, table, name, value);
  // A restart setting stays as it was in memory: some are read mid-session (tools.surface, think), and changing them
  // there would change the cached prompt prefix of the running session.
  if (field.applies !== 'now') return note;
  const scope = table === undefined ? config : config[table as keyof Config];
  (scope as unknown as Record<string, TomlScalar>)[name] = value;
  return note;
}

/** A sentence for each saved setting that can't be used with a field's `value`; undefined for none. */
export function outOfUseNote(unused: Unused[], value: TomlScalar): string | undefined {
  const sentences = unused.map((u) => {
    const label = CONFIG_FIELDS.find((f) => f.key === u.key)?.label.toLowerCase() ?? u.key;
    return `The saved ${label}, ${JSON.stringify(u.value)}, can't be used with ${value}: quail will use ${u.instead}.`;
  });
  return sentences.join(' ') || undefined;
}

/** Splits a dotted key at its first dot: 'ui.mouse' is ['ui', 'mouse'], 'maxSteps' has no table. */
export function splitKey(key: string): { table: string | undefined; name: string } {
  const dot = key.indexOf('.');
  if (dot < 0) return { table: undefined, name: key };
  return { table: key.slice(0, dot), name: key.slice(dot + 1) };
}

/** The value the typed text stands for. Text that doesn't fit the kind comes back as a value validation rejects. */
function typedValue(field: ConfigField, text: string): TomlScalar {
  if (field.kind === 'bool') return parseBool(text) ?? text;
  if (field.kind === 'number') return text === '' ? Number.NaN : Number(text);
  return text;
}

function parseBool(text: string): boolean | undefined {
  const word = text.toLowerCase();
  if (['true', 'on', 'yes'].includes(word)) return true;
  if (['false', 'off', 'no'].includes(word)) return false;
  return undefined;
}

/** The sentence to show when `value` doesn't fit `field`, or undefined when it does. */
function validateValue(field: ConfigField, value: TomlScalar): string | undefined {
  switch (field.kind) {
    case 'bool':
      return typeof value === 'boolean' ? undefined : 'Use on or off.';
    case 'choice':
      return typeof value === 'string' && field.choices?.includes(value)
        ? undefined
        : `Use one of: ${field.choices?.join(', ')}.`;
    case 'number':
      return numberError(field, value);
    case 'text':
      return textError(field, value);
  }
}

function numberError(field: ConfigField, value: TomlScalar): string | undefined {
  const outside =
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (field.integer === true && !Number.isInteger(value)) ||
    (field.min !== undefined && value < field.min) ||
    (field.max !== undefined && value > field.max);
  if (!outside) return undefined;
  const whole = field.integer ? 'whole number' : 'number';
  if (field.min === undefined || field.max === undefined) return `Use a ${whole}.`;
  return `Use a ${whole} from ${field.min} to ${field.max}.`;
}

/** The model settings that may be empty: another model then does that work. */
const MAY_NAME_NO_MODEL = ['models.agent', 'models.assistant'];

function textError(field: ConfigField, value: TomlScalar): string | undefined {
  if (typeof value !== 'string') return 'Use text.';
  if (field.key.startsWith('models.') && !MAY_NAME_NO_MODEL.includes(field.key) && value.trim() === '')
    return 'Name a model, such as local/ornith-35b-gguf.';
  if (field.key.startsWith('models.') && /\s/.test(value.trim()))
    return 'A model name has no spaces. Use one from /model, such as local/ornith-35b-gguf.';
  if (field.key === 'local.models' && value.trim() === '') return 'Name the folder of GGUF models, such as ~/models.';
  if (field.key === 'images.model' && value.trim() === '')
    return 'Name the folder of the picture model, such as ~/models-image/qwen-image-2.1-omni.';
  if (field.key === 'images.server' && value.trim() === '')
    return 'Name the sd-server program, such as ~/models-image/stable-diffusion.cpp/app/sd-server.';
  return undefined;
}
