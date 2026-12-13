// Runs the packaged Quail.app headless against a fake model and checks one chat turn comes back:
//
//   node scripts/desktop-smoke.mjs      after npm run desktop:app; exits 0 when the app printed `smoke: ok`
//
// The app runs in smoke mode (QUAIL_DESKTOP_SMOKE=1, electron/smoke.ts): no window, no Dock icon. It gets a temp HOME
// whose config.toml sends every model to test/fake-openai.ts, so nothing touches your real quail folders, keys or
// models.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** How long the app may take in all before the script stops it: smoke mode's own limit is 60 s per step. */
const RUN_LIMIT_MS = 180_000;

/**
 * The config.toml the app reads: every model on the fake server as provider `smoke`, which needs no key because it
 * is on this machine. Nothing else asks the model (memory capture and grounding are off) or starts llama-server.
 */
export function smokeConfig(base) {
  return [
    'grounding = "off"',
    'checkpoints = false',
    '',
    '[models]',
    ...['ask', 'chat', 'code', 'heavy', 'fast'].map((role) => `${role} = "smoke/fake"`),
    '',
    '[local]',
    'start = false',
    '',
    '[memory]',
    'capture = "off"',
    '',
    '[providers.smoke]',
    `baseUrl = "${base}/v1"`,
    '',
  ].join('\n');
}

/**
 * The app's whole environment: the temp HOME and quail's folders inside it, a plain PATH and zsh for the login-shell
 * read. Nothing from the shell running this script, so no exported key or ELECTRON_RUN_AS_NODE can change the run.
 */
export function smokeEnv(home) {
  return {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    TMPDIR: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    QUAIL_CONFIG_DIR: join(home, '.config', 'quail'),
    QUAIL_DATA_DIR: join(home, '.local', 'share', 'quail'),
    QUAIL_DESKTOP_SMOKE: '1',
  };
}

/** The fake OpenAI server from the tests, bundled from TypeScript into the temp folder and started on a free port. */
async function startFakeModel(repo, dir) {
  const { build } = await import('esbuild');
  const outfile = join(dir, 'fake-openai.mjs');
  await build({
    entryPoints: [join(repo, 'test', 'fake-openai.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'warning',
  });
  const { FakeOpenAI } = await import(pathToFileURL(outfile).href);
  const fake = new FakeOpenAI('openai');
  fake.script = [{ content: 'OK.' }];
  return fake.start();
}

/**
 * Runs the app's binary, echoing its output, and resolves with its exit code and whether it printed `smoke: ok`. It
 * resolves on the child's 'close', after its stdout has been read to the end: 'exit' can come first, and the last
 * line, the one that says ok, would then be missed. Tests pass their own `spawn` and `echo`.
 */
export function runApp(binary, env, o = {}) {
  const start = o.spawn ?? spawn;
  const echo = o.echo ?? ((text) => process.stdout.write(text));
  return new Promise((resolve) => {
    const child = start(binary, [], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      echo(chunk);
    });
    const timer = setTimeout(() => {
      console.error(`The app was still running after ${RUN_LIMIT_MS / 1000} seconds, so the smoke run stopped it.`);
      child.kill('SIGKILL');
    }, RUN_LIMIT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      console.error(`The app could not start: ${e.message}`);
      resolve({ code: 1, ok: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, ok: out.split('\n').some((line) => line.trim() === 'smoke: ok') });
    });
  });
}

async function main() {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const binary = join(repo, 'dist', 'Quail-darwin-arm64', 'Quail.app', 'Contents', 'MacOS', 'Quail');
  if (!existsSync(binary)) {
    console.error(`There is no ${binary}. Build it first with npm run desktop:app.`);
    process.exit(1);
  }
  const home = mkdtempSync(join(tmpdir(), 'quail-desktop-smoke-'));
  const env = smokeEnv(home);
  for (const dir of [env.TMPDIR, env.QUAIL_CONFIG_DIR, env.QUAIL_DATA_DIR]) mkdirSync(dir, { recursive: true });
  const fake = await startFakeModel(repo, home);
  let passed = false;
  try {
    writeFileSync(join(env.QUAIL_CONFIG_DIR, 'config.toml'), smokeConfig(fake.base));
    const run = await runApp(binary, env);
    const asked = fake.requests.length > 0;
    passed = run.code === 0 && run.ok && asked;
    if (passed) console.log('The packaged app ran a chat turn against the fake model.');
    else if (run.code === 0 && run.ok) console.error('The app said ok, but the fake model was never asked.');
    else console.error(`The smoke run failed (the app exited with code ${run.code}).`);
  } finally {
    fake.close();
    rmSync(home, { recursive: true, force: true });
  }
  process.exit(passed ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
