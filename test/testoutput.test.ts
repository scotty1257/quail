import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { capSummarised } from '../src/tools/output';
import type { ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { commandPassed, reportsFailure, summarizeTestOutput } from '../src/tools/testoutput';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, toolCtx } from './helpers';
import { canStartSandbox } from './own-sandbox';

const FIXTURES = join(__dirname, 'fixtures', 'testoutput');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');

/** What a runner's summary must keep for each failing test, and the runner's totals. */
interface Expected {
  file: string;
  failures: { name: string; error: string; frame: string }[];
  totals: string[];
  /** Noise that must not reach the model. */
  dropped?: string[];
}

const RUNNERS: Expected[] = [
  {
    file: 'jest.txt',
    failures: [
      {
        name: 'Cart › renders each item in the cart',
        error: "TypeError: Cannot read properties of undefined (reading 'map')",
        frame: 'at map (src/components/Cart.jsx:7:14)',
      },
      {
        name: 'Cart › shows the total with tax',
        error: 'expect(element).toHaveTextContent()',
        frame: 'at Object.toHaveTextContent (src/components/Cart.test.jsx:23:40)',
      },
    ],
    totals: ['Tests:       2 failed, 14 passed, 16 total'],
    dropped: ['react-dom.development.js', 'The above error occurred'],
  },
  {
    file: 'vitest.txt',
    failures: [
      {
        name: 'test/cart.test.ts > cart > counts items',
        error: 'AssertionError: expected 3 to be 2 // Object.is equality',
        frame: '❯ test/cart.test.ts:5:52',
      },
      {
        name: 'test/cart.test.ts > cart > reads the name',
        error: "TypeError: Cannot read properties of undefined (reading 'first')",
        frame: '❯ name src/cart.ts:2:57',
      },
    ],
    totals: ['Tests  2 failed | 40 passed (42)'],
    dropped: ['✓ test/cart.test.ts > cart > passes case 1'],
  },
  {
    file: 'node-test.txt',
    failures: [
      {
        name: '✖ adds two numbers',
        error: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
        frame: 'at TestContext.<anonymous> (file:///Users/dev/shop/math.test.js:6:43)',
      },
      {
        name: '✖ parses a value',
        error: "TypeError [Error]: Cannot read properties of undefined (reading 'toUpperCase')",
        frame: 'at parse (file:///Users/dev/shop/math.js:2:54)',
      },
    ],
    totals: ['ℹ tests 42', 'ℹ fail 2'],
    dropped: ['node:internal', '✔ passes 3 with', '✖ failing tests:'],
  },
  {
    file: 'unittest.txt',
    failures: [
      {
        name: 'ERROR: test_lookup (test_shop.TestShop.test_lookup)',
        error: "KeyError: 'a'",
        frame: 'File "/Users/dev/shop/test_shop.py", line 9, in test_lookup',
      },
      {
        name: 'FAIL: test_total (test_shop.TestShop.test_total)',
        error: 'AssertionError: 11.0 != 10',
        frame: 'File "/Users/dev/shop/test_shop.py", line 6, in test_total',
      },
    ],
    totals: ['Ran 62 tests in 0.003s', 'FAILED (failures=1, errors=1)'],
    dropped: ['checking value', '... ok'],
  },
  {
    file: 'pytest.txt',
    failures: [
      {
        name: 'test_order_total',
        error: "E       AssertionError: assert Decimal('2.50') == Decimal('5.00')",
        frame: 'tests/test_orders.py:14: AssertionError',
      },
      {
        name: 'test_parse_order_file',
        error: "E   ValueError: invalid literal for int() with base 10: 'two'",
        frame: 'tests/test_orders.py:21:',
      },
    ],
    totals: ['2 failed, 46 passed in 0.41s'],
    dropped: ['PASSED', 'lib/python3.12/csv.py'],
  },
  {
    file: 'cargo.txt',
    failures: [
      {
        name: 'parse::tests::reads_amounts',
        error: 'assertion `left == right` failed',
        frame: "thread 'parse::tests::reads_amounts' panicked at src/parse.rs:41:9:",
      },
      {
        name: 'entries::tests::rejects_negative',
        error: 'called `Result::unwrap()` on an `Err` value: Negative(-5)',
        frame: "thread 'entries::tests::rejects_negative' panicked at src/entries.rs:88:14:",
      },
    ],
    totals: ['test result: FAILED. 50 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s'],
    dropped: ['... ok'],
  },
];

describe('summarizeTestOutput', () => {
  it.each(RUNNERS)('keeps what $file needs to fix each failure', ({ file, failures, totals, dropped }) => {
    const out = fixture(file);
    expect(out.length).toBeGreaterThan(4000);
    const summary = summarizeTestOutput(out);
    expect(summary).toBeDefined();
    const s = summary ?? '';
    expect(s.length).toBeLessThan(3000);
    for (const f of failures) {
      expect(s).toContain(f.name);
      expect(s).toContain(f.error);
      expect(s).toContain(f.frame);
    }
    for (const t of totals) expect(s).toContain(t);
    for (const d of dropped ?? []) expect(s).not.toContain(d);
  });

  it('keeps the failures in the order the runner printed them', () => {
    const s = summarizeTestOutput(fixture('vitest.txt')) ?? '';
    expect(s.indexOf('counts items')).toBeLessThan(s.indexOf('reads the name'));
  });

  it("reads jest's closing summary once when it repeats the failures of several files", () => {
    const jest = fixture('jest.txt');
    const report = jest.slice(jest.indexOf('  ● Cart › renders'), jest.indexOf('PASS src/api'));
    const out = jest.replace(
      'Test Suites:',
      `Summary of all failing tests\nFAIL src/components/Cart.test.jsx\n${report}\nTest Suites:`,
    );
    const s = summarizeTestOutput(out) ?? '';
    expect(s.split('Cart › renders each item in the cart')).toHaveLength(2);
    expect(s).toContain('at map (src/components/Cart.jsx:7:14)');
  });

  it('returns undefined for short output', () => {
    const out = fixture('vitest.txt');
    const short = out.slice(out.lastIndexOf('\n', out.indexOf('Failed Tests')) + 1);
    expect(short.length).toBeLessThan(4000);
    expect(summarizeTestOutput(short)).toBeUndefined();
    // The same report behind enough passing lines is summarised.
    expect(summarizeTestOutput(`${' ✓ fine\n'.repeat(600)}${short}`)).toBeDefined();
  });

  it('returns undefined for long output that is not a test run, even with ERROR and FAIL lines', () => {
    const log = Array.from(
      { length: 200 },
      (_, i) => `2026-12-19T10:00:${String(i % 60).padStart(2, '0')} info sync ${i}`,
    );
    log.splice(120, 0, 'ERROR: disk full');
    log.splice(150, 0, 'FAIL');
    log.push('FAIL: upload of backup.tar');
    const out = log.join('\n');
    expect(out.length).toBeGreaterThan(4000);
    expect(summarizeTestOutput(out)).toBeUndefined();
  });

  it('returns undefined for a long run where every test passed', () => {
    const passing = fixture('vitest.txt')
      .split('\n')
      .filter((l) => l.includes('✓'))
      .flatMap((l) => [l, l])
      .concat(['', ' Test Files  1 passed (1)', '      Tests  40 passed (40)'])
      .join('\n');
    expect(passing.length).toBeGreaterThan(4000);
    expect(summarizeTestOutput(passing)).toBeUndefined();
  });

  it('keeps every failing name when there are many failures, and stays under 3,000 characters', () => {
    const blocks = Array.from({ length: 30 }, (_, i) =>
      [
        `FAIL: test_case_${i} (test_big.T.test_case_${i})`,
        '-'.repeat(70),
        'Traceback (most recent call last):',
        `  File "/Users/dev/big/test_big.py", line ${i + 10}, in test_case_${i}`,
        `    self.assertEqual(compute(${i}), ${i + 1})`,
        `AssertionError: ${i} != ${i + 1}`,
        '',
        '='.repeat(70),
      ].join('\n'),
    );
    const out = ['='.repeat(70), ...blocks, '-'.repeat(70), 'Ran 30 tests in 0.010s', '', 'FAILED (failures=30)'].join(
      '\n',
    );
    const s = summarizeTestOutput(out) ?? '';
    expect(s.length).toBeLessThan(3000);
    for (let i = 0; i < 30; i++) expect(s).toContain(`test_case_${i} `);
    expect(s).toContain('AssertionError: 0 != 1');
    expect(s).toContain('FAILED (failures=30)');
  });

  it('says how many failures it left out when even their names do not fit', () => {
    const blocks = Array.from({ length: 200 }, (_, i) =>
      [
        `FAIL: test_a_rather_long_test_name_number_${i} (test_big.T)`,
        '-'.repeat(70),
        'Traceback (most recent call last):',
        `  File "/Users/dev/big/test_big.py", line ${i}, in test_x`,
        `AssertionError: ${i}`,
        '',
        '='.repeat(70),
      ].join('\n'),
    );
    const out = [...blocks, '-'.repeat(70), 'Ran 200 tests in 0.1s', '', 'FAILED (failures=200)'].join('\n');
    const s = summarizeTestOutput(out) ?? '';
    expect(s.length).toBeLessThan(3000);
    expect(s).toContain('test_a_rather_long_test_name_number_0 ');
    expect(s).toMatch(/and \d+ more failing tests/);
    expect(s).toContain('FAILED (failures=200)');
  });
});

/** run_command's result for `command` in `dir` (the tool returns a result or a bare string). */
async function run(dir: string, command: string, extra: object = {}): Promise<ToolResult> {
  const r = await runCommandTool.run({ command }, { ...toolCtx(dir), ...extra });
  return typeof r === 'string' ? { output: r } : r;
}

describe('run_command with a failing test run', () => {
  it('gives the model the summary and keeps the full output for the scratch file', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const dir = realTempDir('testout');
    writeFileSync(join(dir, 'out.txt'), fixture('vitest.txt'));
    const r = await run(dir, 'cat out.txt; exit 1');
    expect(r.output).toContain('AssertionError: expected 3 to be 2');
    expect(r.output).toContain('[test output summarised: the full output is in the saved file named below]');
    expect(r.output).not.toContain('passes case 1 with');
    expect(r.output.endsWith('[exit 1]')).toBe(true);
    expect(r.fullOutput).toContain('passes case 1 with');
    expect(r.fullOutput).toContain('[exit 1]');
    // The transcript still shows the raw tail.
    expect(r.display).toContain('Duration');
    vi.unstubAllEnvs();
  });

  it('still adds the setup hints, which read the whole output', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const dir = realTempDir('testout');
    writeFileSync(join(dir, 'out.txt'), `error: externally-managed-environment\n${fixture('pytest.txt')}`);
    const r = await run(dir, 'cat out.txt; exit 1');
    expect(r.output).toContain('[test output summarised');
    expect(r.output).not.toContain('externally-managed-environment');
    expect(r.output).toContain('[hint: Create a virtualenv in the project');
    vi.unstubAllEnvs();
  });

  it.skipIf(!canStartSandbox)('still adds the offline note to a failed run with the network off', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const dir = realTempDir('testout');
    writeFileSync(join(dir, 'out.txt'), fixture('cargo.txt'));
    const offline = { note: '\n[note: this command ran with the network off]', localPorts: [] };
    const r = await run(dir, 'cat out.txt; exit 101', { sandbox: true, offline });
    expect(r.output).toContain('[test output summarised');
    expect(r.output).toContain(offline.note);
    expect(r.output.endsWith('[exit 101]')).toBe(true);
    vi.unstubAllEnvs();
  });

  it('passes output that is not a test run through unchanged', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const dir = realTempDir('testout');
    const log = `${Array.from({ length: 200 }, (_, i) => `info line ${i} of the sync log, nothing wrong here`).join('\n')}\nERROR: disk full\nFAIL`;
    writeFileSync(join(dir, 'log.txt'), log);
    const r = await run(dir, 'cat log.txt; exit 1');
    expect(r.output).toBe(`${log}\n[exit 1]`);
    expect(r.fullOutput).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe('capSummarised', () => {
  it('gives the model the full output when it cannot be saved, never a summary pointing nowhere', () => {
    const dir = realTempDir('testout');
    writeFileSync(join(dir, 'file'), '');
    const full = 'line\n'.repeat(50);
    const r = capSummarised('the summary', full, {
      tool: 'run_command',
      maxTokens: 10_000,
      scratchDir: join(dir, 'file', 'x'),
    });
    expect(r.text).toBe(full);
    expect(r.file).toBeUndefined();
  });

  it('saves the full output and names the file after the summary', () => {
    const dir = realTempDir('testout');
    const r = capSummarised('the summary', 'all\nof it\n', { tool: 'run_command', maxTokens: 10_000, scratchDir: dir });
    expect(r.text.startsWith('the summary\n[Full output (3 lines, 10 bytes): ')).toBe(true);
    expect(readFileSync(r.file ?? '', 'utf8')).toBe('all\nof it\n');
  });
});

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => llama.close());
beforeEach(() => {
  llama.reset();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});

/** A code-mode session in a temp project holding `files`, whose model runs `command` once and then stops. */
async function runInSession(files: Record<string, string>, command: string) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-testoutput-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
  };
  const s = createSession({ config, mode: 'code', cwd, model: 'fake/m' });
  s.auto = true;
  llama.script = [{ tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] }, { content: 'done' }];
  const evs: AgentEvent[] = [];
  for await (const e of s.run('run the tests', { signal: new AbortController().signal, approve: async () => 'yes' }))
    evs.push(e);
  s.close();
  const messages = (llama.requests.at(-1)?.messages ?? []) as { role: string; content: string }[];
  return { s, evs, tool: messages.find((m) => m.role === 'tool')?.content ?? '' };
}

describe('a session running a failing test command', () => {
  it('shows the model the summary and saves the whole output to the file it names', async () => {
    const { evs, tool } = await runInSession({ 'out.txt': fixture('jest.txt') }, 'cat out.txt; exit 1');
    expect(tool).toContain("TypeError: Cannot read properties of undefined (reading 'map')");
    expect(tool).toContain('[test output summarised');
    expect(tool).not.toContain('react-dom.development.js');
    const file = /Full output \([\d,]+ lines, [\d,]+ bytes\): (\S+?)\. /.exec(tool)?.[1];
    expect(file).toBeDefined();
    const saved = readFileSync(file ?? '', 'utf8');
    expect(saved).toContain('react-dom.development.js');
    expect(saved).toContain('Ran all test suites.');
    // The whole output is not sent on to the clients.
    const end = evs.find((e) => e.type === 'tool_end');
    expect(end?.type === 'tool_end' && 'fullOutput' in end.result).toBe(false);
  }, 20_000);

  it('notes a secret file the full output names, though the summary leaves that line out', async () => {
    // A test that greps the project prints a match from .env; the summary drops it, but the model can read the
    // saved file, so the conversation counts as having seen it.
    const out = `.env:1:KEY=1\n${fixture('vitest.txt')}`;
    const { s, tool } = await runInSession({ 'out.txt': out, '.env': 'KEY=1\n' }, 'cat out.txt');
    expect(tool).toContain('[test output summarised');
    expect(tool).not.toContain('KEY=1');
    expect(s.egress.taint).toBeDefined();
  }, 20_000);
});

describe('reportsFailure', () => {
  it.each(readdirSync(FIXTURES))('hears it in the failed run of %s', (file) => {
    expect(reportsFailure(fixture(file))).toBe(true);
  });

  it.each([
    '19 tests failed',
    ' Tests  2 failed | 5 passed (7)',
    'Tests:       1 failed, 3 passed, 4 total',
    '========= 1 failed, 3 passed in 0.12s =========',
    'FAILED test_sum.py::test_add - assert 1 == 2',
    'FAILED (failures=1)',
    'test result: FAILED. 1 passed; 2 failed; 0 ignored',
    '--- FAIL: TestAdd (0.00s)',
    'FAIL\texample.com/sum\t0.3s',
    'not ok 3 - adds',
    'ℹ fail 1',
    '  2 failing',
    "src/a.ts(3,1): error TS2322: Type 'string' is not assignable",
    'error[E0308]: mismatched types',
    'main.c:3:5: error: expected expression',
    'make: *** [all] Error 1',
    'npm ERR! code ELIFECYCLE',
    'TypeError: x is not a function',
    'AssertionError [ERR_ASSERTION]: 1 == 2',
    'Traceback (most recent call last):',
    'Error: the reply was not ok',
    'npm error Missing script: "test"',
    'Tests: 3, Assertions: 3, Failures: 1.',
    '[ERROR] Tests run: 5, Failures: 1, Errors: 0, Skipped: 0',
    'Failed!  - Failed:     1, Passed:     4, Skipped:     0, Total:     5',
    'Program.cs(3,5): error CS1002: ; expected',
    ' 1 fail',
    'Result: FAIL',
    '# Looks like you failed 1 test of 2.',
    '✓ 4 passed, ✗ 1 failed',
    '❌ adds: expected 3, got 2',
    'PASS: 4  FAIL: 1',
    '4/5 tests passed',
  ])('hears it in %s', (line) => {
    expect(reportsFailure(`Running the tests\n${line}\nDone`)).toBe(true);
  });

  it.each([
    ' ✓ test/heavy-fails.test.ts (13 tests) 1263ms',
    '   ✓ says TypeError: x is not a function when there is no x',
    ' Test Files  154 passed (154)',
    '      Tests  3163 passed | 1 skipped (3164)',
    'PASS src/errors.test.ts',
    'Tests:       4 passed, 4 total',
    '========= 4 passed in 0.12s =========',
    'test errors::parse_fails ... ok',
    'test result: ok. 3 passed; 0 failed; 0 ignored',
    'ok  \texample.com/errors\t0.3s',
    'ok 1 - reports 3 errors',
    'ℹ fail 0',
    'Found 0 errors. Watching for file changes.',
    'errors.ts    |     100 |      100 |',
    'Checked 1148 files in 541ms. No fixes applied.',
    'OK',
    '[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0',
    'Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5',
    ' 0 fail',
    'PASS: 5  FAIL: 0',
    '5/5 tests passed',
  ])('hears none in %s', (line) => {
    expect(reportsFailure(`Running the tests\n${line}\nDone`)).toBe(false);
  });
});

describe('commandPassed', () => {
  it.each(['npm test', 'cd web && npm test 2>&1', 'npm test &> log.txt'])('trusts the exit code of %s', (command) => {
    expect(commandPassed(command, 'whatever it prints\n[exit 0]')).toBe(true);
    expect(commandPassed(command, '1 failed\n[exit 0]')).toBe(false);
  });

  const hidden = ['npm test 2>&1 | tail -5', 'npm test || true', 'npm test; echo done', 'npm test\necho done'];
  it.each(hidden)('wants to read that it passed where the exit code may be another one: %s', (command) => {
    for (const unknown of ['zsh:1: command not found: pytest', 'Assertion failed: (1==2), function main, line 2.'])
      expect(commandPassed(command, `${unknown}\n[exit 0]`)).toBe(false);
    for (const passed of [' Tests  14 passed (14)', 'ok  \texample.com/sum\t0.3s', 'Found 0 errors.', '(no output)'])
      expect(commandPassed(command, `${passed}\n[exit 0]`)).toBe(true);
  });
});
