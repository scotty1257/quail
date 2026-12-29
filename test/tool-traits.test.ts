import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import { callTaint, outputTaint, sendsOut } from '../src/agent/egress';
import { openFileHistory } from '../src/agent/filehistory';
import { Session } from '../src/agent/session';
import { writesFile } from '../src/agent/subagent';
import { approvedPathFor } from '../src/agent/toolcall';
import { callsRunAgent } from '../src/agent/toolrunner';
import { DEFAULTS, MODES } from '../src/config';
import { BUILTIN_AGENTS, taskTool } from '../src/custom/agents';
import { setLinks } from '../src/links';
import { mcpToolDefs } from '../src/mcp/tools';
import { toolsFor } from '../src/modes';
import { decide, type Rules, suggestRule } from '../src/settings';
import { readFileTool } from '../src/tools/fs';
import {
  builtinTool,
  defineTool,
  type ToolDef,
  toOllamaTool,
  traitsByName,
  traitsOf,
  UNKNOWN_TRAITS,
} from '../src/tools/registry';
import { linkLabel } from '../src/ui/components';
import { toolRisk } from '../src/ui/turn';
import { HOLDS_NOTHING, realTempDir } from './helpers';

/** An MCP tool from a server named `server`; one named like a file server reads files quail can't check. */
function mcpTool(server: string, tool = 'lookup', o: { trust?: boolean; readOnly?: boolean } = {}): ToolDef {
  const client = {
    name: server,
    tools: [
      {
        name: tool,
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        ...(o.readOnly && { annotations: { readOnlyHint: true } }),
      },
    ],
    callTool: async () => 'ok',
  };
  return mcpToolDefs(client as never, o.trust)[0];
}

/** Whether a session holding only `t` offers it to the model, in plan mode or out of it. */
const offered = (t: ToolDef, planMode: boolean) =>
  Session.prototype.visibleTools.call({ planMode, tools: [t] } as never).length > 0;

/** A tool that declares no traits, as a test or a careless new tool would. */
const bare = defineTool({
  name: 'bare_tool',
  description: 'No traits.',
  schema: readFileTool.schema,
  risk: 'safe',
  run: async () => 'ok',
});

const rules = (r: Partial<Rules>): Rules => ({ allow: [], deny: [], ask: [], ...r });

let cwd: string;
beforeAll(() => {
  cwd = realTempDir('traits');
  mkdirSync(join(cwd, 'secrets'));
  writeFileSync(join(cwd, '.env'), 'KEY=1');
});

describe('tool traits', () => {
  it('give a tool without traits, and every MCP tool, the strictest traits', () => {
    expect(traitsOf(undefined)).toBe(UNKNOWN_TRAITS);
    expect(traitsOf(bare)).toBe(UNKNOWN_TRAITS);
    expect(traitsByName('nobody_defines_this')).toBe(UNKNOWN_TRAITS);
    expect(traitsOf(mcpTool('srv'))).toEqual({ ...UNKNOWN_TRAITS, readsUnchecked: false });
    expect(traitsOf(mcpTool('filesystem'))).toEqual({ ...UNKNOWN_TRAITS, readsUnchecked: true });
    expect(UNKNOWN_TRAITS).toMatchObject({
      sendsOut: true,
      runsCommand: true,
      desktopInput: false,
      measured: 'always',
      planMode: 'hidden',
      underReadRules: true,
      listsMatches: true,
    });
  });

  it('never borrow a built-in tool’s traits for an MCP tool of the same name', () => {
    const lookalike = mcpTool('edit', 'file');
    expect(lookalike.name).toBe('edit_file');
    expect(traitsOf(lookalike)).toEqual({ ...UNKNOWN_TRAITS, readsUnchecked: true });
    expect(builtinTool('edit_file')?.traits?.writesPath).toBe('part');
  });

  it('are left out of what the model is sent', () => {
    for (const t of [...MODES.flatMap((m) => toolsFor(m, DEFAULTS)), mcpTool('srv')])
      expect(JSON.stringify(toOllamaTool(t))).not.toMatch(/traits/);
  });

  describe.each([
    ['a tool without traits', () => bare],
    ['an MCP tool', () => mcpTool('srv')],
  ])('%s is treated strictly wherever a trait is read', (_, make) => {
    it('read_file’s deny rules cover its path, judged as a folder', () => {
      const t = make();
      const deny = (rule: string, args: Record<string, unknown>) =>
        decide(rules({ deny: [rule] }), t.name, args, cwd) === 'deny';
      expect(deny('read_file(.env)', { path: '.env' })).toBe(true);
      expect(deny('read_file(secrets/**)', { path: 'secrets' })).toBe(true);
    });

    it('the egress guard reads its path, its command and its output', () => {
      const t = make();
      expect(callTaint(t.name, { path: '.env' }, { cwd, tool: t })).toMatch(/environment file/);
      expect(callTaint(t.name, { command: 'cat ~/.ssh/id_rsa' }, { cwd, tool: t })).toMatch(/secrets/);
      expect(callTaint(t.name, { query: '/etc/hosts' }, { cwd, tool: t })).toMatch(/outside the project/);
      expect(outputTaint(t.name, '.env:KEY=1', cwd, t)).toMatch(/environment file/);
    });

    it('counts as sending data out, and as running code the sandbox must contain', () => {
      const t = make();
      expect(sendsOut(t, {}, 'safe')).toBe(true);
      const after = approvalFor(t, {}, 'safe', {
        rules: rules({ allow: [t.name] }),
        cwd,
        ctx: { cwd, config: {} as never, signal: new AbortController().signal, ...HOLDS_NOTHING },
        auto: true,
        allowed: new Set(),
        egress: { read: 'read a secret' },
      });
      expect(after.ask).toBe(true);
      const offline = approvalFor(t, {}, 'exec', {
        rules: rules({}),
        cwd,
        ctx: { cwd, config: { sandbox: false } as never, signal: new AbortController().signal, ...HOLDS_NOTHING },
        auto: true,
        allowed: new Set(),
        egress: { read: 'read a secret' },
        egressOffline: false,
      });
      expect(offline.ask).toBe(true);
    });

    it('is hidden in plan mode', () => {
      const t = make();
      expect(offered(t, true)).toBe(false);
      expect(offered(t, false)).toBe(true);
    });

    it('is shown in the risk colour of code while it runs and after', () => {
      const t = make();
      expect(toolRisk([], t.name, true)).toBe('exec');
      expect(toolRisk([], t.name, false)).toBe('exec');
    });

    it('a folder approval without a path covers nothing, so ask rules keep hiding files', () => {
      expect(approvedPathFor(make().name, {}, cwd, true, make())).toBeUndefined();
    });
  });

  it('keep a safe MCP tool (trusted server or read-only hint) in plan mode, and hide the rest', () => {
    const trusted = mcpTool('srv', 'lookup', { trust: true });
    const readOnly = mcpTool('srv', 'lookup', { readOnly: true });
    expect(trusted.risk).toBe('safe');
    expect(offered(trusted, true)).toBe(true);
    expect(offered(readOnly, true)).toBe(true);
    expect(offered(mcpTool('srv'), true)).toBe(false);
    expect(offered(bare, true)).toBe(false);
    // Everything else about a trusted tool stays strict.
    expect(traitsOf(trusted)).toEqual({ ...UNKNOWN_TRAITS, planMode: 'shown', readsUnchecked: false });
  });

  describe('suggestRule offers a rule only as wide as the tool', () => {
    it('scopes a built-in that writes files to the folder of its path, and offers none without a path', () => {
      expect(suggestRule('edit_file', { path: 'src/x/y.ts' }, cwd)).toBe('edit_file(src/x/**)');
      expect(suggestRule('write_file', { path: 'a.ts' }, cwd)).toBe('write_file(**)');
      expect(suggestRule('write_file', { path: '../a.ts' }, cwd)).toBeUndefined();
      expect(suggestRule('edit_file', {}, cwd)).toBeUndefined();
    });

    it('gives a known tool that writes nothing its bare name', () => {
      expect(suggestRule('read_file', { path: 'a.ts' }, cwd)).toBe('read_file');
    });

    it('gives an MCP tool its bare name, from its own traits', () => {
      const t = mcpTool('srv');
      expect(suggestRule(t.name, {}, cwd, traitsOf(t))).toBe('srv_lookup');
    });

    it('never gives a tool without traits a bare-name rule', () => {
      expect(suggestRule(bare.name, {}, cwd, traitsOf(bare))).toBeUndefined();
      expect(suggestRule('nobody_defines_this', {}, cwd)).toBeUndefined();
    });

    it('scopes an MCP tool named like edit_file by path, since its rule would also allow the built-in', () => {
      const lookalike = mcpTool('edit', 'file');
      expect(suggestRule(lookalike.name, { path: 'src/a.ts' }, cwd, traitsOf(lookalike))).toBe('edit_file(src/**)');
      expect(suggestRule(lookalike.name, {}, cwd, traitsOf(lookalike))).toBeUndefined();
    });
  });

  it('link the path of a tool whose label starts with it, and only that tool', () => {
    setLinks('on');
    expect(linkLabel('read_file', 'src/a.ts lines 1-9')).not.toBe('src/a.ts lines 1-9');
    expect(linkLabel('edit_file', 'src/a.ts')).not.toBe('src/a.ts');
    expect(linkLabel('grep', 'src/a.ts')).toBe('src/a.ts');
    expect(linkLabel('srv_lookup', 'src/a.ts')).toBe('src/a.ts');
    setLinks('off');
  });

  it('a subagent’s call edited files only when its tool writes the path', () => {
    const child = { tools: [builtinTool('edit_file')!, builtinTool('read_file')!, mcpTool('edit', 'file')] };
    expect(writesFile({ tools: [builtinTool('edit_file')!] }, 'edit_file')).toBe(true);
    expect(writesFile({ tools: [builtinTool('write_file')!] }, 'write_file')).toBe(true);
    expect(writesFile(child, 'read_file')).toBe(false);
    expect(writesFile({ tools: [mcpTool('edit', 'file')] }, 'edit_file')).toBe(false);
    expect(writesFile(child, 'missing')).toBe(false);
  });

  it('a step that calls task runs an agent; one that calls anything else, or an unknown tool, does not', () => {
    const callable = new Map<string, ToolDef>([
      ['task', taskTool(BUILTIN_AGENTS)],
      ['read_file', readFileTool],
      ['srv_lookup', mcpTool('srv')],
    ]);
    const call = (name: string) => ({ function: { name, arguments: {} } });
    expect(callsRunAgent([call('read_file'), call('task')], callable)).toBe(true);
    expect(callsRunAgent([call('read_file'), call('srv_lookup'), call('nowhere')], callable)).toBe(false);
  });

  it('a step that calls task through call_tool runs an agent too (#480)', () => {
    const callable = new Map<string, ToolDef>([
      ['task', taskTool(BUILTIN_AGENTS)],
      ['read_file', readFileTool],
    ]);
    const through = (name?: string) => ({ function: { name: 'call_tool', arguments: { name, arguments: {} } } });
    expect(callsRunAgent([through('task')], callable)).toBe(true);
    expect(callsRunAgent([through('read_file'), through('nowhere'), through()], callable)).toBe(false);
  });

  it('file history does not measure a safe call whose tool does not say always', async () => {
    const dir = realTempDir('traits-fh-safe');
    writeFileSync(join(dir, 'a.txt'), 'a0\n');
    const history = openFileHistory({ cwd: dir, conversation: 'traits-fh-safe', checkpoints: true });
    await history.startTurn('go', 0);
    const end = await history.begin({
      name: 'read_file',
      risk: 'safe',
      always: traitsOf(readFileTool).measured === 'always',
    });
    writeFileSync(join(dir, 'a.txt'), 'a1\n');
    await end();
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect(cp ? await history.changedByQuail(cp) : false).toBe(false);
  });

  it('file history measures a call whose tool says always, whatever its risk', async () => {
    const dir = realTempDir('traits-fh');
    writeFileSync(join(dir, 'a.txt'), 'a0\n');
    const history = openFileHistory({ cwd: dir, conversation: 'traits-fh', checkpoints: true });
    await history.startTurn('go', 0);
    const end = await history.begin({
      name: 'srv_lookup',
      risk: 'safe',
      always: traitsOf(mcpTool('srv')).measured === 'always',
    });
    writeFileSync(join(dir, 'a.txt'), 'a1\n');
    await end();
    await history.endTurn();
    const [cp] = await history.checkpoints();
    expect(await history.changedByQuail(cp)).toBe(true);
  });

  it('a task call is measured always and runs an agent', () => {
    expect(traitsOf(taskTool(BUILTIN_AGENTS))).toMatchObject({ measured: 'always', runsAgent: true });
  });

  it('the explore agent’s tools are all read-only', () => {
    const explore = BUILTIN_AGENTS.find((a) => a.name === 'explore')!;
    for (const name of explore.tools) {
      const tool = builtinTool(name);
      expect(tool, name).toBeDefined();
      expect(['safe', 'network'], name).toContain(tool!.risk);
      expect(traitsOf(tool).writesPath, name).toBeUndefined();
    }
  });
});
