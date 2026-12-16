import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectTest } from '../src/agent/checks';
import { tempDir } from './helpers';

/** A project folder holding `files` (paths may include a folder, such as `tests/test_a.py`). */
function project(files: Record<string, string>): string {
  const cwd = tempDir('detect');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  return cwd;
}

/** Puts only fake `bins` on PATH, so whatever the developer has installed never changes a result. */
function pathWith(...bins: string[]) {
  const dir = tempDir('bin');
  for (const bin of bins) writeFileSync(join(dir, bin), '');
  vi.stubEnv('PATH', dir);
}

const TEST = 'import unittest\n';

describe('detectTest for Python unittest projects', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('runs unittest for test_*.py files in the project root', () => {
    pathWith('python3');
    expect(detectTest(project({ 'shop.py': '', 'test_shop.py': TEST }))).toBe('python3 -m unittest');
  });

  it('falls back to python when python3 is not on PATH', () => {
    pathWith('python');
    expect(detectTest(project({ 'test_shop.py': TEST }))).toBe('python -m unittest');
  });

  // unittest's default pattern is test*.py, so *_test.py files need their own.
  it("names the pattern for *_test.py files, which unittest's default misses", () => {
    pathWith('python3');
    expect(detectTest(project({ 'shop_test.py': TEST }))).toBe("python3 -m unittest discover -p '*_test.py'");
  });

  // Discovery from the root skips a tests/ folder that is not a package, so start it there.
  it('starts discovery in tests/ when the test files live there', () => {
    pathWith('python3');
    expect(detectTest(project({ 'shop.py': '', 'tests/test_shop.py': TEST }))).toBe(
      'python3 -m unittest discover -s tests',
    );
    expect(detectTest(project({ 'tests/shop_test.py': TEST }))).toBe(
      "python3 -m unittest discover -s tests -p '*_test.py'",
    );
  });

  it('runs plain unittest when tests/ is a package, which root discovery finds', () => {
    pathWith('python3');
    expect(detectTest(project({ 'tests/__init__.py': '', 'tests/test_shop.py': TEST }))).toBe('python3 -m unittest');
  });

  it('still prefers pytest when it is configured and installed', () => {
    pathWith('python3', 'pytest');
    expect(detectTest(project({ 'pytest.ini': '', 'test_shop.py': TEST }))).toBe('pytest -q -x');
    expect(detectTest(project({ 'tests/test_shop.py': TEST }))).toBe('pytest -q -x');
  });

  it('finds nothing without test files or without python on PATH', () => {
    pathWith('python3');
    expect(detectTest(project({ 'shop.py': '', 'testing.txt': '' }))).toBeUndefined();
    pathWith();
    expect(detectTest(project({ 'test_shop.py': TEST }))).toBeUndefined();
  });

  // package.json is checked first, so a JS project with a stray Python test keeps its own test script.
  it('keeps a package.json test script ahead of a stray test_*.py', () => {
    pathWith('python3');
    const cwd = project({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'test_x.py': TEST });
    expect(detectTest(cwd)).toBe('npm test --silent');
  });
});
