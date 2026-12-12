import type { AgentEvent, ApprovalAnswer } from '../../src/agent/events';
import { OPTIONS } from '../../src/cli/args';
import { COMMANDS, SESSION_COMMANDS } from '../../src/cli/commands';
import { DEFAULTS, type Mode } from '../../src/config';
import { CONFIG_FIELDS } from '../../src/configfields';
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

export interface Entry {
  id: string;
  kind: Kind;
  label: string;
  classification: Classification;
  destination: string;
  scenario: string;
  test: string;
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
  'compacting',
  'compacted',
  'escalated',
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

/** The ApprovalAnswer names: a string answer is its own name, and the two object shapes are `feedback` and `edit`. */
export const ANSWER_NAMES = ['yes', 'always', 'project', 'no', 'feedback', 'edit'] as const;
type AnswerName = (typeof ANSWER_NAMES)[number];

/** The name of each ApprovalAnswer shape: a string answer itself, an object answer its one key. */
type AnswerShapeName<A> = A extends string ? A : keyof A;
type MissingAnswer = Exclude<AnswerShapeName<ApprovalAnswer>, AnswerName>;
type ExtraAnswer = Exclude<AnswerName, AnswerShapeName<ApprovalAnswer>>;
/** Fails to compile when ApprovalAnswer gains a shape this list doesn't name, or loses one it does. */
const answerNamesExact: [MissingAnswer, ExtraAnswer] extends [never, never] ? true : never = true;
void answerNamesExact;

/** Modes whose tool lists the inventory records. */
const MODES: Mode[] = ['code', 'chat', 'ask'];

/** Environment variables that add a web search provider: the caller unsets them so the tool lists are the defaults. */
export const WEB_SEARCH_ENV = ['OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY'];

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
};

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
  return `${lines.join('\n')}\n`;
}
