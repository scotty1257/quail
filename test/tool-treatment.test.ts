import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Approval, approvalFor, RECOVERED_REASON } from '../src/agent/approval';
import { callTaint, outputTaint, sendsOut } from '../src/agent/egress';
import { calledWriteTool, touchedPlan } from '../src/agent/revise';
import { Session } from '../src/agent/session';
import { approvedPathFor } from '../src/agent/toolcall';
import { remindersTool } from '../src/apple';
import { Browser } from '../src/browser';
import { DEFAULTS } from '../src/config';
import { BUILTIN_AGENTS, taskTool } from '../src/custom/agents';
import { resourceTools } from '../src/mcp/resources';
import { mcpToolDefs } from '../src/mcp/tools';
import { decide, type Rules } from '../src/settings';
import { askLaterTool } from '../src/tools/assistant/ask-later';
import { assistantTool } from '../src/tools/assistant/assistant';
import { draftReplyTool } from '../src/tools/assistant/draft-reply';
import { finishTool } from '../src/tools/assistant/finish';
import { freeTimeTool } from '../src/tools/assistant/free-time';
import { inboxTool } from '../src/tools/assistant/inbox';
import { laterTool } from '../src/tools/assistant/later';
import { assistantRemindersTool } from '../src/tools/assistant/reminders';
import { browserTool } from '../src/tools/browser';
import { calculateTool } from '../src/tools/calc';
import { apiDocsTool, codeNavTool } from '../src/tools/code';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { askExpertTool } from '../src/tools/expert';
import { financeTools } from '../src/tools/finance';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { graphTool } from '../src/tools/graph';
import { imageGenTool } from '../src/tools/imagegen';
import { locationTools } from '../src/tools/location';
import { toolSurface } from '../src/tools/meta';
import { mockupTool } from '../src/tools/mockup';
import { memoryTool, notesTool, nowTool, todosTool } from '../src/tools/personal';
import { exitPlanTool, planTool } from '../src/tools/plan';
import { defineTool, type Risk, type ToolDef, toOllamaTool, traitsOf } from '../src/tools/registry';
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
 * two tables disagreed and the stricter answer was kept (`intended` below). Set WRITE_TOOL_FIXTURES=1 to regenerate.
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

const picturesOn = (local: boolean) => ({ ...DEFAULTS, images: { ...DEFAULTS.images, local } });
const generateImage = imageGenTool(picturesOn(false));
/** The same tool where the pictures are drawn on this Mac: it sends nothing out, and costs nothing. */
const drawnHere = imageGenTool(picturesOn(true), { platform: 'darwin' });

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
    graphTool,
    nowTool,
    memoryTool,
    notesTool,
    todosTool,
    remindersTool,
    assistantRemindersTool,
    assistantTool,
    ...[inboxTool, freeTimeTool, draftReplyTool, askLaterTool, laterTool, finishTool],
    ...locationTools,
    ...financeTools,
    view3dTool,
    mockupTool,
    generateImage,
    drawnHere,
    askExpertTool,
    screenTool({ session: 'fixed' }),
    browserTool(new Browser()),
    skillTool([skill as never]),
    taskTool(BUILTIN_AGENTS),
    ...meta,
    ...resources,
  ];
}

/** What the fixture calls a tool. Some share a name, and a session has one of them. */
const keyOf = (t: ToolDef): string => {
  if (t === assistantRemindersTool) return 'reminders with the assistant on';
  return t === drawnHere ? 'generate_image drawn on this Mac' : t.name;
};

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
 * recovery, as one line: the risk's first letter, then `r` runs, `a<n>` asks with reason n, `d<n>` is denied with
 * reason n (n indexes `reasons`), `x` throws.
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
    allowReadAll: rules({ allow: ['read_file(**)'] }),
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
          for (const egress of [undefined, { read: 'read a secret' }])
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
                } catch {
                  out.push(`${risk[0]}x`);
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
    allowReadAll: decide(rules({ allow: ['read_file(**)'] }), t.name, { path: 'a.txt' }, project) ?? null,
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

const RULE_SETS = ['none', 'denyTool', 'allowTool', 'askTool', 'denyReadAll', 'denySecrets', 'allowReadAll'];
const ARG_SETS = ['none', 'path', 'secretsDir', 'command'];
/** Approval answers per rule set and argument set: auto × taint × offline × recovered. */
const PER_BLOCK = 16;

/**
 * Answers that changed on purpose: two tables disagreed, and the refactor kept the stricter one.
 *
 * - code_nav without a path searches the whole project. The permission rules treated it so (a rule covering the
 *   project covers it), but the egress guard read nothing into it; now the guard judges the project as grep's does.
 * - edit_file shows the model what was in the file (its egress verb is "edited"), but read_file's deny and ask rules
 *   didn't cover it as they cover every other tool that shows a file; now they do, so `read_file(**)` denies it.
 * - The transcript coloured a line of a tool the session lacks as network only for web_search and fetch_url; it now
 *   reads the built-in tool's own risk, so the location tools (network too) are coloured network as well.
 * - A `task` that the model wrote as text ran unasked, being safe in itself; now it asks as every other such call that
 *   does more than read, since the subagent does what it says with real calls (#490).
 */
function intended(expected: { reasons: string[]; builtins: Record<string, Record<string, unknown>> }) {
  const searched = 'read . (a folder that holds secrets)';
  Object.assign(expected.builtins.code_nav, { taintNoPath: searched, absentNoPath: searched });
  for (const name of ['location', 'places', 'route', 'weather'])
    Object.assign(expected.builtins[name], { riskShownAbsentRunning: 'network', riskShownAbsentDone: 'network' });
  const edit = expected.builtins.edit_file;
  edit.readRuleFile = true;
  edit.approvals = deniedIn(expected.reasons, edit.approvals, [
    ['path', 'denyReadAll'],
    ['secretsDir', 'denyReadAll'],
  ]);
  const task = expected.builtins.task;
  task.approvals = asksRecovered(expected.reasons, task.approvals);
}

/** Approval codes with every answer in the given argument × rule blocks turned into "denied by a rule". */
function deniedIn(reasons: string[], approvals: unknown, blocks: [args: string, rule: string][]): string {
  const codes = String(approvals).split(' ');
  const denied = reasons.indexOf('a deny rule in your permissions');
  const risks = codes.length / (ARG_SETS.length * RULE_SETS.length * PER_BLOCK);
  for (let r = 0; r < risks; r++)
    for (const [args, rule] of blocks) {
      const block = (r * ARG_SETS.length + ARG_SETS.indexOf(args)) * RULE_SETS.length + RULE_SETS.indexOf(rule);
      for (let i = block * PER_BLOCK; i < (block + 1) * PER_BLOCK; i++) codes[i] = `${codes[i][0]}d${denied}`;
    }
  return codes.join(' ');
}

/** Approval codes where every recovered call no rule denies asks. It is the last bit of a position (see `approvals`). */
function asksRecovered(reasons: string[], approvals: unknown): string {
  const written = reasons.indexOf(RECOVERED_REASON);
  return String(approvals)
    .split(' ')
    .map((c, i) => (i % 2 && c[1] !== 'd' ? `${c[0]}a${written}` : c))
    .join(' ');
}

/**
 * Approval codes where, once the conversation has read a secret, every call that ran or asked for no reason (or for
 * an ask rule) now asks because of the secret. Bit 4 of a block position is "read a secret" (see `approvals`).
 */
function taintAsks(reasons: string[], approvals: unknown): string {
  const secret = reasons.indexOf('this conversation read a secret, so network calls ask first');
  const askRule = reasons.indexOf('an "ask" rule in your permissions');
  return String(approvals)
    .split(' ')
    .map((c, i) => ((i % PER_BLOCK) & 4 && ['r', 'a', `a${askRule}`].includes(c.slice(1)) ? `${c[0]}a${secret}` : c))
    .join(' ');
}

/**
 * Answers for MCP and unknown tools that changed on purpose: each takes the strictest traits now, where the name
 * tables used to give them the loosest answer by leaving them out. A later change back to a looser answer fails here.
 *
 * - Egress: an MCP or unknown tool's arguments and output are judged every way (as a path, a command and a list of
 *   matches), since quail can't see which it is. Before, an MCP tool passed `.env` or a command reading `~/.ssh`
 *   without tainting, and an unknown tool tainted nothing at all.
 * - Read rules: `read_file(**)` and `read_file(secrets/**)` cover them, as they cover every built-in that shows a file.
 * - An unknown tool counts as sending data out, so it asks once the conversation has read a secret.
 * - The transcript colours a finished line of an absent MCP or unknown tool exec, not safe.
 */
function intendedOthers(expected: { reasons: string[]; others: Record<string, Record<string, unknown>> }) {
  const env = (name: string) => `passed .env (an environment file) to ${name}`;
  const ssh = 'ran a command that reads secrets (~/.ssh/id_rsa is in ~/.ssh, which holds your SSH keys)';
  const match = 'saw a match from .env (an environment file)';
  const names = { mcp: 'srv_lookup', mcpTrusted: 'srv_lookup', mcpFiles: 'filesystem_lookup', unknown: 'mystery' };
  for (const [key, name] of Object.entries(names)) {
    const t = expected.others[key];
    Object.assign(t, {
      taintEnv: env(name),
      taintCommand: ssh,
      absentEnv: env(name),
      absentCommand: ssh,
      outputMatch: match,
      outputCommandLine: match,
      readRuleFile: true,
      readRuleFolder: true,
      riskShownAbsentDone: 'exec',
    });
    t.approvals = deniedIn(expected.reasons, t.approvals, [
      ['path', 'denyReadAll'],
      ['secretsDir', 'denyReadAll'],
      ['secretsDir', 'denySecrets'],
    ]);
  }
  const outside = (name: string) => `passed /etc/hosts (a folder outside the project) to ${name}`;
  expected.others.mcpFiles.taintOutside = outside('filesystem_lookup');
  const unknown = expected.others.unknown;
  Object.assign(unknown, { taintOutside: outside('mystery'), sendsOutStatic: true, sendsOutSafe: true });
  unknown.approvals = taintAsks(expected.reasons, unknown.approvals);
}

describe('tool treatment', () => {
  it('is the same for every built-in tool as on main', () => {
    const tools = builtinTools();
    const reasons: string[] = [];
    const now = Object.fromEntries(tools.map((t) => [keyOf(t), treatment(t, reasons)]));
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
    intended(expected);
    expect(Object.keys(actual.builtins)).toEqual(Object.keys(expected.builtins));
    for (const name of Object.keys(expected.builtins))
      expect(actual.builtins[name], name).toEqual(expected.builtins[name]);
    intendedOthers(expected);
    expect(Object.keys(actual.others)).toEqual(Object.keys(expected.others));
    for (const name of Object.keys(expected.others)) expect(actual.others[name], name).toEqual(expected.others[name]);
    // An allow rule for read_file allows read_file and nothing else: not edit_file, not an MCP or unknown tool.
    const allowed = [...Object.entries(actual.builtins), ...Object.entries(actual.others)]
      .filter(([, t]) => (t as { allowReadAll: unknown }).allowReadAll !== null)
      .map(([name, t]) => [name, (t as { allowReadAll: unknown }).allowReadAll]);
    expect(allowed).toEqual([['read_file', 'allow']]);
    // About 40,000 approval decisions, each resolving real paths: slow when the whole suite runs at once.
  }, 120_000);

  it('tells the model nothing of what a call would leave behind', () => {
    const effect = () => undefined;
    for (const t of builtinTools()) {
      const { effect: _, traits, ...plain } = t;
      expect(toOllamaTool({ ...t, effect, traits: { ...traitsOf(t), runRecord: true } }), t.name).toEqual(
        toOllamaTool(plain),
      );
    }
  });

  it('sends the model the same tool schemas, byte for byte, as main', () => {
    // Each tool's JSON as the exact string the model is sent; kept as strings so formatting the fixture can't touch it.
    const sent = builtinTools().map((t) => JSON.stringify(toOllamaTool(t)));
    if (writing) {
      writeFileSync(SCHEMAS, `${JSON.stringify(sent, null, 1)}\n`);
      return;
    }
    expect(existsSync(SCHEMAS)).toBe(true);
    expect(sent).toEqual(JSON.parse(readFileSync(SCHEMAS, 'utf8')));
  });
});
