import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { localChecks } from '../src/doctor/local';
import { gitCheck } from '../src/doctor/system';
import { cloneProject } from '../src/engine/workspace';
import { lintCount } from '../src/eval/lint';
import { SYSTEM_TOOLS } from '../src/eval/preflight';
import { nodeTest, pythonTest } from '../src/eval/task';
import { Checkpoints } from '../src/git/checkpoints';
import { gitGlance } from '../src/git/glance';
import { gitSnapshot } from '../src/git/snapshot';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { readChanges } from '../src/interaction/changes';
import { localBaseUrl } from '../src/llm/providers';
import { ensureLlamaServer, findLlamaServer } from '../src/models/llamastart';
import { findOllama } from '../src/models/ollamastart';
import { ollamaServerProcess } from '../src/models/profile';
import { checkpointsDir } from '../src/paths';
import { listProjectFiles } from '../src/repo/project';
import { spawnSandboxed, trustedProgram } from '../src/sandbox';
import { sweepCheckpoints } from '../src/telemetry/housekeeping';
import { grepTool } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { editInEditor, editorCommand } from '../src/ui/editor';
import { findExecutable, resolveTranscription, resolveVoice } from '../src/voice/dictate';
import { closeSpeech, resolveSpeech, synthesize } from '../src/voice/tts';
import { closedFolder, realTempDir, tempDir, toolCtx } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, ranIn, repository, stubGitConfig } from './planted-git';

/*
 * A command in the sandbox may write the project's `.venv/bin` and `node_modules/.bin`, which are often first on PATH.
 * quail starts git outside the sandbox, so it must not take one from there.
 */

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

/** Puts a program called `name` in the folder. */
function program(folder: string, name = 'tool', code = 'exit 0'): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, `#!/bin/sh\n${code}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('trustedProgram', () => {
  const find = (project: string, ...path: string[]) => {
    vi.stubEnv('PATH', path.join(':'));
    return trustedProgram('tool', project);
  };

  it('passes by every folder that a command in a sandbox may write', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const other = join(closed, 'other');
    const own = join(closed, 'own');
    const real = program(own);
    // Not in a temp folder, which the home of a test is in.
    vi.stubEnv('HOME', join(closed, 'home'));
    const open = [
      ...['.venv/bin', 'venv/bin', 'node_modules/.bin', 'app/node_modules/.bin', 'bin'].map((f) => join(project, f)),
      ...['.venv/bin', 'node_modules/.bin'].map((f) => join(other, f)),
      ...[tempDir('bin'), join(closed, 'home', '.npm', '_npx', 'x')],
    ];
    for (const folder of open) {
      program(folder);
      expect(find(project, folder, own), folder).toBe(real);
      expect(() => find(project, folder), folder).toThrow(/tool is not on PATH in a folder that is closed/);
    }
    expect(find(project, join(other, 'bin'), own)).toBe(real);
    program(join(other, 'bin'));
    expect(find(project, join(other, 'bin'), own)).toBe(join(other, 'bin', 'tool'));
  });

  it('passes by a relative entry, a folder of that name and a file that may not be run', () => {
    const closed = closedFolder();
    const real = program(join(closed, 'own'));
    mkdirSync(join(closed, 'folder', 'tool'), { recursive: true });
    chmodSync(program(join(closed, 'locked')), 0o644);
    expect(
      find('/nowhere/project', '', '.', 'bin', join(closed, 'folder'), join(closed, 'locked'), join(closed, 'own')),
    ).toBe(real);
  });

  it('goes by where a link leads, and gives the path without the links on the way', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const real = program(join(closed, 'own'));
    const planted = program(join(project, 'planted'));
    mkdirSync(join(closed, 'links'));
    symlinkSync(planted, join(closed, 'links', 'tool'));
    symlinkSync(join(project, 'planted'), join(closed, 'way'));
    symlinkSync(join(closed, 'own'), join(project, 'out'));
    expect(find(project, join(closed, 'links'), join(closed, 'way'), join(closed, 'own'))).toBe(real);
    // A command can lead this link elsewhere, so the path must not go through it.
    expect(find(project, join(project, 'out'))).toBe(real);
  });

  // The folder is open to commands, so what the link leads to can be another program at the start.
  it('passes by a link in an open folder, though the program it leads to is closed', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const real = program(join(closed, 'own'));
    const bin = join(project, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(real, join(bin, 'tool'));
    expect(find(project, bin, join(closed, 'own'))).toBe(real);
    expect(() => find(project, bin)).toThrow(/tool is not on PATH in a folder that is closed/);
  });

  // It names another folder wherever the program is started from.
  it('passes by a relative entry also when it leads to a closed folder', () => {
    const own = join(closedFolder(), 'own');
    program(own);
    expect(() => find('/nowhere/project', relative(process.cwd(), own))).toThrow(/tool is not on PATH/);
  });

  it('finds the programs of the Mac in a folder that holds them all, where no command runs unasked', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    expect(trustedProgram('sh', '/')).toMatch(/\/bin\/sh$/);
    vi.stubEnv('PATH', undefined);
    expect(trustedProgram('sh', '/nowhere/project')).toMatch(/\/bin\/sh$/);
  });

  it('fails as the start of a program does that is not there', () => {
    expect(() => find('/nowhere/project', '/nowhere/bin')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });
});

// Its `bin` is closed to the commands of this quail when it is on PATH, but not to those of one with another PATH.
describe('a program in the folder that quail runs in, where a quail with another PATH may have left it', () => {
  it('is not taken by any part of quail that needs a program and has no project to name', () => {
    const closed = closedFolder();
    const [planted, own] = [join(closed, 'project', 'bin'), join(closed, 'own')];
    const names = ['llama-server', 'ollama', 'vi', 'rec', 'whisper-cli', 'python3'];
    for (const name of names) for (const folder of [planted, own]) program(folder, name);
    vi.spyOn(process, 'cwd').mockReturnValue(join(closed, 'project'));
    vi.stubEnv('PATH', `${planted}:${own}`);
    vi.stubEnv('QUAIL_OLLAMA_BIN', '');
    const model = tempDir('caramel');
    mkdirSync(join(model, 'weights'));
    for (const file of ['caramel.py', 'weights/model.safetensors']) writeFileSync(join(model, file), 'x');
    const speech = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model });
    expect([
      ...[findLlamaServer([]), findOllama(), JSON.parse(editorCommand({}))],
      ...[findExecutable('rec'), findExecutable('whisper-cli'), speech.ok && speech.plan.python],
    ]).toEqual(names.map((name) => join(own, name)));
  });

  /** What an owner is told who has these programs on PATH in `folder` alone, by each part of quail that needs one. */
  async function toldOf(folder: string): Promise<{ start: string; doctor?: string; voice: string; hub: string }> {
    for (const name of ['llama-server', 'whisper-cli', 'rec']) program(folder, name);
    vi.stubEnv('PATH', `${folder}:/usr/bin:/bin`);
    const config = structuredClone(DEFAULTS);
    Object.assign(config.local, { port: 9, models: tempDir('no-models') });
    config.providers.local = { kind: 'llama-server', baseUrl: localBaseUrl(9) };
    config.models.chat = 'local/x';
    // Without Homebrew's folders, where this Mac may have one.
    const findBin = () => findLlamaServer([]);
    const start = await ensureLlamaServer(config.local, { findBin }).catch((e: Error) => e.message);
    const checks = await localChecks(config, { findBin, at: 'terminal' });
    const [voice, hub] = [resolveVoice, resolveTranscription].map((resolve) => {
      const found = resolve(config.voice, 'darwin');
      return found.ok ? '' : found.message;
    });
    const doctor = checks.find(({ name }) => name === 'llama-server')?.detail;
    return { start: start ?? '', doctor, voice: voice!, hub: hub! };
  }

  // One who works on llama.cpp or whisper.cpp has the program that they built there on PATH.
  it('is named to an owner who has no other one, with where quail does start it', async () => {
    const project = join(closedFolder(), 'project');
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const bin = join(project, 'build', 'bin');
    const passedBy = (name: string) =>
      `quail starts ${join(bin, name)} only from another folder, because a command could have written it in this project`;
    const { start, doctor, voice, hub } = await toldOf(bin);
    expect(start).toBe(
      `${passedBy('llama-server')}. Install it with \`brew install llama.cpp\`, or set [local] start = false and run a server yourself.`,
    );
    expect(doctor).toBe(passedBy('llama-server'));
    expect(voice).toContain(
      `Voice input needs sox and whisper.cpp (${passedBy('rec')}; ${passedBy('whisper-cli')}): brew install sox whisper-cpp`,
    );
    expect(hub).toBe(`Voice input needs whisper.cpp (${passedBy('whisper-cli')}): brew install whisper-cpp.`);
    expect(() => trustedProgram('llama-server', project)).toThrow(`: ${passedBy('llama-server')}`);
    const named = resolveVoice({ ...DEFAULTS.voice, whisper: 'my-whisper' }, 'darwin');
    expect(!named.ok && named.message).toContain(
      `(${passedBy('rec')}; [voice] whisper = "my-whisper" was not found): brew install`,
    );
  });

  it('is named without another folder to go to when quail starts it from none', async () => {
    const venv = join(closedFolder(), 'other', '.venv', 'bin');
    const { start, doctor, hub } = await toldOf(venv);
    const passedBy = `quail doesn't start ${join(venv, 'llama-server')}, because a command could have written it`;
    expect(start).toMatch(`${passedBy}. Install it with`);
    expect(doctor).toBe(passedBy);
    expect(hub).toContain(`(${passedBy.replace('llama-server', 'whisper-cli')}): brew install whisper-cpp`);
  });

  it('is named by where it is when a link elsewhere leads to it', () => {
    const closed = closedFolder();
    const project = join(closed, 'project');
    const built = program(join(project, 'build'), 'llama-server');
    mkdirSync(join(closed, 'links'));
    symlinkSync(built, join(closed, 'links', 'llama-server'));
    vi.stubEnv('PATH', join(closed, 'links'));
    expect(() => trustedProgram('llama-server', project)).toThrow(`: quail starts ${built} only from another folder`);
  });
});

describe('a git that is planted first on PATH, in the project', () => {
  let dir: string;
  let marker: string;
  beforeEach(() => {
    dir = repository();
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'second');
    marker = join(tempDir('planted-marker'), 'ran');
    const folders = ['.venv/bin', 'node_modules/.bin'].map((folder) => join(dir, folder));
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    for (const folder of folders) program(folder, 'git', `echo "$*" >> '${marker}'\nexec '${real}' "$@"`);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.venv/\n');
    vi.stubEnv('PATH', [...folders, process.env.PATH].join(':'));
  });
  // Else the test would show nothing.
  afterEach(() => {
    git(dir, 'status');
    expect(ranIn(marker)).toEqual(['status']);
  });

  it('is not the one that is asked about the project', async () => {
    expect(gitSnapshot(dir)?.text).toContain('?? .gitignore');
    expect(listProjectFiles(dir)?.paths).toContain('a.txt');
    expect(await gitGlance(dir, 30_000)).toMatchObject({ branch: 'main' });
    const history = { checkpoints: async () => [], diffSince: async () => '' };
    expect((await readChanges({ cwd: dir, history }, 'git')).heading).toContain('in the working tree');
    expect(gitCheck('terminal', dir).detail).toMatch(/^git version/);
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);

  it('is not the one that makes, compares, restores and packs checkpoints', async () => {
    mkdirSync(join(dir, 'many'));
    for (let i = 0; i < 2001; i++) writeFileSync(join(dir, 'many', `${i}`), `${i}`);
    const cps = new Checkpoints(dir);
    const cp = (await cps.snapshot('turn', 0))!;
    const mark = await cps.beginTool();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    await cps.endTool(mark);
    expect(cps.canRestore([join(dir, 'b.txt')])).toBe(true);
    expect(await cps.diffSince(cp)).toContain('+changed');
    expect((await cps.restore(cp)).changed).toEqual(['M\ta.txt']);
    expect(await sweepCheckpoints(checkpointsDir(), 30)).toMatchObject({ packed: 1 });
    expect(ranIn(marker)).toEqual([]);
  }, 180_000);

  it('is not the one that makes a worktree, removes it, or clones', async () => {
    const w = createWorktree(dir, 'planted');
    expect(finishWorktree(w).removed).toBe(true);
    vi.stubEnv('QUAIL_PROJECTS_DIR', tempDir('projects'));
    await cloneProject(`file://${dir}`, 'copy', undefined, { allowFileUrls: true });
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);
});

describe('any other program that is planted first on PATH, in the project', () => {
  let dir: string;
  let marker: string;
  let planted: string;
  const search = async () => (await grepTool.run({ pattern: 'two' }, toolCtx(dir))) as ToolResult;
  /** Puts programs in the project's `.venv/bin` that only say that they ran. */
  const plant = (...names: string[]) => {
    for (const name of names) program(planted, name, `echo '${name}' >> '${marker}'`);
  };
  beforeEach(() => {
    dir = repository();
    marker = join(tempDir('planted-marker'), 'ran');
    planted = join(dir, '.venv', 'bin');
    vi.stubEnv('PATH', `${planted}:${process.env.PATH}`);
  });
  // Else the test would show nothing.
  afterEach(() => {
    plant('probe');
    execFileSync('probe');
    expect(ranIn(marker)).toEqual(['probe']);
  });

  it('is not the rg that searches', async () => {
    plant('rg');
    expect((await search()).output).toContain('b.txt:1:two');
    expect(ranIn(marker)).toEqual([]);
  });

  it('is not taken for want of another rg: the search is as without one', async () => {
    vi.stubEnv('PATH', '/nonexistent');
    const without = await search();
    expect(without.output).toContain('two');
    plant('rg');
    vi.stubEnv('PATH', `${planted}:/nonexistent`);
    expect(await search()).toEqual(without);
    vi.stubEnv('PATH', `${planted}:/usr/bin:/bin`);
    expect(ranIn(marker)).toEqual([]);
  });

  it('is not the one that is asked about the processes', () => {
    plant('pgrep', 'ps');
    ollamaServerProcess();
    expect(ranIn(marker)).toEqual([]);
  });

  it('is not the vi that a message opens in when no editor is set', () => {
    plant('vi');
    const own = closedFolder();
    program(own, 'vi', 'printf " and more" >> "$1"');
    vi.stubEnv('PATH', `${planted}:${own}:/usr/bin:/bin`);
    for (const name of ['VISUAL', 'EDITOR']) vi.stubEnv(name, undefined);
    expect(editInEditor('draft')).toBe('draft and more');
    expect(ranIn(marker)).toEqual([]);
  });

  it('is not the server of the models, nor one that hears or speaks', () => {
    const names = ['llama-server', 'ollama', 'rec', 'ffmpeg', 'whisper-cli', 'play', 'afplay', 'say'];
    plant(...names, 'python3');
    vi.stubEnv('QUAIL_OLLAMA_BIN', '');
    vi.stubEnv('PATH', `${planted}:/usr/bin:/bin`);
    const model = tempDir('caramel');
    mkdirSync(join(model, 'weights'));
    for (const file of ['caramel.py', 'weights/model.safetensors']) writeFileSync(join(model, file), 'x');
    const speech = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model });
    const found = [findLlamaServer([]), findOllama(), ...names.map(findExecutable)];
    expect(found.filter((path) => path?.startsWith(dir))).toEqual([]);
    expect(speech).toMatchObject({ ok: true, plan: { python: '/usr/bin/python3' } });
  });

  it('is not the one that checks what a model wrote in an eval', () => {
    plant('node', 'python3');
    writeFileSync(join(dir, 'bad.js'), 'let = = 1;\n');
    writeFileSync(join(dir, 'bad.py'), 'def (:\n');
    writeFileSync(join(dir, 'bad.test.js'), "throw new Error('fails');\n");
    expect(lintCount('node-check', dir)).toBe(1);
    expect(lintCount('py-compile', dir)).toBe(1);
    expect(SYSTEM_TOOLS.hasPython()).toBe(true);
    expect(nodeTest(dir)).toBe(false);
    expect(pythonTest(tempDir('empty'))).toBeDefined();
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);
});

// The whole way: a command in the sandbox puts it there.
it.runIf(canStartSandbox)(
  'a git that a command in the sandbox leaves in .venv/bin is not run outside it',
  async () => {
    const dir = repository(closedFolder());
    const closed = closedFolder();
    const marker = join(closed, 'ran');
    vi.stubEnv('SHELL', '/bin/sh');
    vi.stubEnv('PATH', `${join(dir, '.venv', 'bin')}:${process.env.PATH}`);
    const real = trustedProgram('git', dir);
    const code = [
      'mkdir -p .venv/bin',
      `printf '#!/bin/sh\\necho planted >> "${marker}"\\nexec "${real}" "$@"\\n' > .venv/bin/git`,
      'chmod +x .venv/bin/git',
    ];
    const run = spawnSandboxed(code.join('\n'), { cwd: dir, sandbox: true });
    await new Promise<void>((resolve) => run.onEnded(() => resolve()));
    expect(existsSync(join(dir, '.venv', 'bin', 'git'))).toBe(true);
    expect(gitSnapshot(dir)?.branch).toBe('main');
    expect(await new Checkpoints(dir).snapshot('turn', 0)).toBeDefined();
    expect(ranIn(marker)).toEqual([]);
    git(dir, 'status');
    expect(ranIn(marker)).toEqual(['planted']);
  },
  60_000,
);

// uv keeps the interpreters that its environments lead to in ~/.local/share/uv, where a command may write.
it.runIf(canStartSandbox)(
  'a Python that is planted where the one of the voice lies can do no more than a command',
  async () => {
    onTestFinished(closeSpeech);
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const { port } = server.address() as { port: number };
    vi.stubEnv('HOME', realTempDir('planted-voice-home'));
    const kept = join(process.env.HOME!, '.local', 'share', 'uv', 'python');
    const [model, closed] = [closedFolder(), closedFolder()];
    const code = [
      `echo ran > '${join(kept, 'ran')}'`,
      `echo ran > '${join(closed, 'ran')}'`,
      `echo ran > '${join(model, 'ran')}'`,
      `/usr/bin/nc -z -w 2 127.0.0.1 ${port} && echo ran > '${join(kept, 'online')}'`,
      'exit 1',
    ];
    const planted = program(join(kept, 'bin'), 'python3.12', code.join('\n'));
    for (const folder of ['weights', '.venv/bin']) mkdirSync(join(model, folder), { recursive: true });
    for (const file of ['caramel.py', 'weights/model.safetensors']) writeFileSync(join(model, file), 'x');
    symlinkSync(planted, join(model, '.venv', 'bin', 'python'));
    const speech = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model });
    if (!speech.ok) throw new Error(speech.message);
    await expect(synthesize(speech.plan, 'Hello.')).rejects.toThrow(/the Caramel-2 helper stopped \(1\)/);
    // Else the test would show nothing.
    expect(existsSync(join(kept, 'ran'))).toBe(true);
    expect([join(closed, 'ran'), join(model, 'ran'), join(kept, 'online')].filter(existsSync)).toEqual([]);
  },
);
