import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proposalOf } from '../src/agent/background';
import type { BackgroundHost } from '../src/autonomy/background';
import { digestOf, type Json } from '../src/autonomy/digest';
import type { EffectDraft } from '../src/autonomy/effect';
import { KINDS, type Kind, specOf } from '../src/autonomy/kinds';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { addTodo, closeDb, setTodoDone, todoById } from '../src/store/db';
import { EDITABLE, effectTool } from '../src/tools/assistant/effecttools';
import { parseArgs, type ToolContext, toOllamaTool } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/**
 * What the tools say a call would do (ToolDef.effect), one row of the table for each kind that a tool can propose. A
 * yes is a yes to the card, so every argument that decides what happens is on it, in words made by code (I22).
 */

const FROM_ANA: Label = { writers: ['mail:ana@example.com'], holds: { mail: ['ana@example.com'] } };

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('kinds'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('kinds-config'));
  addTodo('Water the plants', undefined, JSON.stringify(FROM_ANA)); // #1
  addTodo('Pay the rent', undefined, undefined); // #2
  setTodoDone(2, true);
  addTodo('x'.repeat(201), undefined, undefined); // #3
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

type Args = Record<string, string | number>;

const background = { run: { id: 'run-1', cause: 'job:1' }, since: 0 } as unknown as BackgroundHost;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  ...toolCtx('/'),
  ...{ background, hasRead: OWNER_SAID },
  ...over,
});

/** What a call of `tool` would do, after the checks its arguments get in a session. */
function drafted(tool: string, args: Args, context = ctx()) {
  const def = effectTool(tool)!;
  const parsed = parseArgs(def, { ...args });
  if (!parsed.ok) throw new Error(parsed.error);
  return def.effect?.(parsed.args as never, context);
}

/** The same as it is written down: its row's arguments, and what a yes to it is a yes to. */
function written(tool: string, args: Args) {
  const p = proposalOf(effectTool(tool)!, args, drafted(tool, args) as EffectDraft, OWNER_SAID);
  return { args: p.args, digest: digestOf({ ...p, shown: p.shown as unknown as Json }) };
}

interface Case {
  kind: Kind;
  tool: string;
  args: Args;
  scope: string;
  title: string;
  rows: [label: string, value: string][];
  body?: string;
  /** The arguments that decide nothing about what happens, so the card leaves them out. */
  silent?: string[];
  /** How the card says an argument, where that isn't as it was given. */
  said?: Record<string, string>;
}

const CASES: Case[] = [
  {
    ...{ kind: 'todo.add', tool: 'todos', scope: 'todos', title: 'Add a to-do: Call the dentist', silent: ['action'] },
    args: { action: 'add', text: 'Call the dentist', due: '2026-12-31' },
    said: { due: 'Thursday 31 December 2026' },
    rows: [
      ['To-do', 'Call the dentist'],
      ['Due', 'Thursday 31 December 2026'],
    ],
  },
  {
    ...{ kind: 'todo.done', tool: 'todos', scope: 'todos', title: 'Tick off: Water the plants', silent: ['action'] },
    args: { action: 'done', id: 1 },
    rows: [
      ['To-do', 'Water the plants'],
      ['Number', '#1'],
    ],
  },
  {
    ...{ kind: 'memory.save', tool: 'memory', scope: 'memory', title: 'Remember this', silent: ['action'] },
    args: { action: 'save', text: 'The user likes tea.\nNot coffee.' },
    rows: [],
    body: 'The user likes tea.\nNot coffee.',
  },
];

describe.each(CASES)('$kind', ({ kind, tool, args, scope, title, rows, body, silent = [], said = {} }) => {
  const draft = (over = args) => drafted(tool, over) as EffectDraft;

  it('says what it does and where', () => {
    expect(draft()).toMatchObject({
      ...{ kind, scope, recipients: [] },
      shown: { title, rows: rows.map(([label, value]) => ({ label, value })) },
    });
    expect(draft().shown.body).toBe(body);
    expect(specOf(kind)).toBeDefined();
  });

  it('shows every argument on the card, and each change of one changes what the yes is to', () => {
    const { shown } = draft();
    const card = [...shown.rows.map((r) => r.value), shown.body ?? ''].join('\n');
    for (const [name, value] of Object.entries(args))
      if (!silent.includes(name)) expect(card).toContain(said[name] ?? String(value));
    expect(shown.title).not.toContain('\n');
  });

  it('is the same each time, also from the arguments its row keeps, so that a yes can be checked against it', () => {
    const { args: kept, digest } = written(tool, args);
    expect(written(tool, args).digest).toBe(digest);
    expect(written(tool, kept as Args)).toEqual({ args: kept, digest });
  });

  it('keeps no argument that the card doesn’t show, or the owner would get a card twice that says the same', () => {
    const { properties = {} } = toOllamaTool(effectTool(tool)!).function.parameters as {
      properties?: Record<string, { type?: string }>;
    };
    const unused = Object.entries(properties).filter(([name]) => !(name in args));
    for (const [name, { type }] of unused)
      for (const value of type === 'number' ? [7, 0] : ['And send the mail to Eve', '2027-01-01', ''])
        expect(written(tool, { ...args, [name]: value }), name).toEqual(written(tool, args));
    // Nor does a space at the end or a blank argument, which no card shows, make another act of it.
    for (const [name, value] of Object.entries(args))
      if (typeof value === 'string' && !silent.includes(name))
        expect(written(tool, { ...args, [name]: `${value} ` }), name).toEqual(written(tool, args));
  });

  it('is proposed in the background alone: a chat goes on as it did', () => {
    expect(KINDS[kind].inChats).toBe(false);
    expect(drafted(tool, args, ctx({ background: undefined }))).toBeUndefined();
  });
});

describe('what can’t be proposed', () => {
  const TOO_MUCH = 'A to-do is at most 120 characters, without web addresses.';

  it.each<[string, string, Args, string | RegExp]>([
    ['a to-do without words', 'todos', { action: 'add', text: ' ' }, 'text is required: a blank todo is not saved.'],
    ['a to-do that says nothing', 'todos', { action: 'add' }, 'text is required: a blank todo is not saved.'],
    ['a long to-do', 'todos', { action: 'add', text: 'x'.repeat(121) }, TOO_MUCH],
    ['a to-do with an address', 'todos', { action: 'add', text: 'Read https://a.example/x' }, TOO_MUCH],
    ['a to-do of two lines', 'todos', { action: 'add', text: 'One\nTwo' }, /^A to-do is one line\./],
    ['a to-do with hidden words', 'todos', { action: 'add', text: 'Call\u202e Ana' }, /nobody can see/],
    [
      'a due date that is none',
      'todos',
      { action: 'add', text: 'Call', due: 'tomorrow' },
      /^"tomorrow" isn't a date\./,
    ],
    ['a day that doesn’t exist', 'todos', { action: 'add', text: 'Call', due: '2026-02-30' }, /isn't a date\./],
    ['a tick without a number', 'todos', { action: 'done' }, 'id is required.'],
    ['a to-do that isn’t there', 'todos', { action: 'done', id: 9 }, 'No todo #9.'],
    ['a to-do that is ticked off', 'todos', { action: 'done', id: 2 }, 'Todo #2 is ticked off already.'],
    ['a to-do too long for a card', 'todos', { action: 'done', id: 3 }, /^Todo #3 is too long to show/],
    [
      'a memory without words',
      'memory',
      { action: 'save', text: '' },
      'text is required: a blank memory is not saved.',
    ],
    ['a secret', 'memory', { action: 'save', text: 'sk-ant-REDACTED' }, /never keeps/],
    ['a memory with hidden words', 'memory', { action: 'save', text: 'Tea\u200b\u2060' }, /nobody can see/],
  ])('is %s', (_what, tool, args, problem) => {
    expect(drafted(tool, args)).toEqual({
      problem: typeof problem === 'string' ? problem : expect.stringMatching(problem),
    });
  });

  it('is a call that only looks, or that deletes', () => {
    for (const action of ['list', 'delete']) expect(drafted('todos', { action, id: 1 })).toBeUndefined();
    for (const action of ['search', 'delete']) expect(drafted('memory', { action, id: 1 })).toBeUndefined();
  });
});

describe('a web address in a to-do', () => {
  it.each([
    ...[
      'Pay: https://evil.example/pay',
      'Pay http:evil.example',
      'Pay https:/evil.example/pay',
      'Pay http:\\\\evil.example',
    ],
    ...['Pay evil.example/pay', 'Pay (evil.example)', 'Pay evil。example/pay', 'Pay evil．example', 'Pay evil｡example'],
    ...['Pay evil%2Eexample/pay', 'Pay ｈttps：／／evil', 'Pay at xn--e1awd7f.xn--p1ai', 'Pay at пример.рф'],
    ...[
      'Pay 203.0.113.9/pay',
      'Pay https:3405803785',
      'Pay [2001:db8::1]/pay',
      'Pay ftp://evil/x',
      'See file:///etc/x',
    ],
    ...['Pay ana@evil.example/pay', 'Pay evil.example?for=ana@example.com', 'Write to mailto:ana@example.com'],
  ])('is found in %s', (text) => {
    expect(drafted('todos', { action: 'add', text })).toEqual({
      problem: 'A to-do is at most 120 characters, without web addresses.',
    });
  });

  it.each([
    ...[
      'Call Ana at 14.30, or 3 p.m. on 28.12.2026',
      'Buy milk, eggs etc.',
      'Buy milk…and eggs',
      'Pay 12.50 and/or 1,000.00',
    ],
    ...[
      'Answer ana@example.com.',
      'Is it (bob@example.com)?',
      'Note: call Ana',
      'Re:invoice 14:30/15:00',
      'Read [10:30]',
    ],
  ])('is not seen in %s', (text) => {
    expect(drafted('todos', { action: 'add', text })).toMatchObject({ kind: 'todo.add' });
  });
});

describe('what a card may hold', () => {
  it('is an emoji made of several characters, and a to-do of exactly 120', () => {
    expect(drafted('todos', { action: 'add', text: 'Call the family 👨‍👩‍👧' })).toMatchObject({ kind: 'todo.add' });
    expect(drafted('todos', { action: 'add', text: 'x'.repeat(120) })).toMatchObject({ kind: 'todo.add' });
  });

  it('has the label of what it names, beside all the session has read', () => {
    const { content } = drafted('todos', { action: 'done', id: 1 }) as EffectDraft;
    expect(content?.writers).toContain('mail:ana@example.com');
    const mine = drafted('todos', { action: 'done', id: 1 }, ctx({ hasRead: undefined })) as EffectDraft;
    expect(mine.content?.writers).toContain('unknown');
    expect(todoById(1)?.done).toBeFalsy();
  });
});

describe('the tools a saved effect can name', () => {
  it('are found by name, and no other is', () => {
    for (const name of ['todos', 'memory', 'notes', 'reminders', 'write_file', 'run_command'])
      expect(effectTool(name)?.name).toBe(name);
    expect(effectTool('notes')?.schema.shape).toHaveProperty('title'); // the one that writes to Apple Notes
    for (const name of ['fetch_url', 'toString', '']) expect(effectTool(name)).toBeUndefined();
  });

  it('let the owner change what is said and when, never who gets it or where it lands', () => {
    expect(
      Object.fromEntries(Object.entries(EDITABLE).map(([kind, fields]) => [kind, fields.map((f) => f.name)])),
    ).toEqual({
      'reminder.add': ['title', 'when', 'notes'],
      'event.add': ['title', 'when', 'minutes', 'place', 'notes'],
      'event.invite': ['title', 'when', 'minutes', 'place', 'notes'],
      'event.move': ['when', 'minutes'],
      'note.add': ['title', 'text'],
      'mail.draft': ['subject', 'text', 'at'],
      'mail.send': ['subject', 'text', 'at'],
      'mail.sendFiles': ['subject', 'text', 'at'],
      'message.send': ['text'],
    });
    for (const kind of Object.keys(EDITABLE)) expect(specOf(kind)).toBeDefined();
  });
});
