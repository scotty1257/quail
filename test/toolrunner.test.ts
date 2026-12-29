import { realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ToolCall } from 'ollama';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { approvalFor } from '../src/agent/approval';
import { NO_ACTIONS } from '../src/agent/background';
import { EgressGuard } from '../src/agent/egress';
import { EgressPolicy } from '../src/agent/egresspolicy';
import type { AgentEvent, ApprovalRequest } from '../src/agent/events';
import { openFileHistory } from '../src/agent/filehistory';
import { LabelGuard } from '../src/agent/labels';
import type { StoredMessage } from '../src/agent/request';
import { type CallOptions, ToolRunner, type ToolRunnerHost } from '../src/agent/toolrunner';
import { TurnState } from '../src/agent/turnstate';
import { DEFAULTS } from '../src/config';
import { mcpToolDefs } from '../src/mcp/tools';
import { loadSettings } from '../src/settings';
import { defineTool, type Risk, type ToolDef, type ToolTraits, traitsFor, traitsOf } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { HOLDS_NOTHING, realTempDir } from './helpers';

/** A tool that records whether it ran; `traits` null makes it a tool quail can't see into. */
function probe(name: string, risk: Risk, traits: ToolTraits | null = traitsFor({})) {
  const ran: unknown[] = [];
  const tool = defineTool({
    name,
    description: 'probe',
    schema: z.object({ path: z.string().optional() }),
    risk,
    traits: traits ?? undefined,
    run: async (args) => {
      ran.push(args);
      return 'done';
    },
  });
  return { tool, ran };
}

/** A runner over a fake session holding `tools`, with plan mode, auto mode and rules as given. */
function harness(tools: ToolDef[], o: { planMode?: boolean; auto?: boolean; deny?: string[] } = {}) {
  const cwd = realTempDir('runner');
  writeFileSync(join(cwd, 'a.txt'), 'a');
  const config = structuredClone(DEFAULTS);
  const settings = loadSettings(config, cwd, { deny: o.deny ?? [] });
  const messages: StoredMessage[] = [];
  const host: ToolRunnerHost = {
    id: 'runner-test',
    cwd,
    config,
    mode: 'code',
    model: 'm',
    settings,
    searchOff: false,
    ephemeral: false,
    unattended: false,
    actions: NO_ACTIONS,
    auto: o.auto ?? false,
    planMode: o.planMode ?? false,
    plan: [],
    allowed: new Set(),
    unsandboxed: [],
    egress: new EgressGuard(),
    labels: new LabelGuard(),
    get policy() {
      return policy;
    },
    history: openFileHistory({ cwd, conversation: 'runner-test' }),
    visibleTools: () => tools.filter((t) => traitsOf(t).planMode !== (o.planMode ? 'hidden' : 'only')),
    approval: (tool, args, risk, taint, recovered) =>
      approvalFor(tool, args, risk, {
        rules: settings.rules,
        cwd,
        ctx: host.ctx(new AbortController().signal),
        auto: host.auto,
        allowed: host.allowed,
        egress: taint,
        recovered,
      }),
    recovered: () => false,
    unread: () => undefined,
    ctx: (signal) => ({ cwd, config, signal, ...HOLDS_NOTHING }),
    runHook: async () => undefined,
    sandboxesProjectCommands: () => false,
    add: (m) => messages.push(m),
    pruneImages: () => {},
    strike: () => {},
    markEdited: () => {},
    runAgent: async () => ({ output: 'no agents here', isError: true }),
    // biome-ignore lint/correctness/useYield: the plan dialog is never shown here.
    approvePlan: async function* () {
      return { outcome: 'rejected' as const };
    },
    allowForProject: () => {},
  };
  const policy = new EgressPolicy({
    id: host.id,
    config,
    cwd,
    settings,
    conversation: { view: { messages } },
    egress: host.egress,
    labels: host.labels,
  });
  const runner = new ToolRunner(host);
  const asked: ApprovalRequest[] = [];
  /** Runs a call; `seen` hears each event as a client does, and may abort `turn`. */
  const run = async (
    name: string,
    args: Record<string, unknown>,
    answer: 'yes' | 'no' = 'yes',
    seen: (ev: AgentEvent, turn: AbortController) => void = () => {},
  ) => {
    const turn = new AbortController();
    const opts: CallOptions = {
      signal: turn.signal,
      approve: async (r) => {
        asked.push(r);
        return answer;
      },
    };
    const call: ToolCall = { function: { name, arguments: args } };
    const state = new TurnState(new Map(tools.map((t) => [t.name, t])));
    const events: AgentEvent[] = [];
    const gen = runner.run(call, state, opts);
    let next = await gen.next();
    while (!next.done) {
      events.push(next.value);
      seen(next.value, turn);
      next = await gen.next();
    }
    return { stopped: next.value === 'stop', events, result: messages.at(-1)?.content };
  };
  return { run, asked, messages };
}

describe('ToolRunner', () => {
  it('runs a safe call without asking', async () => {
    const { tool, ran } = probe('look', 'safe');
    const h = harness([tool]);
    expect((await h.run('look', {})).result).toBe('done');
    expect(ran).toHaveLength(1);
    expect(h.asked).toHaveLength(0);
  });

  it('asks before a write call outside auto mode, and a no stops the turn without running it', async () => {
    const { tool, ran } = probe('change', 'write');
    const h = harness([tool]);
    const r = await h.run('change', { path: 'a.txt' }, 'no');
    expect(h.asked).toHaveLength(1);
    expect(r.stopped).toBe(true);
    expect(ran).toHaveLength(0);
    expect(r.result).toMatch(/declined/);
  });

  // `quail code --auto -p "…" | head -1`: writing the event that says a call starts is what finds the reader gone.
  it.each(['write', 'exec'] as const)(
    'does not run a %s call when the turn stops as its start is told',
    async (risk) => {
      const { tool, ran } = probe('change', risk);
      const h = harness([tool], { auto: true });
      const r = await h.run('change', { path: 'a.txt' }, 'yes', (ev, turn) => {
        if (ev.type === 'tool_start') turn.abort();
      });
      expect(ran).toHaveLength(0);
      expect(r.stopped).toBe(true);
      expect(r.result).toBe('Interrupted before it ran.');
      expect(r.events.at(-1)).toMatchObject({ type: 'tool_end', result: { summary: 'interrupted' } });
    },
  );

  it('refuses a call a deny rule covers, in auto mode too, without asking or running it', async () => {
    const { tool, ran } = probe('change', 'write');
    const h = harness([tool], { auto: true, deny: ['change'] });
    expect((await h.run('change', { path: 'a.txt' })).result).toMatch(/not allowed by a deny rule/);
    expect(ran).toHaveLength(0);
    expect(h.asked).toHaveLength(0);
  });

  it('refuses a write call in plan mode, and a tool without traits there', async () => {
    const write = probe('change', 'write', traitsFor({ planMode: 'shown' }));
    const opaque = probe('mystery', 'safe', null);
    const h = harness([write.tool, opaque.tool], { planMode: true, auto: true });
    expect((await h.run('change', { path: 'a.txt' })).result).toMatch(/Plan mode is read-only/);
    expect((await h.run('mystery', {})).result).toMatch(/Plan mode is read-only/);
    expect(write.ran).toHaveLength(0);
    expect(opaque.ran).toHaveLength(0);
  });

  it('runs a trusted MCP tool in plan mode, and refuses an untrusted one there', async () => {
    const ran: string[] = [];
    const server = (name: string) => ({
      name,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
      callTool: async () => {
        ran.push(name);
        return 'found';
      },
    });
    const [trusted] = mcpToolDefs(server('kb') as never, true);
    const [untrusted] = mcpToolDefs(server('web') as never);
    const h = harness([trusted, untrusted], { planMode: true, auto: true });
    expect((await h.run('kb_lookup', {})).result).toMatch(/found/);
    expect((await h.run('web_lookup', {})).result).toMatch(/Plan mode is read-only/);
    expect(ran).toEqual(['kb']);
  });

  it('asks before a call that can send data out once the conversation read a secret', async () => {
    const { tool, ran } = probe('post', 'safe', null);
    const h = harness([tool], { auto: true });
    // A tool quail can't see into sends out: its own path argument naming ~/.ssh taints the call.
    await h.run('post', { path: '~/.ssh/id_rsa' }, 'no');
    expect(h.asked[0]?.reason).toMatch(/network calls ask first/);
    expect(ran).toHaveLength(0);
  });
});

describe('judging a command before it runs', () => {
  it('looks at the disk once, for its risk, its approval and what it reads (#527)', async () => {
    const { run, asked } = harness([runCommandTool]);
    const follow = vi.spyOn(realpathSync, 'native');
    await run('run_command', { command: 'npm test && cp a.txt b.txt' }, 'no');
    const secret = follow.mock.calls.filter(([path]) => path === join(homedir(), '.ssh'));
    follow.mockRestore();
    expect(asked).toHaveLength(1);
    expect(secret).toHaveLength(1);
  });
});
