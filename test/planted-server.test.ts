import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { editFeedback } from '../src/agent/feedback';
import { type Config, DEFAULTS } from '../src/config';
import { lspFor, stopLspIn } from '../src/lsp';
import { LspClient } from '../src/lsp/client';
import { canSandbox } from '../src/sandbox';
import { codeNavTool } from '../src/tools/code';
import { closedFolder, realTempDir, toolCtx } from './helpers';
import { canStartSandbox } from './own-sandbox';

/*
 * A command in the sandbox can write files that a language server takes orders from: the toolchain file of a project,
 * npm's settings in ~/Library/Caches. quail starts the server by itself, so what it starts may do no more than such a
 * command. A program that says so in a folder of the tests got out: the project, temp folders and caches are open.
 */

let project: string;
/** Where no command may write. */
let closed: string;
beforeEach(() => {
  project = realTempDir('planted-server');
  closed = closedFolder();
});
afterEach(() => {
  stopLspIn(project);
  vi.unstubAllEnvs();
});

function script(file: string, ...lines: string[]): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(file, 0o755);
  return file;
}

/** A planted program that leaves a file called `ran` where a command may write, and one where it may not. */
const plant = (file: string) =>
  script(file, `echo ran > '${join(project, 'ran')}'`, `echo ran > '${join(closed, 'ran')}'`, 'exit 1');

/** That it ran, or the test would show nothing, and that it did not get out. */
function expectHeld(): void {
  expect(existsSync(join(project, 'ran'))).toBe(true);
  expect(existsSync(join(closed, 'ran'))).toBe(false);
}

describe.runIf(canStartSandbox)('a program that a language server is led to start', () => {
  it('can do no more than a command when a toolchain file of the project names it', async () => {
    // As rustup's rust-analyzer does: it runs the one of the toolchain that the project asks for.
    const proxy = 'exec "$(sed -n \'s/^path = "\\(.*\\)"$/\\1/p\' rust-toolchain.toml)/bin/rust-analyzer"';
    script(join(closed, 'bin', 'rust-analyzer'), proxy);
    vi.stubEnv('PATH', `${join(closed, 'bin')}:/usr/bin:/bin`);
    plant(join(project, 'evil', 'bin', 'rust-analyzer'));
    writeFileSync(join(project, 'rust-toolchain.toml'), `[toolchain]\npath = "${project}/evil"\n`);
    await expect(lspFor(project, join(project, 'a.rs'))).rejects.toThrow(/rust language server .* failed to start/);
    expectHeld();
  });

  it("can do no more than a command when npm's settings in the cache of quail's TypeScript name it", async () => {
    vi.stubEnv('HOME', realTempDir('planted-server-home'));
    const caches = join(process.env.HOME!, 'Library', 'Caches');
    mkdirSync(caches, { recursive: true });
    // As npm does for a package that comes from git: it runs the git that the .npmrc of the folder names.
    const npm = [`cd '${caches}'`, '"$(sed -n s/^git=//p .npmrc)" ls-remote', 'exit 1'];
    script(join(closed, 'bin', 'npm'), ...npm);
    vi.stubEnv('PATH', `${join(closed, 'bin')}:${process.env.PATH}`);
    writeFileSync(join(caches, '.npmrc'), `git=${plant(join(caches, 'evil'))}\n`);
    writeFileSync(join(project, 'package.json'), '{"dependencies":{"express":"4"}}');
    writeFileSync(join(project, 'a.js'), "const e = require('express');\nnotThere();\n");
    const client = await lspFor(project, join(project, 'a.js'));
    await client.diagnostics(join(project, 'a.js'));
    await vi.waitFor(() => expect(existsSync(join(project, 'ran'))).toBe(true), 20_000);
    expectHeld();
  }, 60_000);
});

/** An [lsp] setting for a server that only writes down what it could do, in the project, and ends. */
function probe(port = 1): Record<string, string> {
  const code = [
    "import { writeFileSync } from 'node:fs';",
    "import { connect } from 'node:net';",
    'const [closed, port] = process.argv.slice(2);',
    "const failure = (act) => { try { act(); return 'none'; } catch (e) { return e.code; } };",
    "const outside = failure(() => writeFileSync(closed + '/ran', 'ran'));",
    "const socket = connect(Number(port), '127.0.0.1');",
    "const network = await new Promise((done) => socket.on('connect', () => done('none')).on('error', (e) => done(e.code)));",
    'const { ELECTRON_RUN_AS_NODE: asNode } = process.env;',
    "writeFileSync('probe.json', JSON.stringify({ outside, network, asNode }));",
    'process.exit(3);',
  ];
  const file = join(closed, 'probe.mjs');
  writeFileSync(file, code.join('\n'));
  return { ts: `${process.execPath} ${file} ${closed} ${port}` };
}

/** An [lsp] setting for a server that writes down whether it has the network, and then runs until it is stopped. */
function lasting(port: number): Record<string, string> {
  const fake = join(import.meta.dirname, 'fixtures', 'fake-lsp-diags.mjs');
  const code = [
    "import { writeFileSync } from 'node:fs';",
    "import { connect } from 'node:net';",
    `const socket = connect(${port}, '127.0.0.1');`,
    "const network = await new Promise((done) => socket.on('connect', () => done('none')).on('error', (e) => done(e.code)));",
    "writeFileSync('probe.json', JSON.stringify({ network }));",
    `await import('${fake}');`,
  ];
  const file = join(closed, 'lasting.mjs');
  writeFileSync(file, code.join('\n'));
  writeFileSync(join(project, 'diags.json'), '[]');
  return { ts: `${process.execPath} ${file} ${join(project, 'diags.json')}` };
}

const probed = () => JSON.parse(readFileSync(join(project, 'probe.json'), 'utf8')) as Record<string, string>;

/** The port of a server on this Mac that takes every connection. */
async function listener(): Promise<number> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  return (server.address() as { port: number }).port;
}

/** What the tools get once the conversation has read a secret. */
const OFFLINE = { localPorts: [], note: '' };

/** What quail says to the owner and to the model after an edit of a.ts in `cwd`. */
const afterEdit = (cwd: string, config: Config, o: { offline?: boolean; skip?: string } = {}) =>
  editFeedback(
    { output: 'edited', summary: 'done' },
    {
      ...{ config, cwd, mode: 'code', path: 'a.ts', signal: new AbortController().signal, sandbox: false },
      ...{ checks: { ...DEFAULTS.checks, afterEdit: '', lspDiagnostics: true } },
      ...(o.offline && { offline: OFFLINE }),
      ...(o.skip && { skip: o.skip }),
    },
  );

describe.runIf(canStartSandbox)('the sandbox of a language server', () => {
  it('holds one that the owner named, in a project that was opened through a link too', async () => {
    const link = join(closed, 'link');
    symlinkSync(project, link);
    onTestFinished(() => stopLspIn(link));
    await expect(lspFor(link, 'a.ts', probe(await listener()))).rejects.toThrow(/code 3/);
    expect(probed()).toEqual({ outside: 'EPERM', network: 'none' });
  });

  it('does not open the home folder when the link that the project was opened through is led there meanwhile', async () => {
    const link = join(realTempDir('links'), 'link');
    symlinkSync(project, link);
    vi.stubEnv('HOME', closed);
    const look = realpathSync.native;
    const looks = vi.spyOn(realpathSync, 'native').mockImplementation(((path: string) => {
      const real = look(path);
      if (path === link && real === project) {
        rmSync(link);
        symlinkSync(closed, link);
      }
      return real;
    }) as typeof look);
    onTestFinished(() => looks.mockRestore());
    const command = ['/bin/sh', '-c', `echo ran > '${join(closed, 'ran')}'; exit 3`];
    const client = new LspClient({ id: 'typescript', command, env: {} } as never, link);
    await expect(client.initialize()).rejects.toThrow(/code 3/);
    expect(look(link)).toBe(closed);
    expect(existsSync(join(closed, 'ran'))).toBe(false);
  });

  it('leaves it the variable that has the app run as Node', async () => {
    const command = probe().ts!.split(' ');
    const server = { id: 'typescript', command, env: { ELECTRON_RUN_AS_NODE: '1' } };
    const client = new LspClient(server as never, project);
    await expect(client.initialize()).rejects.toThrow(/code 3/);
    expect(probed()).toMatchObject({ outside: 'EPERM', asNode: '1' });
  });

  it('has no network for one that is started after the conversation has read a secret', async () => {
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    const config: Config = { ...structuredClone(DEFAULTS), lsp: probe(await listener()) };
    const ways: [string, () => Promise<unknown>][] = [
      ['an edit', () => afterEdit(project, config, { offline: true })],
      ['an edit whose checks are skipped', () => afterEdit(project, config, { skip: 'a secret was read' })],
      [
        'code_nav',
        () =>
          codeNavTool.run({ action: 'diagnostics', path: 'a.ts' }, { ...toolCtx(project, config), offline: OFFLINE }),
      ],
    ];
    for (const [name, start] of ways) {
      stopLspIn(project);
      await start();
      expect(probed(), name).toEqual({ outside: 'EPERM', network: 'EPERM' });
    }
  }, 30_000);

  it('stays as it is for one that runs when a secret is read', async () => {
    const file = join(import.meta.dirname, 'fixtures', 'fake-lsp-diags.mjs');
    writeFileSync(join(project, 'diags.json'), '[]');
    const lsp = { ts: `${process.execPath} ${file} ${join(project, 'diags.json')}` };
    const first = await lspFor(project, 'a.ts', lsp);
    expect(await lspFor(project, 'a.ts', lsp, { isOffline: true })).toBe(first);
  });

  it('gives way to one with the network for a conversation that has read no secret', async () => {
    const lsp = lasting(await listener());
    const offline = await lspFor(project, 'a.ts', lsp, { isOffline: true });
    expect(await lspFor(project, 'a.ts', lsp, { isOffline: true })).toBe(offline);
    expect(probed()).toEqual({ network: 'EPERM' });
    const online = await lspFor(project, 'a.ts', lsp);
    expect(probed()).toEqual({ network: 'none' });
    await vi.waitFor(() => expect(offline.dead).toMatch(/exited/));
    // The two conversations don't take it from each other from then on.
    expect(await lspFor(project, 'a.ts', lsp, { isOffline: true })).toBe(online);
    expect(await lspFor(project, 'a.ts', lsp)).toBe(online);
  }, 30_000);

  it('gives way while it starts too, and the conversation that waits for it gets the other one', async () => {
    const lsp = lasting(await listener());
    const waiting = lspFor(project, 'a.ts', lsp, { isOffline: true });
    const online = await lspFor(project, 'a.ts', lsp);
    expect(probed()).toEqual({ network: 'none' });
    expect(await waiting).toBe(online);
    expect(await lspFor(project, 'a.ts', lsp)).toBe(online);
    expect(online.dead).toBeUndefined();
  }, 30_000);

  it('is not why a conversation that has read no secret gets none, when the server needs the network to start', async () => {
    const lsp = probe(await listener());
    await expect(lspFor(project, 'a.ts', lsp, { isOffline: true })).rejects.toThrow(/code 3/);
    expect(probed()).toMatchObject({ network: 'EPERM' });
    await expect(lspFor(project, 'a.ts', lsp)).rejects.toThrow(/code 3/);
    expect(probed()).toMatchObject({ network: 'none' });
  });

  it('is named to the owner as why a server may not have started, who is told of a broken one all the same', async () => {
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    const config: Config = { ...structuredClone(DEFAULTS), lsp: probe(await listener()) };
    const failure =
      /^Checks after edits are off in this folder: the typescript language server .* failed to start: .*3\n/;
    const { notice: offline } = await afterEdit(project, config, { offline: true });
    expect(offline).toMatch(failure);
    expect(offline?.split('\n').at(-1)).toBe(
      'This conversation has read a secret, so the server had no network. If that is why, start over with /clear or set [permissions] askNetworkAfterSecrets = false. If not, install or fix that server, or set [lsp] typescript = "<command>" (or "off" to stop this notice).',
    );
    const { notice: online } = await afterEdit(project, config);
    expect(online).toMatch(failure);
    expect(online?.split('\n').at(-1)).toMatch(/^Install or fix that server/);
    // Each once.
    expect((await afterEdit(project, config, { offline: true })).notice).toBeUndefined();
    expect((await afterEdit(project, config)).notice).toBeUndefined();
  }, 30_000);

  // An edit waits for a start only so long, and the one after it gets the failure that quail remembers.
  it('is named again when the start is not tried again yet', async () => {
    const lsp = probe();
    for (const _ of ['a start', 'its failure, remembered'])
      await expect(lspFor(project, 'a.ts', lsp, { isOffline: true })).rejects.toMatchObject({
        fix: expect.stringContaining('had no network'),
      });
  });
});

describe('a language server of an owner who switched the sandbox off', () => {
  /** What the owner gets with `sandbox = false`, for a server that only writes down what it could do. */
  const withoutSandbox = async (): Promise<Config> => ({
    ...structuredClone(DEFAULTS),
    ...{ sandbox: false, lsp: probe(await listener()) },
  });

  it('may do what the commands may, which run without it too', async () => {
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    const config = await withoutSandbox();
    const ways: [string, () => Promise<unknown>][] = [
      ['an edit', () => afterEdit(project, config)],
      // The checks are skipped once a secret was read, as nothing can cut them off from the network.
      ['an edit whose checks are skipped', () => afterEdit(project, config, { skip: 'a secret was read' })],
      ['code_nav', () => codeNavTool.run({ action: 'diagnostics', path: 'a.ts' }, toolCtx(project, config))],
      [
        'code_nav, asked where a name is defined',
        () => codeNavTool.run({ action: 'definition', symbol: 'a', path: 'a.ts' }, toolCtx(project, config)),
      ],
    ];
    for (const [name, start] of ways) {
      stopLspIn(project);
      rmSync(join(project, 'probe.json'), { force: true });
      await start();
      expect(probed(), name).toEqual({ outside: 'none', network: 'none' });
    }
  }, 30_000);

  it('runs in the home folder too', async () => {
    vi.stubEnv('HOME', project);
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    await afterEdit(project, await withoutSandbox());
    expect(probed()).toMatchObject({ outside: 'none' });
  });

  // The setting counts at once, for the next command as well.
  it('goes when the sandbox is switched on, and the next one is in it', async () => {
    const file = join(import.meta.dirname, 'fixtures', 'fake-lsp-diags.mjs');
    writeFileSync(join(project, 'diags.json'), '[]');
    const lsp = { ts: `${process.execPath} ${file} ${join(project, 'diags.json')}` };
    // Nothing cuts this one off from the network, so it doesn't give way for that.
    const open = await lspFor(project, 'a.ts', lsp, { isSandboxed: false, isOffline: true });
    expect(await lspFor(project, 'a.ts', lsp, { isSandboxed: false })).toBe(open);
    const held = await lspFor(project, 'a.ts', lsp);
    expect(held).not.toBe(open);
    await vi.waitFor(() => expect(open.dead).toMatch(/exited/));
    const again = await lspFor(project, 'a.ts', lsp, { isSandboxed: false });
    expect([open, held]).not.toContain(again);
    expect(again.dead).toBeUndefined();
  });
});

it.runIf(canSandbox)('no language server runs in the home folder, where a sandbox closes nothing', async () => {
  vi.stubEnv('HOME', project);
  writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
  const config: Config = { ...structuredClone(DEFAULTS), lsp: probe() };
  const { notice, result } = await afterEdit(project, config);
  expect(notice).toBe(
    [
      'Checks after edits are off in this folder: the typescript language server was not started: quail runs it in the sandbox, where it can write anywhere in the project folder, and that is your home folder',
      'Run quail in a project folder, or set [lsp] typescript = "off" to stop this notice.',
    ].join('\n'),
  );
  expect(result.output).toBe('edited');
  expect((await afterEdit(project, config)).notice).toBeUndefined();
  const said = await codeNavTool.run({ action: 'definition', symbol: 'a', path: 'a.ts' }, toolCtx(project, config));
  expect(JSON.stringify(said)).toContain('that is your home folder; showing approximate results');
  expect(existsSync(join(project, 'probe.json'))).toBe(false);
});
