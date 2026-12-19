import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { canSandbox } from '../src/sandbox';
import { capSummarised } from '../src/tools/output';
import type { ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { summarizeTestOutput } from '../src/tools/testoutput';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, toolCtx } from './helpers';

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

  it.skipIf(!canSandbox)('still adds the offline note to a failed run with the network off', async () => {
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
