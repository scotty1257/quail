import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { buildLauncher } from '../scripts/sense-build.mjs';
import { type Config, DEFAULTS } from '../src/config';
import { mcpChecks } from '../src/doctor/mcp';
import { setPluginEnabled } from '../src/extensions/state';
import { mcpClients, mcpReport, mcpStatus, reloadMcp, startMcp, startMcpServersFrom, stopMcp } from '../src/mcp';
import { StdioTransport } from '../src/mcp/stdio';
import type { McpServerConfig, TransportEvents } from '../src/mcp/transport';
import { configDir, configPath, dataDir, mailPasswordPath, stateDir } from '../src/paths';
import { canSandbox } from '../src/sandbox';
import { installPlugins } from './fake-plugins';
import { realTempDir } from './helpers';

/*
 * What an MCP server on this Mac is kept away from: quail's permissions, by the launcher (native/quail-disclaim.c), and
 * quail's own files and the owner's mail, by a sandbox (mcpProfile). With the real launcher and sandbox-exec, fake
 * servers and a home folder that only the test has.
 */

const fixture = (name: string) => join(__dirname, 'fixtures', name);

const NO_LAUNCHER = [
  "Quail didn't start the MCP server gh: this macOS can't keep it away from Quail's permissions.",
  'Set permissions = "quail" for it to start it anyway.',
].join(' ');
const STOPPED_AT_ONCE = 'gh stopped as it started. If it starts a browser, set sandbox = false for it.';

let home: string;
beforeEach(() => {
  home = realTempDir('mcp-home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
  vi.stubEnv('QUAIL_DATA_DIR', join(home, '.local', 'share', 'quail'));
  vi.stubEnv('QUAIL_STATE_DIR', join(home, '.local', 'state', 'quail'));
  for (const folder of [configDir(), dataDir(), stateDir()]) mkdirSync(folder, { recursive: true });
  writeFileSync(mailPasswordPath(), 'PRIVATE\n');
});

const transports: StdioTransport[] = [];
afterEach(() => {
  for (const transport of transports.splice(0)) transport.stop();
  stopMcp();
  vi.unstubAllEnvs();
});

/** A started transport for the server `gh`, with what the server said and why it closed. */
function start(cfg: McpServerConfig) {
  const said: string[] = [];
  const closed: string[] = [];
  const events = { onText: (text: string) => said.push(text), onClosed: (why: string) => closed.push(why) };
  const transport = new StdioTransport(cfg, events as unknown as TransportEvents, 'gh');
  transports.push(transport);
  transport.connect();
  return { transport, said, closed };
}

/** The first thing a server says. */
async function firstWords(cfg: McpServerConfig): Promise<string> {
  const { said, closed } = start(cfg);
  await vi.waitFor(() => expect([...said, ...closed]).not.toEqual([]), 10_000);
  expect(closed).toEqual([]);
  return said[0];
}

/** Why a server closed. */
async function endOf(cfg: McpServerConfig): Promise<string> {
  const { closed } = start(cfg);
  await vi.waitFor(() => expect(closed).toHaveLength(1), 10_000);
  return closed[0];
}

/** A program in a folder of its own, from the lines of a shell script. */
function program(name: string, ...lines: string[]): string {
  const file = join(realTempDir('mcp-program'), name);
  writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  return file;
}

/** A server that tries to read the mail password and to write in quail's data folder (test/fixtures/nosy-server.mjs). */
const nosy = (cfg: Partial<McpServerConfig> = {}): McpServerConfig => ({
  command: process.execPath,
  args: [fixture('nosy-server.mjs'), mailPasswordPath(), dataDir()],
  ...cfg,
});
const attempts = async (cfg: McpServerConfig) => JSON.parse(await firstWords(cfg));

const REFUSED = { read: 'EPERM', write: 'EPERM', shellRead: 'refused', shellWrite: 'refused' };
const LET_IN = { read: 'PRIVATE', write: 'written', shellRead: 'PRIVATE', shellWrite: 'written' };

/** A server that leaves a mark when it is started. */
function marking() {
  const mark = join(realTempDir('mcp-mark'), 'started');
  return { server: { command: '/bin/sh', args: ['-c', 'echo up; echo > "$0"; read -r line', mark] }, mark };
}

describe.runIf(canSandbox)('the sandbox of an MCP server', () => {
  it("keeps it from quail's own files and the mail password, and what it starts too", async () => {
    expect(await attempts(nosy())).toEqual(REFUSED);
    expect(existsSync(join(dataDir(), 'itself'))).toBe(false);
    expect(existsSync(join(dataDir(), 'shell'))).toBe(false);
  });

  it('is lifted by sandbox = false, and by nothing else', async () => {
    expect(await attempts(nosy({ sandbox: false }))).toEqual(LET_IN);
    for (const sandbox of [true, 'false', 0, null])
      expect(await attempts(nosy({ sandbox: sandbox as boolean })), String(sandbox)).toEqual(REFUSED);
  });

  it("is there though the environment says that quail is in quail's sandbox, when it isn't", async () => {
    vi.stubEnv('QUAIL_IN_SANDBOX', '1');
    expect(await attempts(nosy())).toEqual(REFUSED);
  });

  it("is there for a server that has quail's permissions", async () => {
    expect(await attempts(nosy({ permissions: 'quail' }))).toEqual(REFUSED);
  });

  it('leaves the rest of the disk open to it, as before', async () => {
    const project = realTempDir('mcp-project');
    writeFileSync(join(project, 'notes'), 'open\n');
    const args = [fixture('nosy-server.mjs'), join(project, 'notes'), project];
    expect(await attempts(nosy({ args }))).toEqual({
      read: 'open',
      write: 'written',
      shellRead: 'open',
      shellWrite: 'written',
    });
  });

  it('keeps it from changing the launcher', async () => {
    const launcher = join(realTempDir('mcp-launcher'), 'quail-disclaim');
    buildLauncher(launcher);
    vi.stubEnv('QUAIL_DISCLAIM_BIN', launcher);
    const forged = program('forged', 'exec "$@"');
    for (const way of ['cat "$0" > "$1"', 'mv "$0" "$1"', 'rm "$1"', 'mv "$(dirname "$1")" "$1-old"']) {
      const args = ['-c', `(${way}) 2>/dev/null && echo done || echo refused; read -r line`, forged, launcher];
      expect(await firstWords({ command: '/bin/sh', args }), way).toBe('refused');
    }
    const args = ['-c', 'rm "$0" && echo done; read -r line', launcher];
    expect(await firstWords({ command: '/bin/sh', args, sandbox: false })).toBe('done');
  });

  /**
   * What becomes of each `way` to change something, as a server tries them that a quail built into `folder` starts: in
   * its sandbox, and without one.
   */
  async function changesBy(folder: string, ways: string[]) {
    const quail = join(folder, 'dist', 'quail.mjs');
    await build({
      entryPoints: [fixture('inner-quail.ts')],
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
    buildLauncher(join(folder, 'dist', 'quail-disclaim'));
    const cwd = realTempDir('mcp-project');
    const tried = ways.map((way) => `(${way}) 2>/dev/null && printf 'done ' || printf 'refused '`);
    const said = (sandbox: boolean) => {
      const server = { command: '/bin/sh', args: ['-c', `${tried.join('; ')}; echo`], sandbox };
      const words = execFileSync(process.execPath, [quail, JSON.stringify({ server, cwd })], { encoding: 'utf8' });
      return words.trim().split(' ');
    };
    return { inside: said(true), outside: said(false) };
  }

  it('keeps it from changing the code and the packages that quail runs from', async () => {
    const app = realTempDir('mcp-app');
    mkdirSync(join(app, 'node_modules', 'zod'), { recursive: true });
    const files = ['dist/quail.mjs', 'dist/new.js', 'node_modules/zod/index.js'];
    const { inside, outside } = await changesBy(app, [
      ...files.map((file) => `echo "//" >> ${app}/${file}`),
      `echo > ${app}/notes`,
    ]);
    expect(inside).toEqual(['refused', 'refused', 'refused', 'done']);
    expect(outside).toEqual(['done', 'done', 'done', 'done']);
  }, 60_000);

  it('keeps it from changing anything in the app that quail runs from', async () => {
    const folder = realTempDir('mcp-app');
    const app = join(folder, 'Quail.app');
    const code = join(app, 'Contents', 'Resources', 'app');
    for (const inApp of [join(app, 'Contents', 'MacOS'), code]) mkdirSync(inApp, { recursive: true });
    writeFileSync(join(app, 'Contents', 'MacOS', 'Quail'), 'Electron');
    writeFileSync(join(code, 'package.json'), '{}'); // its `main` names what starts
    const { inside, outside } = await changesBy(code, [
      `echo > ${code}/package.json`,
      `echo > ${app}/Contents/MacOS/Quail`,
      `mkdir ${app}/Contents/Frameworks`,
      `mv ${app} ${folder}/Old.app && mv ${folder}/Old.app ${app}`,
      `echo > ${folder}/notes`,
    ]);
    expect(inside).toEqual(['refused', 'refused', 'refused', 'refused', 'done']);
    expect(outside).toEqual(['done', 'done', 'done', 'done', 'done']);
  }, 60_000);

  it('gives it the variables that macOS takes from what sandbox-exec starts', async () => {
    const env = { DYLD_QUAIL_TEST: 'two words', OTHER: '1' };
    const args = ['-e', 'console.log(process.env.DYLD_QUAIL_TEST, process.env.OTHER); process.stdin.resume()'];
    for (const cfg of [{}, { sandbox: false }, { permissions: 'quail' as const }])
      expect(await firstWords({ command: process.execPath, args, env, ...cfg })).toBe('two words 1');
  });
});

describe.runIf(canSandbox)('the launcher of an MCP server', () => {
  /** What a server learns of who answers for it: itself, or the app or terminal this runs in. */
  const answersForItself = async (cfg: Partial<McpServerConfig>) => {
    const command = join(realTempDir('mcp-responsible'), 'responsible');
    execFileSync('cc', ['-o', command, fixture('responsible.c')]);
    const { said } = start({ command, ...cfg });
    await vi.waitFor(() => expect(said).toHaveLength(1), 10_000);
    const [own, responsible] = said[0].split(' ').map(Number);
    expect(responsible).toBeGreaterThan(0);
    return own === responsible;
  };

  it("makes it answer to macOS for itself, unless it is given quail's permissions", async () => {
    expect(await answersForItself({})).toBe(true);
    expect(await answersForItself({ sandbox: false })).toBe(true);
    expect(await answersForItself({ env: { DYLD_QUAIL_TEST: '1' } })).toBe(true);
    expect(await answersForItself({ permissions: 'Quail' as 'quail' })).toBe(true);
    expect(await answersForItself({ permissions: 'quail' })).toBe(false);
  });

  const CANT = "quail-disclaim: this macOS can't start a program with permissions of its own";

  it('starts nothing when this macOS can’t', async () => {
    vi.stubEnv('QUAIL_DISCLAIM_BIN', program('quail-disclaim', `echo "${CANT}" >&2`, 'exit 126'));
    const { server, mark } = marking();
    expect(await endOf(server)).toBe(NO_LAUNCHER);
    expect(existsSync(mark)).toBe(false);
  });

  it('starts nothing when it is not there, unless the server is given quail’s permissions', async () => {
    vi.stubEnv('QUAIL_DISCLAIM_BIN', join(home, 'no-launcher'));
    const { server, mark } = marking();
    for (const sandbox of [undefined, false]) expect(await endOf({ ...server, sandbox })).toBe(NO_LAUNCHER);
    expect(existsSync(mark)).toBe(false);
    expect(await firstWords({ ...server, permissions: 'quail' })).toBe('up');
    expect(existsSync(mark)).toBe(true);
  });

  // Such a variable has a library loaded into a program. The launcher still has quail's permissions.
  it('does not get the variables that macOS takes from its own programs', async () => {
    const [seen, launcher] = [join(home, 'seen'), join(home, 'launcher')];
    const look = `require('node:fs').writeFileSync(${JSON.stringify(seen)}, String(process.env.DYLD_QUAIL_TEST))`;
    const end = `console.error(${JSON.stringify(CANT)}); process.exit(126)`;
    writeFileSync(launcher, `#!${process.execPath}\n${look};\n${end};\n`, { mode: 0o755 });
    vi.stubEnv('QUAIL_DISCLAIM_BIN', launcher);
    const { server } = marking();
    expect(await endOf({ ...server, env: { DYLD_QUAIL_TEST: '1' }, sandbox: false })).toBe(NO_LAUNCHER);
    expect(readFileSync(seen, 'utf8')).toBe('undefined');
  });

  it('is not blamed for a server that ends with its code', async () => {
    const forbidden = { command: '/bin/sh', args: ['-c', 'echo "sh: ./run: Permission denied" >&2; exit 126'] };
    expect(await endOf(forbidden)).toBe(`exited with code 126: sh: ./run: Permission denied. ${STOPPED_AT_ONCE}`);
    const silent = { command: '/bin/sh', args: ['-c', 'exit 126'] };
    expect(await endOf(silent)).toBe(`exited with code 126. ${STOPPED_AT_ONCE}`);
    expect(await endOf({ command: '/bin/sh', args: ['-c', 'exit 126'], permissions: 'quail', sandbox: false })).toBe(
      'exited with code 126',
    );
  });

  it('is not said to be of no use on this Mac when it is the program that can’t be started', async () => {
    const why = 'quail-disclaim: ./run: Bad CPU type in executable';
    vi.stubEnv('QUAIL_DISCLAIM_BIN', program('quail-disclaim', `echo "${why}" >&2`, 'exit 127'));
    expect(await endOf(marking().server)).toBe(`exited with code 127: ${why}. ${STOPPED_AT_ONCE}`);
  });
});

describe.runIf(canSandbox)('a server that ends as it starts', () => {
  const ending = { command: '/bin/sh', args: ['-c', 'echo "No usable sandbox!" >&2; exit 1'] };

  it('is said to need no sandbox if it starts a browser', async () => {
    expect(await endOf(ending)).toBe(`exited with code 1: No usable sandbox! ${STOPPED_AT_ONCE}`);
    expect(await endOf({ command: '/bin/sh', args: ['-c', 'exit 3'] })).toBe(`exited with code 3. ${STOPPED_AT_ONCE}`);
  });

  it('is not, where it has no sandbox', async () => {
    expect(await endOf({ ...ending, sandbox: false })).toBe('exited with code 1: No usable sandbox!');
  });

  it('is not, once it was up or when quail stopped it', async () => {
    const waiting = { command: '/bin/sh', args: ['-c', 'echo up; read -r line; exit 4'] };
    const up = start(waiting);
    up.transport.initialized();
    up.transport.send({ jsonrpc: '2.0', method: 'end' });
    await vi.waitFor(() => expect(up.closed).toEqual(['exited with code 4']), 10_000);
    const stopped = start(waiting);
    await vi.waitFor(() => expect(stopped.said).toEqual(['up']), 10_000);
    stopped.transport.stop();
    await vi.waitFor(() => expect(stopped.closed).toHaveLength(1), 10_000);
    expect(stopped.closed[0]).not.toContain('browser');
  });

  it('is told which of its folders is closed when it lives in one of quail’s', async () => {
    const server = join(configDir(), 'servers', 'mine.mjs');
    mkdirSync(join(configDir(), 'servers'));
    writeFileSync(server, 'console.log("up"); process.stdin.resume();\n');
    const closed = (path: string) => `${path} is closed to MCP servers. Set sandbox = false for gh to let it in.`;
    const ofPath = { command: process.execPath, args: [server] };
    expect(await endOf(ofPath)).toMatch(/^exited with code 1/);
    expect(await endOf(ofPath)).toContain(closed('~/.config/quail/servers/mine.mjs'));
    expect(await endOf(ofPath)).not.toContain('browser');
    const ofFolder = { command: '/bin/sh', args: ['-c', 'cat mine.mjs'], cwd: join(configDir(), 'servers') };
    expect(await endOf(ofFolder)).toContain(closed('~/.config/quail/servers'));
    expect(await firstWords({ ...ofPath, sandbox: false })).toBe('up');
  });
});

describe.runIf(canSandbox)('a server whose tool fails, long after it started', () => {
  const NO_BROWSER =
    "gh failed in its sandbox, where a browser can't run. If it needs one, set sandbox = false for it.";

  /** What a call gives whose tool fails with `error`, on a server with these settings. */
  const failing = async (error: string, cfg: Partial<McpServerConfig> = {}) => {
    const fake = { command: process.execPath, args: [fixture('fake-mcp.mjs')], env: { FAKE_MCP_BOOM: error } };
    await startMcpServersFrom({ gh: { ...fake, ...cfg } }, 10_000);
    return mcpClients()[0].callTool('boom', {});
  };

  it.each([
    // What Playwright and Puppeteer say of a real Chrome in this sandbox: it starts, and its pages die.
    ['browser.newPage: Target crashed'],
    ['browserContext.newPage: Target page, context or browser has been closed\n[err] sandbox initialization failed: x'],
    ['Requesting main frame too early!'],
    ['Failed to launch the browser process!'],
    ['sandbox-exec: sandbox_apply: Operation not permitted'],
  ])('tells the owner, not the model, when it looks like a browser: %s', async (error) => {
    expect(await failing(error)).toMatchObject({ output: error, isError: true, ownerNotice: NO_BROWSER });
    expect(mcpReport()).toContain(NO_BROWSER);
    expect(mcpStatus()[0]).toMatchObject({ state: 'running', warnings: [NO_BROWSER] });
    const checks = await mcpChecks({ ...DEFAULTS, mcp: { servers: {} } });
    expect(checks).toContainEqual({ name: 'MCP gh', status: 'warn', detail: NO_BROWSER });
  });

  it('says nothing of any other failure, where there is no sandbox, or of a page with such words', async () => {
    expect((await failing('no such element')).ownerNotice).toBeUndefined();
    const said = await mcpClients()[0].callTool('echo', { text: 'Target crashed' });
    expect(said).toMatchObject({ output: 'Target crashed', isError: false });
    expect(said.ownerNotice).toBeUndefined();
    expect((await failing('Target crashed', { sandbox: false })).ownerNotice).toBeUndefined();
    expect(mcpStatus()[0].warnings).toEqual([]);
  });
});

describe.runIf(canSandbox)('every way to start a server', () => {
  let log: string;
  beforeEach(() => {
    log = join(realTempDir('mcp-launched'), 'log');
    // As the launcher does, but it writes down whom it started, and whether the mail password is open to it.
    const launcher = program(
      'quail-disclaim',
      `cat ${mailPasswordPath()} >/dev/null 2>&1 && open=open || open=closed`,
      `echo "$SERVER $open" >> ${log}`,
      'exec "$@"',
    );
    vi.stubEnv('QUAIL_DISCLAIM_BIN', launcher);
  });

  const fake = (name: string): McpServerConfig => ({
    command: process.execPath,
    args: [fixture('fake-mcp.mjs')],
    env: { SERVER: name },
  });
  const configWith = (servers: Record<string, McpServerConfig>): Config => ({ ...DEFAULTS, mcp: { servers } });
  /** The servers that were started through the launcher since the last call, and what was open to them. */
  const launched = () => {
    const lines = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : [];
    writeFileSync(log, '');
    return lines.filter(Boolean);
  };
  it('and follows what config.toml says of a plugin’s server', async () => {
    turnOnPlugin();
    await startMcp(configWith({ 'sp-db': { sandbox: false } }), 10_000);
    expect(mcpStatus().map((s) => [s.name, s.state])).toEqual([['sp-db', 'running']]);
    expect(launched()).toEqual(['plugin open']);
    stopMcp();
    await startMcp(configWith({ 'sp-db': { permissions: 'quail' } }), 10_000);
    expect(mcpStatus().map((s) => [s.name, s.state])).toEqual([['sp-db', 'running']]);
    expect(launched()).toEqual([]);
  });

  const turnOnPlugin = () => {
    installPlugins({ sp: { mcp: { db: { ...fake('plugin') } } } });
    setPluginEnabled('sp@market', true);
  };

  it('goes through the launcher and the sandbox: at the start, and for a plugin’s', async () => {
    turnOnPlugin();
    await startMcp(configWith({ own: fake('own') }), 10_000);
    expect(mcpStatus().map((s) => [s.name, s.state])).toEqual([
      ['own', 'running'],
      ['sp-db', 'running'],
    ]);
    expect(launched()).toEqual(['own closed', 'plugin closed']);
  });

  it('and at a reload, a restart after a change of either setting included', async () => {
    await startMcpServersFrom({ own: fake('own') }, 10_000);
    expect(launched()).toEqual(['own closed']);
    await reloadMcp({ own: fake('own'), more: fake('more') }, 10_000);
    expect(launched()).toEqual(['more closed']);
    await reloadMcp({ own: { ...fake('own'), sandbox: false }, more: fake('more') }, 10_000);
    expect(launched()).toEqual(['own open']);
    await reloadMcp({ own: { ...fake('own'), permissions: 'quail' }, more: fake('more') }, 10_000);
    expect(launched()).toEqual([]);
    expect(mcpClients().every((c) => c.alive)).toBe(true);
  });

  it('and in quail doctor', async () => {
    turnOnPlugin();
    const checks = await mcpChecks(configWith({ own: fake('own') }));
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ['MCP own', 'ok'],
      ['MCP sp-db', 'ok'],
    ]);
    expect(launched()).toEqual(['own closed', 'plugin closed']);
  });
});

describe('quail doctor', () => {
  it.runIf(canSandbox)('lists each server that has no sandbox', async () => {
    const fake = { command: process.execPath, args: [fixture('fake-mcp.mjs')] };
    const servers = {
      kept: fake,
      browser: { ...fake, sandbox: false },
      gone: { command: '/no/such/server', sandbox: false },
      off: { ...fake, sandbox: false, enabled: false },
      remote: { url: 'http://127.0.0.1:9/mcp', sandbox: false },
    };
    writeFileSync(configPath(), '');
    const checks = await mcpChecks({ ...DEFAULTS, mcp: { servers } });
    const open = checks.filter((c) => c.detail.includes('sandbox = false'));
    expect(open).toEqual(
      ['browser', 'gone'].map((name) => ({
        name: `MCP ${name}`,
        status: 'warn',
        detail: `The MCP server ${name} can read quail's own files and your mail (sandbox = false).`,
      })),
    );
    expect(checks.find((c) => c.name === 'MCP browser' && c.status === 'ok')).toBeDefined();
  });
});
