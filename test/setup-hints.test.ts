import { mkdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import type { ToolResult } from '../src/tools/registry';
import { cdHint, serverHint, setupHints } from '../src/tools/setuphints';
import { runCommandTool } from '../src/tools/shell';
import { HOLDS_NOTHING, realTempDir } from './helpers';

describe('run_command', () => {
  it('appends the hint to the output, whatever the exit code', async () => {
    const ctx = {
      cwd: realTempDir('hints'),
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      ...HOLDS_NOTHING,
    };
    const line = 'npm error npx canceled due to missing packages and no YES option: ["cowsay@1.6.0"]';
    const r = (await runCommandTool.run({ command: `echo '${line}'` }, ctx)) as ToolResult;
    expect(r.output).toContain('[hint: Use `npx --yes cowsay` or add it as a dev dependency.]\n[exit 0]');
  });

  it('tells the model to background a server that a foreground run timed out on', async () => {
    const ctx = {
      cwd: realTempDir('server'),
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      ...HOLDS_NOTHING,
    };
    const command = `node -e "console.log('Listening on http://localhost:3000'); setInterval(() => {}, 1000)"`;
    const r = (await runCommandTool.run({ command, timeout_sec: 2 }, ctx)) as ToolResult;
    expect(r.output).toContain('background=true');
    expect(r.output).toContain('timed out');
  }, 15_000);

  it('does not suggest background=true for a timed-out command that prints no server line', async () => {
    const ctx = {
      cwd: realTempDir('quiet'),
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      ...HOLDS_NOTHING,
    };
    const r = (await runCommandTool.run(
      { command: `node -e "setInterval(() => {}, 1000)"`, timeout_sec: 2 },
      ctx,
    )) as ToolResult;
    expect(r.output).not.toContain('background=true');
  }, 15_000);
});

describe('run_command with a lone cd', () => {
  it('says the folder change does not carry over when the cd succeeds', async () => {
    const cwd = realTempDir('cd-ok');
    mkdirSync(`${cwd}/src`);
    const ctx = { cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal, ...HOLDS_NOTHING };
    const r = (await runCommandTool.run({ command: 'cd src' }, ctx)) as ToolResult;
    expect(r.output).toContain("doesn't carry over");
    expect(r.output).toContain('cd src && ');
  });

  it('gives no cd hint when the cd fails', async () => {
    const ctx = {
      cwd: realTempDir('cd-missing'),
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      ...HOLDS_NOTHING,
    };
    const r = (await runCommandTool.run({ command: 'cd missing' }, ctx)) as ToolResult;
    expect(r.output).not.toContain("doesn't carry over");
  });

  it('gives no cd hint when the cd is followed by another command', async () => {
    const cwd = realTempDir('cd-and');
    mkdirSync(`${cwd}/src`);
    const ctx = { cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal, ...HOLDS_NOTHING };
    const r = (await runCommandTool.run({ command: 'cd src && ls' }, ctx)) as ToolResult;
    expect(r.output).not.toContain("doesn't carry over");
  });
});

describe('cdHint', () => {
  it('names the cd so the model can put it in front of the next command', () => {
    expect(cdHint('cd src')).toContain('cd src && ');
    expect(cdHint('cd src')).toContain("doesn't carry over");
  });

  it('uses the folder without its quotes', () => {
    expect(cdHint('cd "my dir"')).toContain("cd 'my dir' && ");
    expect(cdHint('cd ~/src')).toContain('cd ~/src && ');
  });

  it.each([
    ['a cd chained to another command', 'cd src && ls'],
    ['a command that is not cd', 'ls'],
    ['a bare cd', 'cd'],
    ['a cd to an unresolved folder', 'cd $HOME'],
  ])('returns undefined for %s', (_name, command) => {
    expect(cdHint(command)).toBeUndefined();
  });
});

describe('serverHint', () => {
  it.each([
    ['Vite', '  VITE v5.4.0  ready in 312 ms\n\n  \u279c  Local:   http://localhost:5173/'],
    ['Next.js', '  \u25b2 Next.js 14.2.3\n  - Local:        http://localhost:3000'],
    ['http.server', 'Serving HTTP on :: port 8000 (http://[::]:8000/) ...'],
    ['Flask', ' * Running on http://127.0.0.1:5000'],
    ['tsc --watch', '[12:00:00 PM] Found 0 errors. Watching for file changes.'],
    ['Express', 'Server listening on port 3000'],
  ])('recognises the ready line of %s, which keeps running', (_name, out) => {
    expect(serverHint(out)).toMatch(/^this looks like a server or watcher, which keeps running until stopped\./);
  });

  it.each([
    ['a vitest summary', ' Test Files  3 passed (3)\n      Tests  12 passed (12)'],
    ['an npm error', 'npm ERR! missing script: dev'],
  ])('returns undefined for %s', (_name, out) => {
    expect(serverHint(out)).toBeUndefined();
  });
});

/** The setup hints run_command appends, each checked against the real output it is written for. */
describe('setupHints', () => {
  const hints = (out: string) => setupHints(out, { brew: true });

  it('explains npm 11 install scripts not covered by allowScripts (real npm 11.20 output)', () => {
    const out = [
      'added 1 package, and audited 3 packages in 85ms',
      'npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:',
      'npm warn install-scripts   better-sqlite3@12.4.1 (install: prebuild-install || node-gyp rebuild --release)',
      'npm warn install-scripts   @scope/native@1.0.0 (install: node-gyp rebuild)',
      'npm warn install-scripts',
      'npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.',
    ].join('\n');
    expect(hints(out)).toEqual([
      "\n[hint: Run `npm install-scripts approve better-sqlite3 @scope/native` from the project root, then `npm rebuild better-sqlite3 @scope/native`. Don't install node-gyp; npm includes it.]",
    ]);
  });

  it('only names packages that look like package names, so no option can be slipped in', () => {
    const scripts = [
      'npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:',
      'npm warn install-scripts   --force@1.0.0 (install: x)',
      'npm warn install-scripts   -y@1.0.0 (install: x)',
    ].join('\n');
    expect(hints(scripts)).toEqual([]);
    expect(hints('npm error npx canceled due to missing packages and no YES option: ["--yes@1.0.0"]')).toEqual([]);
  });

  it('explains npx refusing to install a package (real npm 11 output)', () => {
    const out = 'npm error npx canceled due to missing packages and no YES option: ["node-gyp@13.1.0"]';
    expect(hints(out)).toEqual(['\n[hint: Use `npx --yes node-gyp` or add it as a dev dependency.]']);
  });

  it("suggests a virtualenv for pip's externally-managed-environment (real Homebrew Python output)", () => {
    const out = 'error: externally-managed-environment\n\n× This environment is externally managed';
    expect(hints(out)[0]).toContain('python3 -m venv .venv && .venv/bin/pip install <package>');
  });

  it.each([
    ['zsh:1: command not found: jq', 'brew install jq'],
    ['bash: rg: command not found', 'brew install ripgrep'],
    ['sh: sqlite3: command not found', 'brew install sqlite'],
    ['zsh:1: command not found: pkg-config', 'brew install pkgconf'],
    ['zsh:1: command not found: cargo', 'brew install rustup'],
  ])('names the Homebrew formula for %s', (out, install) => {
    expect(hints(out)).toEqual([expect.stringContaining(install)]);
  });

  it('stays quiet for unknown tools, other platforms and ordinary output', () => {
    expect(hints('zsh:1: command not found: frobnicate')).toEqual([]);
    expect(setupHints('bash: jq: command not found', { brew: false })).toEqual([]);
    expect(hints('added 3 packages in 2s')).toEqual([]);
  });

  it('says to use python3 when python is missing but python3 is installed, and skips the Homebrew line', () => {
    const out = setupHints('zsh:1: command not found: python', { brew: true, has: (p) => p === 'python3' });
    expect(out).toEqual(["\n[hint: python isn't installed here, but python3 is: use python3.]"]);
  });

  it('gives no python3 hint when python3 is not installed', () => {
    const out = setupHints('zsh:1: command not found: python', { brew: true, has: () => false });
    expect(out).toEqual([]);
  });

  it('says to use pip3 when pip is missing but pip3 is installed', () => {
    const out = setupHints('bash: pip: command not found', { brew: false, has: (p) => p === 'pip3' });
    expect(out).toEqual(["\n[hint: pip isn't installed here, but pip3 is: use pip3.]"]);
  });

  it('applies off macOS too, where the Homebrew lines do not', () => {
    const out = setupHints('bash: python: command not found', { brew: false, has: (p) => p === 'python3' });
    expect(out).toEqual(["\n[hint: python isn't installed here, but python3 is: use python3.]"]);
  });
});
