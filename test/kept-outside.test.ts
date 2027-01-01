import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { remindersTool } from '../src/apple';
import { DEFAULTS, type Mode } from '../src/config';
import { loadAgents, taskTool } from '../src/custom/agents';
import type { Skill } from '../src/custom/skills';
import { resourceTools } from '../src/mcp/resources';
import { toolsFor } from '../src/modes';
import { askLaterTool } from '../src/tools/assistant/ask-later';
import { assistantTool } from '../src/tools/assistant/assistant';
import { draftReplyTool } from '../src/tools/assistant/draft-reply';
import { finishTool } from '../src/tools/assistant/finish';
import { freeTimeTool } from '../src/tools/assistant/free-time';
import { inboxTool } from '../src/tools/assistant/inbox';
import { laterTool } from '../src/tools/assistant/later';
import { mailTool } from '../src/tools/assistant/mail';
import { assistantRemindersTool } from '../src/tools/assistant/reminders';
import { tellTool } from '../src/tools/assistant/tell';
import { apiDocsTool } from '../src/tools/code';
import { toolSurface } from '../src/tools/meta';
import { macNotesTool, notesTool } from '../src/tools/personal';
import type { ToolContext, ToolDef } from '../src/tools/registry';
import { skillTool } from '../src/tools/skill';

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
  assistant: [
    { action: 'mail', to: 'ada@example.com', subject: 'Pay', text: TEXT },
    { action: 'message', to: 'Ada', text: TEXT },
  ],
  reminders: [
    { action: 'add', title: TEXT },
    { action: 'add_event', title: TEXT, when: '2099-05-04' },
  ],
};
/**
 * The rest: they only read or work something out, keep what they have with the conversation (plan, mockup, view3d), or
 * act on files, programs, pages, MCP servers and other models, each of which has rules of its own. call_tool runs
 * another tool, whose own rules hold. generate_image asks when it draws on this Mac (test/money-stays-here.test.ts),
 * and is refused otherwise.
 */
const KEEPS_NOTHING = new Set(
  `api_docs ask_expert ask_user browser calculate code_nav company edit_file exit_plan fetch_url generate_image graph grep jobs
  list_dir list_resources location mockup money now places plan quote read_file read_resource route run_command screen
  skill task tool_search call_tool view3d weather web_search write_file`.split(/\s+/),
);

/** What only an assistant's own work gets. No money tool is there (canAskMoney), so nothing they keep comes from it. */
const IN_THE_BACKGROUND = [
  askLaterTool,
  draftReplyTool,
  finishTool,
  freeTimeTool,
  inboxTool,
  laterTool,
  mailTool,
  tellTool,
];

const modes: Mode[] = ['ask', 'chat', 'code', 'work'];
const skill: Skill = {
  ...{ name: 'tidy', description: 'Tidies', dir: '/skills/tidy', file: '/skills/tidy/SKILL.md', body: 'Tidy up.' },
  ...{ source: 'user' as const, origin: { kind: 'user' } as unknown as Skill['origin'] },
};
const server = { name: 'files', hasResources: true } as unknown as Parameters<typeof resourceTools>[0][number];
const builtIn = modes.flatMap((mode) => toolsFor(mode, structuredClone(DEFAULTS), true, undefined, true));
const all = [
  ...toolSurface(builtIn, 'core').core, // with tool_search and call_tool
  ...builtIn,
  notesTool, // in place of the Mac's, on an engine elsewhere
  macNotesTool,
  remindersTool,
  assistantRemindersTool,
  assistantTool,
  apiDocsTool,
  skillTool([skill]),
  taskTool(loadAgents('/work')),
  ...resourceTools([server]),
];
/** The places in src that define a tool. */
const definitions = () =>
  readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('registry.ts'))
    .flatMap((file) => readFileSync(join('src', file), 'utf8').match(/\bdefineTool\(/g) ?? []);
/** A chat's context, without anything that the owner's sources brought. */
const ctx = (holdsMoney: boolean) =>
  ({
    ...{ cwd: '/work', config: DEFAULTS, holdsMoney },
    carries: () => ({ holds: [], background: false, shared: ['memory'] }),
  }) as unknown as ToolContext;
const reasonOf = (tool: ToolDef, args: Record<string, unknown>, holdsMoney: boolean) => {
  const asked = tool.alwaysAsk?.(args as never, ctx(holdsMoney));
  return typeof asked === 'object' ? asked.reason : asked;
};

describe('what a tool keeps outside a conversation with money records', () => {
  it('is asked of every tool there is', () => {
    // There are two tools called notes, and two called reminders. One that is defined and missing from `all` makes
    // these differ.
    const names = [...all, ...IN_THE_BACKGROUND].map((t) => t.name);
    expect(new Set(names).size + 2).toBe(definitions().length);
    expect(all.map((t) => t.name)).toEqual(
      expect.arrayContaining(['skill', 'task', 'screen', 'tool_search', 'call_tool']),
    );
  });

  it('is nothing of what a chat lacks: the tools for work in the background', () => {
    const config = { ...structuredClone(DEFAULTS), assistant: { ...DEFAULTS.assistant, on: true } };
    const names = modes.flatMap((mode) => toolsFor(mode, config, true, undefined, true)).map((t) => t.name);
    expect(names).toContain('assistant');
    for (const { name } of IN_THE_BACKGROUND) expect(names).not.toContain(name);
  });

  it('is known of every tool', () => {
    const unknown = all.map((t) => t.name).filter((name) => !(name in KEEPS) && !KEEPS_NOTHING.has(name));
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('is asked about with all of its text, and only there', () => {
    const keeping = all.filter((t) => t.name in KEEPS);
    expect(new Set(keeping.map((t) => t.name))).toEqual(new Set(Object.keys(KEEPS)));
    for (const tool of keeping)
      for (const args of KEEPS[tool.name]) {
        expect(reasonOf(tool, args, true), tool.name).toContain(TEXT);
        expect(reasonOf(tool, args, true), tool.name).toMatch(/other chats .*hosted models/);
        expect(reasonOf(tool, args, false), tool.name).toBeUndefined();
      }
  });
});
