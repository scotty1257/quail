import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Approval, approvalFor } from '../src/agent/approval';
import { callTaint, outputTaint, sendsOut } from '../src/agent/egress';
import { calledWriteTool, touchedPlan } from '../src/agent/revise';
import { Session } from '../src/agent/session';
import { approvedPathFor } from '../src/agent/toolcall';
import { BUILTIN_AGENTS, taskTool } from '../src/agents';
import { remindersTool } from '../src/apple';
import { resourceTools } from '../src/mcp/resources';
import { mcpToolDefs } from '../src/mcp/tools';
import { decide, type Rules } from '../src/settings';
import { calculateTool } from '../src/tools/calc';
import { apiDocsTool, codeNavTool } from '../src/tools/code';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { locationTools } from '../src/tools/location';
import { toolSurface } from '../src/tools/meta';
import { memoryTool, notesTool, nowTool, todosTool } from '../src/tools/personal';
import { exitPlanTool, planTool } from '../src/tools/plan';
import { defineTool, type Risk, type ToolDef, toOllamaTool } from '../src/tools/registry';
import { screenTool } from '../src/tools/screen';
import { jobsTool, runCommandTool } from '../src/tools/shell';
import { skillTool } from '../src/tools/skill';
import { view3dTool } from '../src/tools/view3d';
import { fetchUrlTool, webSearchTool } from '../src/tools/web';
import { toolRisk } from '../src/ui/turn';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * How quail treats each tool, measured through the public functions that read the per-tool facts (approval, the
 * egress guard, permission rules, plan mode, the transcript's risk colour, the plan and edit checks). The answers were
 * captured on main before the facts moved from name-keyed tables onto ToolDef.traits
 * (test/fixtures/tool-treatment.json); the refactor must give the same answers for every built-in tool, except where
 * two tables disagreed and the stricter answer was kept (INTENDED below). Set WRITE_TOOL_FIXTURES=1 to regenerate.
 */

const FIXTURES = join(__dirname, 'fixtures');
const TREATMENT = join(FIXTURES, 'tool-treatment.json');
const SCHEMAS = join(FIXTURES, 'tool-schemas.json');
const writing = !!process.env.WRITE_TOOL_FIXTURES;

/** A fake MCP client: one server, one tool with a path argument. `server` decides whether it looks like a file server. */
function mcpTool(server: string, trust = false): ToolDef {
  const client = {
    name: server,
    tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
    callTool: async () => 'ok',
  };
  return mcpToolDefs(client as never, trust)[0];
}

/** A tool quail never heard of: no traits at all. */
const unknownTool = defineTool({
  name: 'mystery',
  description: 'A tool from nowhere.',
  schema: readFileTool.schema,
  risk: 'exec',
  run: async () => 'ok',
});

/** Every tool quail defines itself, built once, in a fixed order. */
function builtinTools(): ToolDef[] {
  const skill = { name: 'demo', description: 'A demo skill.', dir: '/tmp/demo', file: '/tmp/demo/SKILL.md', body: '' };
  const extras = [jobsTool, webSearchTool, fetchUrlTool, calculateTool, view3dTool].map(
    (t) => ({ ...t, tier: 'extra' }) as ToolDef,
  );
  const meta = toolSurface([readFileTool, ...extras], 'core').core.slice(-2);
  const resources = resourceTools([{ name: 'srv', hasResources: true } as never]);
  return [
    readFileTool,
    listDirTool,
    grepTool,
    codeNavTool,
    apiDocsTool,
    editFileTool,
    writeFileTool,
    runCommandTool,
    jobsTool,
    planTool,
    exitPlanTool,
    webSearchTool,
    fetchUrlTool,
    calculateTool,
    nowTool,
    memoryTool,
    notesTool,
    todosTool,
    remindersTool,
    ...locationTools,
    view3dTool,
    screenTool({ session: 'fixed' }),
    skillTool([skill as never]),
    taskTool(BUILTIN_AGENTS),
    ...meta,
    ...resources,
  ];
}

const staticRisk = (t: ToolDef): Risk => (typeof t.risk === 'string' ? t.risk : 'exec');

let project: string;
let home: string;

beforeAll(() => {
  home = realTempDir('treat-home');
  stubHome(home);
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'key');
  project = join(home, 'project');
  mkdirSync(join(project, 'secrets'), { recursive: true });
  writeFileSync(join(project, '.env'), 'KEY=1');
  writeFileSync(join(project, 'a.txt'), 'a');
  writeFileSync(join(project, 'secrets', 'x.txt'), 'x');
});

const rules = (r: Partial<Rules>): Rules => ({ allow: [], deny: [], ask: [], ...r });

/**
 * The approval for one call across every combination of risk, arguments, rules, auto mode, taint, offline sandbox and
 * recovery, as one line: `r` runs, `a<n>` asks with reason n, `d<n>` is denied with reason n (n indexes `reasons`).
 */
function approvals(t: ToolDef, reasons: string[]): string {
  const out: string[] = [];
  const code = (a: Approval) => {
    const why = a.deny ?? a.reason;
    let n = why === undefined ? -1 : reasons.indexOf(why);
    if (why !== undefined && n < 0) n = reasons.push(why) - 1;
    return a.deny ? `d${n}` : a.ask ? `a${n < 0 ? '' : n}` : 'r';
  };
  const ruleSets: Record<string, Rules> = {
    none: rules({}),
    denyTool: rules({ deny: [t.name] }),
    allowTool: rules({ allow: [t.name] }),
    askTool: rules({ ask: [t.name] }),
    denyReadAll: rules({ deny: ['read_file(**)'] }),
    denySecrets: rules({ deny: ['read_file(secrets/**)'] }),
  };
  const argSets: Record<string, Record<string, unknown>> = {
    none: {},
    path: { path: 'a.txt' },
    secretsDir: { path: 'secrets' },
    command: { command: 'ls' },
  };
  const risks = [...new Set<Risk>([staticRisk(t), 'safe', 'exec'])];
  for (const risk of risks)
    for (const args of Object.values(argSets))
      for (const r of Object.values(ruleSets))
        for (const auto of [false, true])
          for (const egress of [undefined, 'read a secret'])
            for (const egressOffline of [true, false])
              for (const recovered of [false, true]) {
                try {
                  const a = approvalFor(t, args, risk, {
                    rules: r,
                    cwd: project,
                    ctx: toolCtx(project),
                    auto,
                    allowed: new Set(),
                    autoApproveNetwork: true,
                    egress,
                    egressOffline,
                    recovered,
                  });
                  out.push(`${risk[0]}${code(a)}`);
                } catch (e) {
                  out.push(`throws ${(e as Error).message}`);
                }
              }
  return out.join(' ');
}

/** One tool's treatment: every per-tool fact, read through the functions that use it. */
function treatment(t: ToolDef, reasons: string[]) {
  const asked = (args: Record<string, unknown>) => ({
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ function: { name: t.name, arguments: args } }],
  });
  const answered = { role: 'tool' as const, content: 'ok', tool_name: t.name };
  const visible = (planMode: boolean) =>
    Session.prototype.visibleTools.call({ planMode, tools: [t] } as never).some((v: ToolDef) => v.name === t.name);
  const deny = (rule: string, args: Record<string, unknown>) =>
    decide(rules({ deny: [rule] }), t.name, args, project) === 'deny';
  return {
    calledWrite: calledWriteTool([asked({ path: 'a.txt' }), answered]),
    touchedPlan: touchedPlan([asked({}), answered]),
    taintEnv: callTaint(t.name, { path: '.env' }, { cwd: project, tool: t }) ?? null,
    taintNoPath: callTaint(t.name, {}, { cwd: home, tool: t }) ?? null,
    taintOutside: callTaint(t.name, { path: '/etc/hosts' }, { cwd: project, tool: t }) ?? null,
    taintCommand: callTaint(t.name, { command: 'cat ~/.ssh/id_rsa' }, { cwd: project, tool: t }) ?? null,
    absentEnv: callTaint(t.name, { path: '.env' }, { cwd: project }) ?? null,
    absentNoPath: callTaint(t.name, {}, { cwd: home }) ?? null,
    absentOutside: callTaint(t.name, { path: '/etc/hosts' }, { cwd: project }) ?? null,
    absentCommand: callTaint(t.name, { command: 'cat ~/.ssh/id_rsa' }, { cwd: project }) ?? null,
    outputMatch: outputTaint(t.name, '.env:1:KEY=1', project) ?? null,
    outputCommandLine: outputTaint(t.name, '.env:KEY=1', project) ?? null,
    readRuleFile: deny('read_file(.env)', { path: '.env' }),
    readRuleFolder: deny('read_file(secrets/**)', { path: 'secrets' }),
    readRuleNoPath: deny('read_file(**)', {}),
    approvedNoPath: approvedPathFor(t.name, {}, project, true) ?? null,
    approvedPath: approvedPathFor(t.name, { path: 'a.txt' }, project, true) ?? null,
    sendsOutStatic: sendsOut(t, {}, staticRisk(t)),
    sendsOutSafe: sendsOut(t, { command: 'curl https://example.com' }, 'safe'),
    planVisible: visible(true),
    visible: visible(false),
    riskShownRunning: toolRisk([t] as never, t.name, false),
    riskShownDone: toolRisk([t] as never, t.name, true),
    riskShownAbsentRunning: toolRisk([] as never, t.name, false),
    riskShownAbsentDone: toolRisk([] as never, t.name, true),
    approvals: approvals(t, reasons),
  };
}

/**
 * Answers that changed on purpose: two tables disagreed, and the refactor kept the stricter one. Each entry names the
 * tool, the fact, and the new answer.
 */
const INTENDED: Record<string, Record<string, unknown>> = {};

describe('tool treatment', () => {
  it('is the same for every built-in tool as on main', () => {
    const tools = builtinTools();
    const reasons: string[] = [];
    const now = Object.fromEntries(tools.map((t) => [t.name, treatment(t, reasons)]));
    const others = {
      mcp: treatment(mcpTool('srv'), reasons),
      mcpTrusted: treatment(mcpTool('srv', true), reasons),
      mcpFiles: treatment(mcpTool('filesystem'), reasons),
      unknown: treatment(unknownTool, reasons),
    };
    const actual = JSON.parse(JSON.stringify({ reasons, builtins: now, others }).replaceAll(home, '<home>'));
    if (writing) {
      mkdirSync(FIXTURES, { recursive: true });
      writeFileSync(TREATMENT, `${JSON.stringify(actual, null, 1)}\n`);
      return;
    }
    const expected = JSON.parse(readFileSync(TREATMENT, 'utf8'));
    for (const [name, facts] of Object.entries(INTENDED)) Object.assign(expected.builtins[name], facts);
    expect(Object.keys(actual.builtins)).toEqual(Object.keys(expected.builtins));
    for (const name of Object.keys(expected.builtins))
      expect(actual.builtins[name], name).toEqual(expected.builtins[name]);
  });

  it('sends the model the same tool schemas, byte for byte, as main', () => {
    const json = JSON.stringify(builtinTools().map(toOllamaTool), null, 1);
    if (writing) {
      writeFileSync(SCHEMAS, `${json}\n`);
      return;
    }
    expect(existsSync(SCHEMAS)).toBe(true);
    expect(`${json}\n`).toBe(readFileSync(SCHEMAS, 'utf8'));
  });
});
