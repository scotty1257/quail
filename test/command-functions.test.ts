import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

// A function that calls itself can start programs without end, so a line that may hold one asks. Only calls in a body
// count: a trap, a group and a `main` written before its helpers asked too (#527).
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-functions-')));
const project = join(root, 'home/proj');

beforeAll(() => {
  mkdirSync(project, { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;

describe('a function that never calls itself runs', () => {
  it.each([
    'cleanup() { echo bye; }; trap cleanup EXIT; npm test',
    'check() { npm test; }; { check; } > out.log',
    'check() { npm test; }; { check; npm run lint; } 2>&1 | tail -20',
    'check() { npm test; }; (ls src); (check)',
    'check() { npm test; }; for i in 1 2; do { check; } done',
    'main() { build; run; }; build() { npm run build; }; run() { npm test; }; main',
    'main() {\n  build\n  run\n}\nbuild() {\n  npm run build\n}\nrun() {\n  npm test\n}\nmain "x"',
    'function main { build; }; function build { npm run build; }; main',
    'main() ( build ); build() ( npm run build ); main',
    'a() { ls; }; b() { a; a; }; c() { a; b; }; c',
    'ok() { echo ok; }; case x in a) ok;; b) { ok; };; esac',
    'run() { if true; then { ls; }; fi; }; { run; }',
    'main() { case $MODE in build) build;; *) ls;; esac; }; build() { npm run build; }; main',
    'main() { case "$1" in build) npm run build;; *) ls;; esac; }; main build',
    'case x in x) ls;; esac; cleanup() { ls; }; trap cleanup EXIT',
    'f() ( case $X in a) ls;; esac ); f',
    'f() ( case $X in (a) ls;; b) ls;; esac; ls ); f',
    'time { ls; }; f() { ls; }; { f; }',
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('one that may call itself asks', () => {
  it.each([
    'f() { f | f & }; f',
    'f() { f; }; f',
    'function f { f; }; f',
    'function f() { f; }; f',
    'f() ( f & f ); f',
    'f() { ls; { f; }; }; f',
    'f() { (f &); }; f',
    'f() { g; }; g() { f; }; f',
    'f() { g; }; g() { h; }; h() { f & f; }; f',
    'F() { f; }; F', // zsh on the Mac's volume aside, quail reads a command's name in lower case
    'f() { trap f EXIT; }; f',
    "f() { bash -c 'f & f'; }; export -f f; f",
    'f() { timeout 5 f; }; f',
    'f() { ls; }; f() { f; }; f',
    'f() { case x in x) f;; esac; }; f',
    'f() { if true; then f; fi; }; f',
    'f() { ls; } ; g() { g; }; f',
    'f()\n{\n  ls\n  f\n}\nf',
    'f() { echo } ; { f | f & } ; }; f', // to bash the body goes on after `echo }`
    'f() { ls; }; { f; }; g() { f; g; }; g',
    'f() ( case $X in a) f;; esac ); f', // the `)` of a pattern does not end the body
    'f() ( case $X in a) ls;; esac; f ); f',
    'f() ( case $X in (a) ls;; b) f | f & ;; esac ); f',
    'f() ( case $X in a) case $Y in b) ls;; esac;; esac; f ); f',
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/may call itself/);
  });
});
