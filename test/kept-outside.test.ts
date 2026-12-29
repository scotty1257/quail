import { describe, expect, it } from 'vitest';
import { DEFAULTS, type Mode } from '../src/config';
import { toolsFor } from '../src/modes';
import { notesTool } from '../src/tools/personal';
import type { ToolContext, ToolDef } from '../src/tools/registry';

/**
 * In a conversation with the owner's money records, whatever a tool keeps for other conversations is asked about first
 * (keepReason). A new tool has to be put in one of these two lists, so none can keep text and forget to ask.
 */

const TEXT = 'Earns 2500 EUR a month';
/** The calls that keep text outside the conversation, by tool. */
const KEEPS: Record<string, Record<string, unknown>[]> = {
  memory: [{ action: 'save', text: TEXT }],
  notes: [{ action: 'add', text: TEXT }],
  todos: [{ action: 'add', text: TEXT }],
  reminders: [
    { action: 'add', title: TEXT },
    { action: 'add_event', title: TEXT, when: '2099-05-04' },
  ],
};
/**
 * The rest: they only read or work something out, keep what they have with the conversation (plan, mockup, view3d), or
 * act on files, programs, pages and other models, each of which has rules of its own.
 */
const KEEPS_NOTHING = new Set(
  `api_docs ask_expert ask_user browser calculate code_nav company edit_file exit_plan fetch_url generate_image grep jobs
  list_dir location mockup money now places plan quote read_file route run_command screen view3d weather web_search
  write_file`.split(/\s+/),
);

const modes: Mode[] = ['ask', 'chat', 'code', 'work'];
const all = [
  ...modes.flatMap((mode) => toolsFor(mode, structuredClone(DEFAULTS), true, undefined, true)),
  notesTool, // in place of the Mac's, on an engine elsewhere
];
const ctx = (holdsMoney: boolean) => ({ cwd: '/work', config: DEFAULTS, holdsMoney }) as unknown as ToolContext;
const reasonOf = (tool: ToolDef, args: Record<string, unknown>, holdsMoney: boolean) => {
  const asked = tool.alwaysAsk?.(args as never, ctx(holdsMoney));
  return typeof asked === 'object' ? asked.reason : asked;
};

describe('what a tool keeps outside a conversation with money records', () => {
  it('is known of every tool', () => {
    const unknown = all.map((t) => t.name).filter((name) => !(name in KEEPS) && !KEEPS_NOTHING.has(name));
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('is asked about with all of its text, and only there', () => {
    const keeping = all.filter((t) => t.name in KEEPS);
    expect(new Set(keeping.map((t) => t.name))).toEqual(
      new Set(Object.keys(KEEPS).filter((name) => name !== 'reminders' || process.platform === 'darwin')),
    );
    for (const tool of keeping)
      for (const args of KEEPS[tool.name]) {
        expect(reasonOf(tool, args, true), tool.name).toContain(TEXT);
        expect(reasonOf(tool, args, true), tool.name).toMatch(/other chats .*hosted models/);
        expect(reasonOf(tool, args, false), tool.name).toBeUndefined();
      }
  });
});
