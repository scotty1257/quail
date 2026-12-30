import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { type Config, DEFAULTS } from '../src/config';
import type { ToolContext } from '../src/tools/registry';

/**
 * Helpers that test files used to copy between each other. The global setup (test/setup.ts) already gives every file
 * a temp HOME; these are for a test that needs a folder or a home of its own.
 */

/** A fresh temp folder named `quail-<name>-…`. */
export const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `quail-${name}-`));

/**
 * A fresh temp folder by its real path. macOS temp folders sit under /var, a symlink to /private/var, and the path
 * checks compare real paths, so a test that asserts on a path or a project root needs this form.
 */
export const realTempDir = (name: string) => realpathSync(tempDir(name));

/** What every tool's context has to say of the session's data, as in a chat that has read none of it. */
export const HOLDS_NOTHING: Pick<ToolContext, 'carries' | 'mayRead'> = {
  carries: () => ({ holds: [], background: false, shared: [] }),
  mayRead: () => true,
};

/**
 * A folder that is no temp one, gone after the test, for programs that quail is to start itself: it takes none from a
 * folder that a command in the sandbox can write in (trustedProgram in src/sandbox.ts). Nor from the one that it runs
 * in, so for the rest of the test that is a temp one, as this folder has to be in the checkout.
 */
export function closedFolder(): string {
  const dir = mkdtempSync(join(__dirname, '.closed-'));
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(realTempDir('cwd'));
  onTestFinished(() => {
    cwd.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** The files a Qwen3-TTS model folder must hold. */
export const QWEN_MODEL_FILES = ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors'];

/** A folder holding `files`, as a Qwen3-TTS model folder does. Nothing in a test ever loads it. */
export function fakeQwenModel(files = QWEN_MODEL_FILES, dir = tempDir('qwen-model')): string {
  for (const file of files) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), 'x');
  }
  return dir;
}

/**
 * For the rest of a test, a voice folder where the Qwen3-TTS voice is set up (the venv's python and the model), and a
 * sox first on PATH, so resolveSpeech accepts the default settings. Undo with vi.unstubAllEnvs.
 */
export function qwenVoice(): { dir: string; model: string; python: string; sox: string } {
  const dir = tempDir('voice');
  vi.stubEnv('QUAIL_VOICE_DIR', dir);
  const model = fakeQwenModel(QWEN_MODEL_FILES, join(dir, 'qwen3-tts', 'model'));
  const python = join(dir, 'qwen3-tts', '.venv', 'bin', 'python');
  mkdirSync(join(python, '..'), { recursive: true });
  writeFileSync(python, 'x');
  const bin = closedFolder();
  const sox = join(bin, 'sox');
  writeFileSync(sox, '#!/bin/sh\n', { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  return { dir, model, python, sox };
}

/**
 * For the rest of a test, puts a shell script in the place of git, made from the real one's path as a word for the
 * shell. Undo the PATH with vi.unstubAllEnvs.
 */
export function gitThrough(script: (real: string) => string): void {
  const bin = closedFolder();
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script(`'${real}'`)}\n`);
  chmodSync(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
}

/** The context a tool's run() gets: a project folder, a copy of the default config and a signal nobody aborts. */
export const toolCtx = (cwd: string, config: Config = structuredClone(DEFAULTS)) => ({
  cwd,
  config,
  signal: new AbortController().signal,
  ...HOLDS_NOTHING,
  firstUnseenLine: () => undefined, // as if the conversation had shown every file in full
});

/** The `[local]` table with no server behind it, for a test that lists models: the default port is the developer's. */
export const NO_LOCAL_SERVER: Config['local'] = { ...DEFAULTS.local, port: 1, start: false };

/** Make `home` the home folder, with quail's config directory inside it (undo with vi.unstubAllEnvs). */
export function stubHome(home: string) {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
}

/**
 * Calls `see` with everything Ink draws on `stdout`. Each write goes on with its callback, which tells Ink that the
 * frame is out: a box that asks something takes no answer before that (useShownFor). Ink's empty write, made only to
 * get that callback, is not a frame.
 */
export function watchWrites(stdout: NodeJS.WriteStream, see: (text: string) => void): void {
  const write = stdout.write.bind(stdout) as (...args: unknown[]) => boolean;
  stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text) see(text);
    return write(chunk, ...rest);
  }) as typeof stdout.write;
}

/** A message the owner typed, as a session stores it. */
export const typedMessage = (words: string, content = words): StoredMessage => ({
  role: 'user',
  kind: 'owner',
  content,
  ownWords: words,
});

/**
 * Shell code that waits for a file called `go` in its folder. It ends when the folder goes too, so a run that is
 * killed leaves no shell behind; a test that fails lets it go in `afterEach`.
 */
export const WAIT_FOR_GO = 'while [ -d "$PWD" ] && [ ! -e go ]; do sleep 0.05; done';
