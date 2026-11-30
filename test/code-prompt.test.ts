import { realpathSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { codePrompt, createSession } from '../src/modes';
import { tempDir } from './helpers';

/** The code-mode system prompt for a fresh project holding `files`. */
function promptFor(files: Record<string, string>) {
  const cwd = realpathSync(tempDir('prompt'));
  for (const [name, text] of Object.entries(files)) writeFileSync(`${cwd}/${name}`, text);
  const config = { ...structuredClone(DEFAULTS), checkpoints: false };
  return codePrompt(createSession({ config, mode: 'code', cwd, model: 'small' }));
}

const shared = (prompt: string) => prompt.slice(0, prompt.indexOf('## Environment'));
const environment = (prompt: string) => prompt.slice(prompt.indexOf('## Environment')).split('\n\n')[0];

describe('code-mode system prompt', () => {
  afterEach(() => vi.unstubAllEnvs());

  // LFM ran `npx jest` on a node --test project in the live bench.
  it("names the project's test command in Environment", () => {
    const p = promptFor({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
    expect(environment(p)).toContain('- Run the tests with: `npm test --silent`');
  });

  // The v06 eval's Python tasks use the built-in unittest, with no pytest installed.
  it('names unittest for a Python project with test_*.py files', () => {
    const bin = tempDir('bin');
    writeFileSync(`${bin}/python3`, '');
    vi.stubEnv('PATH', bin);
    const env = environment(promptFor({ 'shop.py': 'x = 1\n', 'test_shop.py': 'import unittest\n' }));
    expect(env).toContain('- Run the tests with: `python3 -m unittest`');
  });

  it('names no test or build command when the project has none', () => {
    vi.stubEnv('PATH', '');
    const env = environment(promptFor({ 'notes.txt': 'hi\n' }));
    expect(env).not.toMatch(/Run the tests with|Check the build with/);
  });

  it('keeps the part above Environment identical across projects', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    const a = promptFor({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'a.js': 'x\n' });
    const b = promptFor({ 'main.py': 'print(1)\n' });
    expect(shared(a)).not.toBe('');
    expect(shared(a)).toBe(shared(b));
    expect(a).not.toBe(b);
  });

  it('tells the model to run the tests, fix code not tests, and report results honestly', () => {
    const rules = shared(promptFor({}));
    expect(rules).toMatch(/Run the tests \(command in Environment\) before you finish/);
    expect(rules).toMatch(/Fix the code, not the tests/);
    expect(rules).toMatch(/Only say the tests pass if the last test output shows they pass/);
    expect(rules).not.toMatch(/edits: \[/);
  });

  // A model read ~/.zshrc for a key, then asked the user to paste it, and often handed out steps instead of acting.
  it('never asks for secrets and does the work itself', () => {
    const rules = shared(promptFor({}));
    expect(rules).toMatch(/Never ask the user to paste an API key, password or token/);
    expect(rules).toMatch(/shell startup files/);
    expect(rules).toMatch(/process\.env\.NVIDIA_API_KEY/);
    expect(rules).toMatch(/Do the work yourself with your tools/);
  });
});
