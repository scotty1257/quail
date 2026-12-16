import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LspClient } from '../src/lsp/client';
import { findServer, quailTypeScript, runtimeEnv, SERVERS } from '../src/lsp/find';
import { serverFor } from '../src/lsp/servers';

const ts = SERVERS.find((s) => s.id === 'typescript');
if (!ts) throw new Error('no typescript server spec');

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const fakeBin = (dir: string, name: string) => {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, '#!/bin/sh\nexit 0\n');
  chmodSync(p, 0o755);
  return p;
};

/** A `typescript` package at `version` under `dir`/node_modules, with its .bin/tsc launcher. */
const typescriptPackage = (dir: string, version: string) => {
  mkdirSync(join(dir, 'node_modules', 'typescript', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, 'node_modules', 'typescript', 'bin', 'tsc'), '');
  return fakeBin(join(dir, 'node_modules', '.bin'), 'tsc');
};

const trustAll = () => true;
const trustNone = () => false;

describe('choosing a TypeScript language server', () => {
  const realResolve = quailTypeScript.packageJson;
  let pathDir: string;
  let tsls: string;
  beforeEach(() => {
    pathDir = tmp('quail-lspfind-path-');
    tsls = fakeBin(pathDir, 'typescript-language-server');
    vi.stubEnv('PATH', pathDir);
  });
  afterEach(() => {
    quailTypeScript.packageJson = realResolve;
    vi.unstubAllEnvs();
  });

  it("prefers the project's own TypeScript 7 server once it may run", () => {
    const dir = tmp('quail-lspfind-proj-');
    const tsc = typescriptPackage(dir, '7.1.0');
    expect(findServer(ts, dir, trustAll)).toEqual([tsc, '--lsp', '--stdio']);
    // Untrusted, TypeScript 7 has no tsserver for typescript-language-server, so quail's own TypeScript 7 serves.
    expect(findServer(ts, dir, trustNone)?.[0]).toBe(process.execPath);
  });

  it('uses typescript-language-server when the project has its own typescript package', () => {
    const dir = tmp('quail-lspfind-proj-');
    typescriptPackage(dir, '5.9.3');
    expect(findServer(ts, dir, trustAll)).toEqual([tsls, '--stdio']);
  });

  it("falls back to quail's own TypeScript 7 when the project has no typescript", () => {
    // typescript-language-server can't start without a typescript package in the project (eval: no diagnostics).
    const dir = tmp('quail-lspfind-proj-');
    const command = findServer(ts, dir, trustNone);
    expect(command?.[0]).toBe(process.execPath);
    expect(command?.[1]).toMatch(/node_modules[/\\]typescript[/\\]bin[/\\]tsc$/);
    expect(command?.slice(2)).toEqual(['--lsp', '--stdio']);
  });

  it("uses quail's own TypeScript 7 when the project's typescript has no language server to run", () => {
    vi.stubEnv('PATH', tmp('quail-lspfind-empty-'));
    const dir = tmp('quail-lspfind-proj-');
    typescriptPackage(dir, '5.9.3');
    expect(findServer(ts, dir, trustAll)?.[0]).toBe(process.execPath);
  });

  it("skips quail's own TypeScript when it is older than 7 or missing", () => {
    const dir = tmp('quail-lspfind-proj-');
    const old = tmp('quail-lspfind-old-');
    typescriptPackage(old, '5.9.3');
    quailTypeScript.packageJson = () => join(old, 'node_modules', 'typescript', 'package.json');
    expect(findServer(ts, dir, trustAll)).toEqual([tsls, '--stdio']);
    quailTypeScript.packageJson = () => {
      throw new Error("Cannot find module 'typescript/package.json'");
    };
    expect(findServer(ts, dir, trustAll)).toEqual([tsls, '--stdio']);
  });

  it("runs quail's own TypeScript 7 as Node inside the desktop app, whose executable is Electron's", () => {
    const dir = tmp('quail-lspfind-proj-');
    const electron = { execPath: process.execPath, versions: { electron: '39.2.0' } };
    const node = { execPath: process.execPath, versions: {} };
    const inApp = serverFor('a.ts', dir, {}, electron);
    expect(inApp?.command[0]).toBe(process.execPath);
    expect(inApp?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    // Under Node, and for a server that isn't quail's own executable, nothing is added.
    expect(serverFor('a.ts', dir, {}, node)?.env).toBeUndefined();
    expect(runtimeEnv(['/opt/homebrew/bin/gopls'], electron)).toEqual({});
    expect(runtimeEnv([process.execPath, 'tsc'], node)).toEqual({});
  });

  it('lets an [lsp] override win over every automatic choice', () => {
    const dir = tmp('quail-lspfind-proj-');
    typescriptPackage(dir, '7.1.0');
    expect(serverFor('a.ts', dir, { typescript: 'my-server --stdio' })?.command).toEqual(['my-server', '--stdio']);
    expect(serverFor('a.ts', dir, { ts: 'off' })).toBeUndefined();
  });
});

describe('starting a language server', () => {
  it("adds the resolved server's own variables to its environment", async () => {
    const script = 'process.stderr.write(String(process.env.ELECTRON_RUN_AS_NODE)); process.exit(0)';
    const client = new LspClient(
      { id: 'probe', command: [process.execPath, '-e', script], env: { ELECTRON_RUN_AS_NODE: '1' } },
      tmp('quail-lsp-env-'),
    );
    const deadline = Date.now() + 10_000;
    while (!(client.dead && client.stderr) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(client.stderr).toBe('1');
  });
});
