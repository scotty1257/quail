import type { AgentEvent, ApprovalAnswer } from '../../src/agent/events';
import { OPTIONS } from '../../src/cli/args';
import { COMMANDS, SESSION_COMMANDS } from '../../src/cli/commands';
import { DEFAULTS, MODES } from '../../src/config';
import { CONFIG_FIELDS } from '../../src/config/fields';
import { toolsFor } from '../../src/modes';
import { SLASH_COMMANDS } from '../../src/ui/slash';

/**
 * The parity inventory: every user-facing capability quail has, generated from the code. The Mac app must cover each
 * one or say why it doesn't, so the list has to come from the code rather than from memory. See the test that
 * compares this output with docs/parity/inventory.json.
 */

export const KINDS = ['slash', 'alias', 'cli', 'session-command', 'flag', 'event', 'answer', 'tool', 'config'] as const;
export type Kind = (typeof KINDS)[number];

export const CLASSIFICATIONS = ['native', 'engine-only', 'terminal-only', 'not-yet-mapped'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

/** Where the browser stands on an id: it does it, it is the engine's, or it can't and says why. */
export const WEB_STATUSES = ['native', 'engine-only', 'not-in-browser'] as const;
export type WebStatus = (typeof WEB_STATUSES)[number];

export interface WebMapping {
  status: WebStatus;
  /** For native: the place in the web app. */
  destination?: string;
  /** For native: the test that covers it. */
  test?: string;
  /** For not-in-browser: why, in one line; docs/web/browser-contract.md says what to do instead. */
  reason?: string;
}

export interface Entry {
  id: string;
  kind: Kind;
  label: string;
  classification: Classification;
  destination: string;
  scenario: string;
  test: string;
  /** The browser's side of parity (quail web). */
  web: WebMapping;
}

/**
 * The AgentEvent `type` strings. `satisfies` checks each one exists; the check below fails to compile when the union
 * gains a type this list doesn't name.
 */
export const EVENT_TYPES = [
  'thinking',
  'text',
  'assistant',
  'tool_start',
  'tool_end',
  'tool_draft',
  'reading',
  'compacting',
  'compacted',
  'escalated',
  'spent',
  'checkpoint',
  'tool_progress',
  'plan',
  'mode',
  'notice',
  'request',
] as const satisfies readonly AgentEvent['type'][];

type MissingEvent = Exclude<AgentEvent['type'], (typeof EVENT_TYPES)[number]>;
const allEventTypesListed: MissingEvent extends never ? true : never = true;
void allEventTypesListed;

/**
 * The ApprovalAnswer names: a string answer is its own name, and the object shapes are `feedback`, `edit`, `pick`
 * (the option of an ask_user question) and `picks` (the options ticked, when it takes several).
 */
export const ANSWER_NAMES = ['yes', 'always', 'project', 'no', 'feedback', 'edit', 'pick', 'picks'] as const;
type AnswerName = (typeof ANSWER_NAMES)[number];

/** The name of each ApprovalAnswer shape: a string answer itself, an object answer its one key. */
type AnswerShapeName<A> = A extends string ? A : keyof A;
type MissingAnswer = Exclude<AnswerShapeName<ApprovalAnswer>, AnswerName>;
type ExtraAnswer = Exclude<AnswerName, AnswerShapeName<ApprovalAnswer>>;
/** Fails to compile when ApprovalAnswer gains a shape this list doesn't name, or loses one it does. */
const answerNamesExact: [MissingAnswer, ExtraAnswer] extends [never, never] ? true : never = true;
void answerNamesExact;

/** Environment variables that add a web search provider: the caller unsets them so the tool lists are the defaults. */
export const WEB_SEARCH_ENV = ['TINYFISH_API_KEY', 'OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY'];

const CLASSIFICATION_OVERRIDES: Record<string, Classification> = {
  'flag:--inline': 'terminal-only',
};

const DECISION_TEST = 'macos/QuailApp/Tests/QuailTests/DecisionTextTests.swift';
const WINDOW_TEST = 'macos/QuailApp/Tests/QuailTests/WindowTargetTests.swift';
const HOST_TEST = 'test/desktop-host.test.ts';
const APPROVAL_CARD = 'Approval card above the message box (DecisionBar)';
const LAUNCHER_MODE = 'Mode picker in a new window; one window per folder and mode';

/** What the Mac app does itself: where it is in the app, and the test that covers it. */
const NATIVE: Record<string, { destination: string; test: string }> = {
  'answer:yes': { destination: `${APPROVAL_CARD}: Allow once (⌘Return)`, test: DECISION_TEST },
  'answer:no': { destination: `${APPROVAL_CARD}: Decline (Escape)`, test: DECISION_TEST },
  'answer:always': { destination: `${APPROVAL_CARD}: Allow for this session`, test: DECISION_TEST },
  'answer:project': { destination: `${APPROVAL_CARD}: Always allow in this project`, test: DECISION_TEST },
  'answer:edit': { destination: `${APPROVAL_CARD}: Edit command…, then Run edited command`, test: DECISION_TEST },
  'answer:feedback': { destination: `${APPROVAL_CARD}: Decline with feedback…`, test: DECISION_TEST },
  'slash:/auto': { destination: 'Auto switch under the message box; Conversation ▸ Auto Mode', test: HOST_TEST },
  'session-command:code': { destination: LAUNCHER_MODE, test: WINDOW_TEST },
  'session-command:chat': { destination: LAUNCHER_MODE, test: WINDOW_TEST },
  'session-command:ask': { destination: LAUNCHER_MODE, test: WINDOW_TEST },
  'flag:--continue': { destination: 'Continue on a recent folder in the launcher', test: WINDOW_TEST },
  'slash:/config': { destination: 'Quail ▸ Settings… (⌘,) shows config.toml and opens it', test: WINDOW_TEST },
  'slash:/compact': {
    destination: 'Summarize now in the menu of the ring by Send; /compact does it too',
    test: 'test/web-contextmenu-page.test.ts',
  },
  'slash:/context': {
    destination: 'The ring by Send opens where the context goes; /context opens it too',
    test: 'test/web-contextmenu.test.ts',
  },
  'slash:/tune': {
    destination: "/tune opens a dialog with the model's values, a field for each, and Reload model",
    test: 'test/web-tune.test.ts',
  },
  'slash:/unload': {
    destination: 'Unload beside the loaded model in the model list, or /unload',
    test: 'test/web-unload.test.ts',
  },
  'slash:/image': {
    destination: '/image draws your words in the conversation, which stays free meanwhile',
    test: 'test/slash-image.test.ts',
  },
  'slash:/diff': {
    destination: 'View ▸ Changes, or /diff: the Changes pane; /diff turn and /diff git print the patch',
    test: 'test/desktop-hub.test.ts',
  },
  'slash:/mcp': {
    destination: 'Gear ▸ Extensions: MCP servers with how each runs, on/off, add, edit, remove and Restart servers',
    test: 'test/web-extensions-mounted.test.ts',
  },
};

const T = {
  transcript: 'test/web-transcript.test.ts',
  approval: 'test/web-approval.test.ts',
  pages: 'test/web-pages.test.ts',
  work: 'test/web-work-mode.test.ts',
  commands: 'test/web-contract.test.ts',
  connection: 'test/web-connection.test.ts',
  server: 'test/web-server.test.ts',
  models: 'test/web-modelpicker.test.ts',
  modelSwitch: 'test/web-modelpicker-session.test.ts',
  revise: 'test/web-revise-view.test.ts',
};

const COMPOSER = 'Type it in the composer; the hub runs it and shows its output';
const native = (destination: string, test: string): WebMapping => ({ status: 'native', destination, test });
const notInBrowser = (reason: string): WebMapping => ({ status: 'not-in-browser', reason });
const ENGINE: WebMapping = { status: 'engine-only' };

const LOCAL_SERVER = 'Runs or tunes the local llama-server on the Mac; the cloud engine uses a remote model.';
const BENCH = 'Measures local models from the command line; nothing to measure from a browser.';
const MAC_TOOL = 'A macOS tool; the cloud engine runs on Linux.';
const DRAWN_HERE = 'Pictures are drawn on the Mac; the cloud engine makes them through OpenRouter.';
const TERMINAL_LOOK = 'How the terminal draws quail; the browser has its own look.';
const SCRIPTING = 'For scripts and pipes: stdout and exit codes reach a shell, not a page.';
const SCHEDULES = 'launchd starts them on the Mac; the cloud engine runs in a container that has none.';
const MAIL_ACCOUNT = 'The account and its password stay on the Mac whose assistant reads the mail, never on a server.';
const KEEPER = 'It looks after the calendar, mail and messages of the Mac it runs on; a server has none of them.';
const ASSISTANT =
  'What quail does by itself is done on the Mac it runs on, and allowed there: a server does none of it for you.';
const PROVIDER_KEY = 'Model keys on the cloud engine are server secrets, set by whoever runs it, never from a page.';

/**
 * The browser's mapping for ids that are not simply "the composer runs it" (slash commands), "the engine does it"
 * (tools) or "the Settings page shows it" (config keys). Every not-in-browser id here is listed in
 * docs/web/browser-contract.md.
 */
const WEB: Record<string, WebMapping> = {
  'slash:/auto': native('Auto switch in the status line', T.transcript),
  'slash:/sessions': native('Conversations page', T.pages),
  'slash:/resume': native('Conversations page: open one to resume it', T.pages),
  'slash:/settings': native('Settings page (the command opens it)', T.pages),
  'slash:/memory': native('Memory page, and /memory in the composer', T.pages),
  'slash:/mcp': native(
    'Gear ▸ Extensions lists the MCP servers read-only (edited in the desktop app), and /mcp in the composer',
    'test/web-extensions-view.test.ts',
  ),
  'slash:/doctor': native('Health page, and /doctor in the composer', T.pages),
  'answer:pick': native(
    'Question card where the approval card is drawn: one button per option',
    'test/web-question.test.ts',
  ),
  'answer:picks': native('Question card: a checkbox per option, then Send', 'test/web-question.test.ts'),
  'slash:/compact': native(
    'Summarize now in the menu of the ring by Send, or /compact',
    'test/web-contextmenu-page.test.ts',
  ),
  'slash:/context': native(
    'The ring by Send, or /context: a menu of where the context goes',
    'test/web-contextmenu.test.ts',
  ),
  'slash:/tune': native(
    "/tune opens a dialog with the model's values; those it loads with are only shown, and set in the desktop app",
    'test/web-tune.test.ts',
  ),
  'slash:/diff': native(
    'The Changes button in the corner, or /diff: the Changes pane; /diff turn and /diff git print the patch',
    'test/desktop-hub.test.ts',
  ),
  'slash:/model': native("The model picker: the status line's model button, or /model for a plain list", T.modelSwitch),
  'slash:/output': native("/output shows the last tool's full output under the transcript", T.commands),
  'slash:/exit': native('/exit leaves the conversation for the home page', T.commands),
  'slash:/say': native(
    '/say in the composer, or Read answers aloud on this device in Settings ▸ Voice',
    'test/web-say.test.ts',
  ),
  'slash:/connect': notInBrowser(PROVIDER_KEY),
  'slash:/schedule': notInBrowser(SCHEDULES),
  'slash:/assistant': native(
    'Assistant page: what waits, what goes out and what quail did, each with Undo; /assistant opens it',
    'test/web-assistant.test.ts',
  ),
  'slash:/tell-me-when': notInBrowser(ASSISTANT),
  'slash:/unload': notInBrowser(LOCAL_SERVER),
  'slash:/image': notInBrowser(DRAWN_HERE),
  'slash:/edit': native(
    'Edit under each of your messages puts it back in the composer; Enter sends it in place of the old one',
    T.revise,
  ),
  'slash:/fork': native(
    'Fork under each answer, or /fork in the composer: the page goes on in the copy',
    'test/web-fork.test.ts',
  ),
  'cli:bench': notInBrowser(BENCH),
  'cli:eval': notInBrowser(BENCH),
  'cli:pull': notInBrowser(LOCAL_SERVER),
  'cli:profile': notInBrowser(LOCAL_SERVER),
  'cli:setup': notInBrowser(PROVIDER_KEY),
  'cli:shell-init': notInBrowser('Installs a widget in your shell prompt, which a page does not own.'),
  'cli:cmd': notInBrowser('Suggests a command for your shell prompt; the ?? widget from shell-init calls it.'),
  'cli:schedule': notInBrowser(SCHEDULES),
  'cli:mail': notInBrowser(MAIL_ACCOUNT),
  'cli:keep': notInBrowser(KEEPER),
  'cli:assistant': notInBrowser(ASSISTANT),
  'cli:serve': notInBrowser("A local HTTP API for scripts on the Mac; quail web is the browser's server."),
  'cli:web': native('It is the server the browser talks to', T.server),
  'cli:remote': native('The Mac side of a device link; the browser approves it at /approve', T.pages),
  'cli:config': native('Settings page', T.pages),
  'cli:settings': native('Settings page', T.pages),
  'cli:doctor': native('Health page', T.pages),
  'cli:stats': native('Health page: the last 7 days', T.pages),
  'cli:sessions': native('Conversations page', T.pages),
  'cli:memory': native('Memory page', T.pages),
  'cli:memories': native('Memory page', T.pages),
  'cli:models': native('The model picker lists the models the engine can use, with lab, place and price', T.models),
  'cli:help': native('/help, and the command list / opens in the composer', T.commands),
  'cli:trust': native('/trust in the composer', T.commands),
  'session-command:code': native('Home: Code', T.pages),
  'session-command:work': native('Home: Work', T.work),
  'session-command:chat': native('Home: Chat', T.pages),
  'session-command:ask': native('Home: Ask', T.pages),
  'session-command:today': native("Home: Today's briefing", T.commands),
  'flag:--auto': native('Auto switch in the status line', T.transcript),
  'flag:--plan': native('/plan in the composer', T.commands),
  'flag:--model': native('Home: the Model picker in the composer, before Mode', T.modelSwitch),
  'flag:--think': native('/think in the composer', T.commands),
  'flag:--no-think': native('/think in the composer', T.commands),
  'flag:--continue': native('Sidebar: Recent, and the Conversations page', T.pages),
  'flag:--resume': native('Conversations page', T.pages),
  'flag:--allow': native('/permissions in the composer', T.commands),
  'flag:--deny': native('/permissions in the composer', T.commands),
  'flag:--help': native('/help in the composer', T.commands),
  'flag:--version': native('Health page: the checks name the version', T.pages),
  'flag:--days': native('Health page: the last 7 days', T.pages),
  'flag:--port': ENGINE,
  'flag:--host': ENGINE,
  'flag:--origin': ENGINE,
  'flag:--token': ENGINE,
  'flag:--print': notInBrowser(SCRIPTING),
  'flag:--output-format': notInBrowser(SCRIPTING),
  'flag:--inline': notInBrowser("Prints into the terminal's scrollback; the page draws its own transcript."),
  'flag:--worktree': notInBrowser(
    'Each project on the server is its own clone, so there is no checkout of yours to keep apart from.',
  ),
  'flag:--suite': notInBrowser(BENCH),
  'flag:--runs': notInBrowser(BENCH),
  'flag:--models': notInBrowser(BENCH),
  'flag:--suggest': notInBrowser(BENCH),
  'flag:--label': notInBrowser(BENCH),
  'flag:--fixtures': notInBrowser(BENCH),
  'flag:--reasoning': notInBrowser(BENCH),
  'flag:--tasks': notInBrowser(BENCH),
  'flag:--record': notInBrowser(BENCH),
  'flag:--metric': notInBrowser(BENCH),
  'flag:--depths': notInBrowser(BENCH),
  'flag:--out': notInBrowser(BENCH),
  'flag:--raw': notInBrowser('Prints the bare command for the shell widget (quail cmd).'),
  'flag:--vision': notInBrowser(LOCAL_SERVER),
  'flag:--refresh': native(
    "The model picker asks the engine for its list again each time it opens; the engine's catalogue cache still applies",
    T.models,
  ),
  'flag:--remove': notInBrowser(PROVIDER_KEY),
  'flag:--send': notInBrowser(MAIL_ACCOUNT),
  'flag:--from-now-on': notInBrowser(ASSISTANT),
  'flag:--for-good': notInBrowser(ASSISTANT),
  'flag:--anyone': notInBrowser(ASSISTANT),
  'flag:--never': notInBrowser(ASSISTANT),
  'flag:--url': notInBrowser(LOCAL_SERVER),
  'flag:--id': notInBrowser(LOCAL_SERVER),
  'flag:--ctx': notInBrowser(LOCAL_SERVER),
  'flag:--kv': notInBrowser(LOCAL_SERVER),
  'flag:--parallel': notInBrowser(LOCAL_SERVER),
  'flag:--keep-alive': notInBrowser(LOCAL_SERVER),
  'flag:--no-draft': notInBrowser(LOCAL_SERVER),
  'event:checkpoint': ENGINE,
  'event:request': native('Context use in the status line', T.connection),
  'event:assistant': native(
    'The transcript, and the stats line under each finished turn that opens to a row per request',
    T.transcript,
  ),
  'event:mode': native('Auto and plan in the status line', T.transcript),
  'tool:chat:screen': notInBrowser(MAC_TOOL),
  'tool:code:screen': notInBrowser(MAC_TOOL),
  'tool:chat:reminders': notInBrowser(MAC_TOOL),
  'config:local.models': notInBrowser(LOCAL_SERVER),
  'config:local.port': notInBrowser(LOCAL_SERVER),
  'config:local.start': notInBrowser(LOCAL_SERVER),
  'config:images.local': notInBrowser(DRAWN_HERE),
  'config:images.model': notInBrowser(DRAWN_HERE),
  'config:images.server': notInBrowser(DRAWN_HERE),
  'config:warmup': notInBrowser(LOCAL_SERVER),
  'config:startOllama': notInBrowser(LOCAL_SERVER),
  'config:sandbox': notInBrowser('The macOS sandbox (sandbox-exec); the cloud engine is its own container.'),
  'config:voice.input': notInBrowser("Voice input uses the Mac's microphone and speech recognition."),
  'config:voice.speak': notInBrowser('Reads answers aloud with macOS say.'),
  'config:voice.name': notInBrowser('A macOS say voice.'),
  'config:voice.rate': notInBrowser('The macOS say speaking rate.'),
  'config:ui.background': notInBrowser(TERMINAL_LOOK),
  'config:ui.fullscreen': notInBrowser(TERMINAL_LOOK),
  'config:ui.mouse': notInBrowser(TERMINAL_LOOK),
  'config:ui.preserveScrollback': notInBrowser(TERMINAL_LOOK),
  'config:ui.links': notInBrowser(TERMINAL_LOOK),
  'config:ui.notifyStyle': notInBrowser('How the terminal signals a finished turn (title or bell).'),
};

/** The browser's mapping for an id: the table above, else the rule for its kind. */
function webMapping(id: string, kind: Kind): WebMapping {
  if (WEB[id]) return WEB[id];
  switch (kind) {
    case 'slash':
      return native(COMPOSER, T.commands);
    case 'alias':
      return native(`${COMPOSER} (an alias)`, T.commands);
    case 'answer':
      return native('Approval card in the transcript', T.approval);
    case 'event':
      return native('The transcript', T.transcript);
    case 'tool':
      return ENGINE;
    case 'config':
      return native('Settings page, generated from config.fields', T.pages);
    default:
      return { status: 'native', destination: '', test: '' };
  }
}

/**
 * Runs `build` as a macOS run, since the reminders tool is darwin-only and the inventory must be the same on Linux CI.
 * The web search keys are the caller's to unset (vi.stubEnv in the test).
 */
function asMac<T>(build: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    return build();
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
}

function entry(id: string, kind: Kind, label: string, classification: Classification = 'not-yet-mapped'): Entry {
  const native = NATIVE[id];
  return {
    id,
    kind,
    label,
    classification: native ? 'native' : (CLASSIFICATION_OVERRIDES[id] ?? classification),
    destination: native?.destination ?? '',
    scenario: '',
    test: native?.test ?? '',
    web: webMapping(id, kind),
  };
}

function slashEntries(): Entry[] {
  return SLASH_COMMANDS.flatMap((c) => [
    entry(`slash:${c.name}`, 'slash', c.help),
    ...(c.aliases ?? []).map((a) => entry(`alias:${a}`, 'alias', `alias of ${c.name}`)),
  ]);
}

function toolEntries(): Entry[] {
  return MODES.flatMap((mode) => toolsFor(mode, DEFAULTS).map((t) => entry(`tool:${mode}:${t.name}`, 'tool', t.name)));
}

function sortById(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every entry, sorted by id. Pure apart from reading the code: no timestamps, no paths. */
export function buildInventory(): Entry[] {
  const tools = asMac(toolEntries);
  return sortById([
    ...slashEntries(),
    ...Object.keys(COMMANDS).map((name) => entry(`cli:${name}`, 'cli', name)),
    ...SESSION_COMMANDS.map((name) => entry(`session-command:${name}`, 'session-command', name)),
    ...Object.keys(OPTIONS).map((name) => entry(`flag:--${name}`, 'flag', `--${name}`)),
    ...EVENT_TYPES.map((t) => entry(`event:${t}`, 'event', t, 'engine-only')),
    ...ANSWER_NAMES.map((n) => entry(`answer:${n}`, 'answer', n, 'engine-only')),
    ...tools,
    ...CONFIG_FIELDS.map((f) => entry(`config:${f.key}`, 'config', f.key)),
  ]);
}

const CLASSIFICATION_MEANING: Record<Classification, string> = {
  native: 'The Mac app does this.',
  'engine-only': 'Part of the engine the Mac app reuses; nothing to show as a separate feature.',
  'terminal-only': 'Only meaningful in the terminal, so the Mac app leaves it out.',
  'not-yet-mapped': 'Nothing decided yet; the Mac app must cover it or say why not.',
};

/** A label as a table cell: `|` would end the cell early. */
const cell = (s: string) => s.replace(/\|/g, '\\|');

/** The committed Markdown view of the inventory. Generated, so the output must not depend on anything but the entries. */
export function renderMarkdown(entries: Entry[]): string {
  const lines = [
    '# Parity inventory',
    '',
    'Generated by `npm run parity` from the code. Do not edit by hand: `npm test` fails when this file and the code',
    'disagree.',
    '',
    'Every user-facing command, flag, agent event, approval answer, mode tool and setting quail has, so the native Mac',
    'app can be checked against the whole list. Mode tool lists are built with the default config on macOS and no web',
    'search keys set, so they show the default tools.',
    '',
    'Classifications:',
    '',
    ...CLASSIFICATIONS.map((c) => `- \`${c}\`: ${CLASSIFICATION_MEANING[c]}`),
    '',
  ];
  for (const classification of CLASSIFICATIONS) {
    const rows = entries.filter((e) => e.classification === classification);
    lines.push(`## ${classification}`, '');
    if (rows.length === 0) {
      lines.push('_None._', '');
      continue;
    }
    lines.push('| ID | Kind | Label | Destination |', '| --- | --- | --- | --- |');
    for (const e of rows) lines.push(`| ${cell(e.id)} | ${e.kind} | ${cell(e.label)} | ${cell(e.destination)} |`);
    lines.push('');
  }
  lines.push(
    '# In the browser',
    '',
    'The same list for `quail web`. `native` names the place in the web app, `engine-only` is the engine the page',
    'talks to, and every `not-in-browser` id is explained in docs/web/browser-contract.md.',
    '',
  );
  for (const status of WEB_STATUSES) {
    const rows = entries.filter((e) => e.web.status === status);
    lines.push(`## web: ${status}`, '');
    if (rows.length === 0) {
      lines.push('_None._', '');
      continue;
    }
    lines.push('| ID | Kind | Where, or why not |', '| --- | --- | --- |');
    for (const e of rows)
      lines.push(`| ${cell(e.id)} | ${e.kind} | ${cell(e.web.destination ?? e.web.reason ?? '')} |`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
