// Electron main script with no window: forks probe.mjs as a utility process and prints what it reports.
// Run: npx electron scripts/desktop-spike/main.mjs (exit 0 when every check passed, 1 otherwise).
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, utilityProcess } from 'electron';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const outDir = join(repo, 'dist', 'desktop-spike');
const CHECKS = ['sqlite', 'wasm', 'hub'];

// Electron waits for an ES module main script to finish evaluating before it fires `ready`, so a top-level await on
// app.whenReady() deadlocks: everything runs from a function started by the `ready` event instead.
app.whenReady().then(run);

async function run() {
  // Bundled as scripts/build.mjs bundles the helper: dependencies stay external (node_modules).
  mkdirSync(outDir, { recursive: true });
  for (const [entry, out] of [
    ['src/desktop/hub.ts', 'hub.js'],
    ['src/config/index.ts', 'spike-config.js'],
  ]) {
    await build({
      entryPoints: [join(repo, entry)],
      outfile: join(outDir, out),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      packages: 'external',
      logLevel: 'warning',
    });
  }

  const child = utilityProcess.fork(join(here, 'probe.mjs'), [join(outDir, 'hub.js')], { stdio: 'pipe' });
  child.stdout?.on('data', (d) => process.stdout.write(`[child stdout] ${d}`));
  child.stderr?.on('data', (d) => process.stderr.write(`[child stderr] ${d}`));

  const timer = setTimeout(() => finish({ error: 'no reply in 60 s' }, 1), 60_000);
  child.on('message', (result) => finish(result));
  child.on('exit', (code) => finish({ error: `utility process exited ${code} before replying` }, 1));

  let done = false;
  function finish(result, forced) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    console.log(JSON.stringify({ electronVersion: process.versions.electron, ...result }, null, 2));
    const ok = forced === undefined && CHECKS.every((name) => result[name]?.ok);
    child.kill();
    app.exit(ok ? 0 : 1);
  }
}
