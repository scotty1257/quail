// Runs the staged helper the way a Finder-launched app would: from a relocated copy under a path with spaces, with
// only PATH in the environment, from a working directory of its own (issue #116). Exits non-zero when any check fails.
// Run `node scripts/bundle-helper.mjs` first.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const staged = join(repo, 'dist', 'helper');
const bundle = join(tmpdir(), 'quail spike bundle');
const workdir = join(tmpdir(), 'quail spike dir');

rmSync(bundle, { recursive: true, force: true });
rmSync(workdir, { recursive: true, force: true });
cpSync(staged, bundle, { recursive: true });
mkdirSync(workdir, { recursive: true });

const run = spawnSync(join(bundle, 'run.sh'), [], {
  cwd: workdir,
  env: { PATH: '/usr/bin:/bin' },
  timeout: 60_000,
  encoding: 'utf8',
});

const failures = [];
const { checks, helperOk } = parseHelperLine(run.stdout ?? '');
const sizes = {
  node: sizeOf(join(bundle, 'node')),
  node_modules: sizeOf(join(bundle, 'node_modules')),
  total: sizeOf(bundle),
};

if (run.error) failures.push(`spawn failed: ${run.error.message}`);
if (run.status !== 0) failures.push(`helper exited ${run.status}${run.signal ? ` (signal ${run.signal})` : ''}`);
if (!checks) failures.push('helper printed no JSON line');
for (const [name, result] of Object.entries(checks ?? {})) {
  if (!result.ok) failures.push(`check ${name} failed: ${result.detail}`);
}
if (checks?.typescript?.ok && !insideBundle(checks.typescript.detail)) {
  failures.push(`typescript resolved outside the relocated bundle: ${checks.typescript.detail}`);
}
if (checks && !helperOk && failures.length === 0) failures.push('helper reported ok: false');

const report = {
  exitCode: run.status,
  checks,
  sizes,
  stderr: (run.stderr ?? '').split('\n').filter(Boolean),
  failures,
};
console.log(JSON.stringify(report, null, 2));

rmSync(bundle, { recursive: true, force: true });
rmSync(workdir, { recursive: true, force: true });
process.exit(failures.length === 0 ? 0 : 1);

/** The helper's one line of JSON is the last line that parses; anything else it wrote is ignored. */
function parseHelperLine(stdout) {
  const lines = stdout.split('\n').filter((line) => line.startsWith('{'));
  for (const line of lines.reverse()) {
    try {
      const parsed = JSON.parse(line);
      return { checks: parsed.checks, helperOk: parsed.ok };
    } catch {
      // Keep looking: an earlier line may be the one the helper meant.
    }
  }
  return { checks: undefined, helperOk: false };
}

/** The typescript check's detail is the resolved path, which must lie inside the relocated bundle. */
function insideBundle(resolved) {
  return resolved.startsWith(realpathSync(bundle) + sep);
}

/** Size in KB as `du -sk` reports it. */
function sizeOf(path) {
  return Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split('\t')[0]);
}
