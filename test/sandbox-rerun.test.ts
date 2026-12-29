import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { canSandbox } from '../src/sandbox';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { sandboxDenial } from '../src/tools/sandboxdenial';
import { runCommandTool } from '../src/tools/shell';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/**
 * The rerun dialog end to end: an auto-mode code session whose run_command is the real tool's definition with a fake
 * run that reports a sandbox block whenever it is sandboxed. Where there is no sandbox, auto mode asks before an install
 * for the whole machine runs at all.
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('rerun-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let home: string;
let project: string;
/** Each run: the command and whether it was sandboxed. */
let runs: { command: string; sandboxed: boolean }[];
/** The sandbox each run was given, as it was told. */
let sandboxes: ToolContext['sandbox'][];
/** What the sandbox stopped the command from writing or opening. */
let blockedPath: string;
/** What quail can't place of it. */
let unclear: string | undefined;
/** What it says of a change that quail can't place. */
let changed: string | undefined;
beforeEach(() => {
  fake.reset();
  runs = [];
  sandboxes = [];
  blockedPath = '/opt/homebrew/lib/node_modules/node-gyp';
  unclear = undefined;
  changed = undefined;
  home = realTempDir('rerun-home');
  project = join(home, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, '.zshrc'), 'export OPENAI_API_KEY=sk-secret\n');
  stubHome(home);
  vi.stubEnv('PATH', '/usr/bin:/bin');
});

const BLOCKED =
  "npm error path: '/opt/homebrew/lib/node_modules/node-gyp'\n[sandbox: quail's sandbox stopped this command]";

const fakeRun = async ({ command }: { command: string }, ctx: ToolContext): Promise<ToolResult> => {
  runs.push({ command, sandboxed: !!ctx.sandbox });
  sandboxes.push(ctx.sandbox);
  if (ctx.sandbox) return { output: `${BLOCKED}\n[exit 0]`, sandboxBlocked: { path: blockedPath, changed, unclear } };
  return { output: 'added 1 package\n[exit 0]', summary: 'exit 0' };
};

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const mkdirHome = call('run_command', { command: 'mkdir -p ../quail-test' });
const install = call('run_command', { command: 'npm install -g node-gyp 2>&1 | tail -8' });

async function session(permissions: Partial<Config['permissions']> = {}, over: Partial<Config> = {}) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: true,
    sandbox: true,
    permissions: { ...DEFAULTS.permissions, ...permissions },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
    ...over,
  };
  const s = createSession({ config, mode: 'code', cwd: project, model: 'small' });
  s.tools = s.tools.map((t) => (t.name === 'run_command' ? { ...runCommandTool, run: fakeRun as never } : t));
  return s;
}

/** Run one turn, answering every approval with `answer`; returns the approvals asked. */
async function turn(
  s: Session,
  script: Reply[],
  answer: ApprovalAnswer | ((r: ApprovalRequest) => ApprovalAnswer),
  interactive = true,
) {
  fake.script = [...script, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return typeof answer === 'function' ? answer(r) : answer;
  };
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve, interactive })) {
  }
  return asked;
}

const toolResults = (s: Session) => s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);

describe('a command that only reads', () => {
  const look = [call('run_command', { command: 'ls -la src' })];

  it('runs in the sandbox for what is private, unasked, with auto mode or without', async () => {
    for (const autoApprove of [true, false])
      expect(await turn(await session({}, { autoApprove }), look, 'no'), `${autoApprove}`).toEqual([]);
    expect(sandboxes).toEqual(['reads', 'reads']);
  });

  it('runs in it also where the owner let commands of the same program out of the sandbox', async () => {
    const s = await session();
    s.unsandboxed.push(['npm', 'install', '-g']);
    expect(await turn(s, [call('run_command', { command: 'npm ls -g' })], 'no')).toEqual([]);
    expect(sandboxes).toEqual(['reads']);
  });

  it('runs without it when the owner was asked about it, or has turned the sandbox off', async () => {
    expect(await turn(await session({ ask: ['run_command(ls*)'] }), look, 'yes')).toHaveLength(1);
    expect(await turn(await session({}, { sandbox: false }), look, 'no')).toEqual([]);
    expect(sandboxes).toEqual([false, false]);
  });
});

describe('a command the sandbox blocked', () => {
  it.runIf(canSandbox)(
    'asks the user to run it again outside the sandbox; yes reruns it and the model gets one result',
    async () => {
      const s = await session();
      const asked = await turn(s, [install], 'yes');
      expect(asked).toHaveLength(1);
      expect(asked[0].sandboxBlocked).toEqual({
        path: '/opt/homebrew/lib/node_modules/node-gyp',
        prefix: 'npm install -g',
        network: undefined,
      });
      expect(runs).toEqual([
        { command: 'npm install -g node-gyp 2>&1 | tail -8', sandboxed: true },
        { command: 'npm install -g node-gyp 2>&1 | tail -8', sandboxed: false },
      ]);
      const results = toolResults(s);
      expect(results).toHaveLength(1);
      expect(results[0]).toBe("[ran outside the sandbox with the user's approval]\nadded 1 package\n[exit 0]");
    },
  );

  it('offers no "don\'t ask again" when a PATH folder is inside the project', async () => {
    vi.stubEnv('PATH', `${join(project, 'node_modules', '.bin')}:/usr/bin:/bin`);
    const s = await session();
    const asked = await turn(s, [install], 'always');
    expect(asked[0].sandboxBlocked?.prefix).toBeUndefined();
    expect(s.unsandboxed).toEqual([]);
  });

  it.runIf(canSandbox)('keeps the hint and says the user declined when they say no', async () => {
    const s = await session();
    await turn(s, [install], { feedback: 'skip it' });
    expect(runs.map((r) => r.sandboxed)).toEqual([true]);
    const [result] = toolResults(s);
    expect(result).toContain("[sandbox: quail's sandbox stopped this command]");
    expect(result).toContain('the user declined running it outside the sandbox');
    expect(result).toContain('The user said: skip it');
  });

  it.runIf(canSandbox)(
    '"don\'t ask again" runs later commands with that prefix outside the sandbox from the start',
    async () => {
      const s = await session();
      await turn(s, [install], 'always');
      runs = [];
      const asked = await turn(
        s,
        [
          call('run_command', { command: 'npm install -g typescript' }),
          // Another command on the line doesn't match the prefix: sandboxed, and the dialog again.
          call('run_command', { command: 'npm install -g x && touch y' }),
        ],
        'no',
      );
      expect(runs).toEqual([
        { command: 'npm install -g typescript', sandboxed: false },
        { command: 'npm install -g x && touch y', sandboxed: true },
      ]);
      expect(asked).toHaveLength(1);
    },
  );

  it.runIf(canSandbox).each([
    {
      command: 'cargo install ripgrep',
      prefix: 'cargo install',
      output:
        'error: failed to open: /opt/x/.crates.toml\n\nCaused by:\n  failed to create directory `/opt/x`\n\nCaused by:\n  Operation not permitted (os error 1)\n',
    },
    {
      command: 'gem install rake',
      prefix: 'gem install',
      output: 'ERROR:  While executing gem ... (Errno::EPERM)\n    Operation not permitted @ dir_s_mkdir - /opt/x\n',
    },
  ])('offers "don\'t ask again" for one that gives the reason under the path: $command', async (install) => {
    const block = sandboxDenial(install.output, (path) => path.startsWith('/opt/'));
    blockedPath = block?.path ?? '';
    unclear = block?.unclear;
    const s = await session();
    const asked = await turn(s, [call('run_command', { command: install.command })], 'always');
    expect(asked.map((r) => r.sandboxBlocked)).toEqual([{ path: '/opt/x', prefix: install.prefix }]);
    expect(s.unsandboxed).toEqual([install.prefix.split(' ')]);
  });

  it.runIf(canSandbox)('asks every time about one that tried to open something private', async () => {
    blockedPath = join(home, 'Library', 'Messages');
    const s = await session();
    const asked = await turn(s, [install], 'always');
    const opened = `${blockedPath}, which holds your messages`;
    expect(asked.map((r) => r.reason)).toEqual([`it tried to open ${opened}`]);
    expect(asked[0].sandboxBlocked?.prefix).toBeUndefined();
    expect(s.unsandboxed).toEqual([]);
    expect(s.egress.taint).toBe(`ran a command that opened ${opened}`);
  });

  it.runIf(canSandbox)("asks every time about one that was refused what quail can't place", async () => {
    unclear = 'quail can\'t place "cat: chat.db: Operation not permitted"';
    const s = await session();
    const asked = await turn(s, [install], 'always');
    expect(asked.map((r) => r.reason)).toEqual([`it may have tried to open something private (${unclear})`]);
    expect(asked[0].sandboxBlocked).toMatchObject({ path: blockedPath, unclear, prefix: undefined });
    expect(s.unsandboxed).toEqual([]);
    expect(s.egress.taint).toBe('ran a command that opened what may be private');
  });

  it.runIf(canSandbox)("asks every time about one that tried to change what quail can't place", async () => {
    changed = 'rm: chat.db: Operation not permitted';
    const s = await session();
    const asked = await turn(s, [install], 'always');
    expect(asked.map((r) => r.reason)).toEqual([`it tried to change something quail can't place ("${changed}")`]);
    expect(asked[0].sandboxBlocked).toMatchObject({ path: blockedPath, changed, prefix: undefined });
    expect(s.unsandboxed).toEqual([]);
    // Nothing was read by it.
    expect(s.egress.taint).toBeUndefined();
  });

  it.runIf(canSandbox)("asks every time about one that tried to change quail's settings", async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'quail'));
    blockedPath = join(home, 'quail', 'config.toml');
    const s = await session();
    const asked = await turn(s, [install], 'always');
    expect(asked.map((r) => r.reason)).toEqual([
      `it tried to change ${blockedPath}, which says what quail may do without you`,
    ]);
    expect(asked[0].sandboxBlocked?.prefix).toBeUndefined();
    expect(s.unsandboxed).toEqual([]);
    expect(s.egress.taint).toBeUndefined();
  });

  it.runIf(canSandbox)('returns the hint without a dialog in a headless run (fail closed)', async () => {
    const s = await session();
    const asked = await turn(s, [install], 'yes', false);
    expect(asked).toEqual([]);
    expect(runs.map((r) => r.sandboxed)).toEqual([true]);
    expect(toolResults(s)[0]).toContain("[sandbox: quail's sandbox stopped this command]");
  });

  it('never runs a command a deny rule denies, prefix or not', async () => {
    const s = await session({ deny: ['run_command(npm install -g*)'] });
    s.unsandboxed.push(['npm', 'install', '-g']);
    const asked = await turn(s, [install], 'yes');
    expect(asked).toEqual([]);
    expect(runs).toEqual([]);
    expect(toolResults(s)[0]).toMatch(/not allowed by a deny rule/);
  });

  it.skipIf(!canSandbox)(
    'after a secret read, the dialog names the network and offers no "don\'t ask again"',
    async () => {
      const s = await session();
      // npm install would ask first after a taint (it uses the network); mkdir runs offline in the sandbox unasked.
      const asked = await turn(s, [call('read_file', { path: '~/.zshrc' }), mkdirHome], 'always');
      const dialog = asked.find((r) => r.sandboxBlocked);
      expect(dialog?.sandboxBlocked?.network).toMatch(/read ~\/\.zshrc/);
      expect(dialog?.sandboxBlocked?.prefix).toBeUndefined();
      expect(s.unsandboxed).toEqual([]);
    },
  );

  it.skipIf(!canSandbox)(
    'a remembered prefix still asks after a secret read, since it runs with the network',
    async () => {
      const s = await session();
      s.unsandboxed.push(['npm', 'install', '-g']);
      const answer = (r: ApprovalRequest) => (r.tool.name === 'read_file' ? 'yes' : 'no');
      const asked = await turn(s, [call('read_file', { path: '~/.zshrc' }), install], answer);
      const commandAsk = asked.filter((r) => r.tool.name === 'run_command');
      expect(commandAsk.map((r) => r.reason)).toEqual([expect.stringMatching(/so network calls ask first/)]);
      expect(commandAsk[0].sandboxBlocked).toBeUndefined();
      expect(runs).toEqual([]);
    },
  );

  // Neither command names the network, so after a taint each runs unasked in the offline sandbox; a remembered prefix
  // would run it outside the sandbox, online, so it asks instead. A prefix "don't ask again" saves is an install or
  // removal (`npm uninstall`); `make` is pushed by hand to cover a command that runs the project's code.
  it.skipIf(!canSandbox).each([
    { prefix: ['make'], command: 'make app' },
    { prefix: ['npm', 'uninstall'], command: 'npm uninstall left-pad' },
  ])(
    'a remembered prefix asks after a secret read for a command with no network of its own: $command',
    async ({ prefix, command }) => {
      const s = await session();
      s.unsandboxed.push(prefix);
      const answer = (r: ApprovalRequest) => (r.tool.name === 'read_file' ? 'yes' : 'no');
      const asked = await turn(s, [call('read_file', { path: '~/.zshrc' }), call('run_command', { command })], answer);
      const commandAsk = asked.filter((r) => r.tool.name === 'run_command');
      expect(commandAsk.map((r) => r.reason)).toEqual([
        expect.stringMatching(/~\/\.zshrc.*so network calls ask first/),
      ]);
      expect(commandAsk[0].sandboxBlocked).toBeUndefined();
      expect(runs).toEqual([]);
    },
  );
});
