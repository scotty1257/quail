import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proposalOf } from '../src/agent/background';
import { remindersTool } from '../src/apple';
import type { BackgroundHost } from '../src/autonomy/background';
import { digestOf, type Json } from '../src/autonomy/digest';
import type { EffectDraft } from '../src/autonomy/effect';
import { OWNER_SAID } from '../src/autonomy/label';
import { DEFAULTS } from '../src/config';
import { toolsFor } from '../src/modes';
import { closeDb } from '../src/store/db';
import { effectTool } from '../src/tools/assistant/effecttools';
import { assistantRemindersTool } from '../src/tools/assistant/reminders';
import { macNotesTool, notesTool } from '../src/tools/personal';
import { parseArgs, type ToolContext, type ToolDef } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/**
 * Two tools are called `reminders`, and two `notes`. A saved call has only the name. Of `notes` a machine has one, and of
 * `reminders` the one that effectTool() gives has to read what either wrote as the same act: else a card made before the
 * assistant was switched on could never be answered.
 */

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

beforeEach(() => void vi.stubEnv('QUAIL_DB', join(realTempDir('effect-tools'), 'quail.db')));
afterEach(() => {
  pretendPlatform(realPlatform);
  closeDb();
  vi.unstubAllEnvs();
});

const background = { run: { id: 'run-1', cause: 'job:1' }, since: 0 } as unknown as BackgroundHost;
const contexts: [string, ToolContext][] = [
  ['in a chat', { ...toolCtx('/'), hasRead: OWNER_SAID }],
  ['in the background', { ...toolCtx('/'), hasRead: OWNER_SAID, background }],
];

/** What the call does by this tool, and what a yes to it is a yes to. */
function written(tool: ToolDef, args: Record<string, unknown>, ctx: ToolContext) {
  const parsed = parseArgs(tool, { ...args });
  if (!parsed.ok) return parsed.error;
  const draft = tool.effect?.(parsed.args as never, ctx);
  if (!draft || 'problem' in draft) return draft;
  const p = proposalOf(tool, parsed.args, draft as EffectDraft, OWNER_SAID);
  return { draft, args: p.args, digest: digestOf({ ...p, shown: p.shown as unknown as Json }) };
}

describe.each(contexts)('a call of the narrow `reminders` %s', (_where, ctx) => {
  it.each<Record<string, unknown>>([
    { action: 'add', title: 'Call Ana' },
    { action: 'add', title: ' Call\nAna ', when: '2026-12-31 16:00' },
    { action: 'add', title: 'Call Ana', when: '2026-12-31T16:00:30', minutes: 5, days: 2 },
    { action: 'add', title: 'Call Ana', when: '2026-12-31' },
    { action: 'add', title: 'Call Ana', when: '' },
    { action: 'add_event', title: 'Dentist', when: '2026-12-31 14:00' },
    { action: 'add_event', title: 'Dentist', when: '2026-12-31 14:00', minutes: 45 },
    { action: 'add_event', title: 'Fair', when: '2026-12-31', minutes: 45 },
  ])('is the same act through the wide one: %j', (args) => {
    const narrow = written(remindersTool, args, ctx);
    expect(narrow).toHaveProperty('digest');
    expect(written(assistantRemindersTool, args, ctx)).toEqual(narrow);
    // And from the arguments its row keeps, which is how it is read again.
    const { args: kept } = narrow as { args: Record<string, unknown> };
    expect(written(effectTool('reminders')!, kept, ctx)).toEqual(narrow);
  });

  it.each<Record<string, unknown>>([
    { action: 'add' },
    { action: 'add', title: 'Call Ana', when: 'at four' },
    { action: 'add_event', title: 'Dentist' },
    { action: 'add_event', when: '2026-12-31' },
    { action: 'list' },
    { action: 'events', when: '2026-12-31' },
  ])('is as little one through the wide one: %j', (args) => {
    const narrow = written(remindersTool, args, ctx);
    expect(narrow ?? {}).not.toHaveProperty('digest');
    expect(written(assistantRemindersTool, args, ctx)).toEqual(narrow);
  });
});

describe('the tool of a saved call', () => {
  it('is the wider `reminders`, and the `notes` of this machine, which wrote it', () => {
    expect(effectTool('reminders')).toBe(assistantRemindersTool);
    for (const [platform, notes] of [
      ['darwin', macNotesTool],
      ['linux', notesTool],
    ] as const) {
      pretendPlatform(platform);
      expect(effectTool('notes')).toBe(notes);
      expect(toolsFor('chat', DEFAULTS)).toContain(notes);
    }
  });

  it('acts through its row alone: nobody can go round that by calling run()', async () => {
    const calls: [ToolDef, Record<string, unknown>][] = [
      [remindersTool, { action: 'add', title: 'Call Ana' }],
      [remindersTool, { action: 'add_event', title: 'Fair', when: '2026-12-31' }],
      [assistantRemindersTool, { action: 'add', title: 'Call Ana' }],
      [assistantRemindersTool, { action: 'done', id: 1 }],
      [assistantRemindersTool, { action: 'add_event', title: 'Fair', when: '2026-12-31' }],
      [assistantRemindersTool, { action: 'move_event', id: 1, when: '2026-12-31' }],
      [macNotesTool, { action: 'add', text: 'Milk' }],
      [notesTool, { action: 'add', text: 'Milk' }],
    ];
    for (const [tool, args] of calls) {
      const running = (async () => tool.run(args as never, contexts[0][1]))();
      await expect(running, JSON.stringify(args)).rejects.toThrow('An effect runs through src/autonomy/run.ts.');
    }
  });

  it('says whose words a call brings, before it is known what it finds', () => {
    const notTheirs = { writers: ['quail'], holds: {} };
    for (const tool of [remindersTool, assistantRemindersTool]) {
      // For a tick and a move too: why one isn't done can name the calendar.
      for (const action of ['list', 'events', 'done', 'move_event'])
        expect(tool.brings?.({ action } as never)).toEqual({ writers: ['unknown'], holds: { calendar: [] } });
      for (const action of ['add', 'add_event']) expect(tool.brings?.({ action } as never)).toEqual(notTheirs);
    }
  });
});
