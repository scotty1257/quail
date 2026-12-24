import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { cmdCommand } from '../src/cli/cmd';
import { fail } from '../src/cli/fail';
import { resumeHint } from '../src/cli/interactive';
import { startMcpServers } from '../src/cli/mcp';
import { memoryCommand } from '../src/cli/memory';
import { modelsCommand } from '../src/cli/models';
import { pullCommand } from '../src/cli/pull';
import { checkModel } from '../src/cli/session';
import { setupCommand } from '../src/cli/setup';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { PullProgress } from '../src/models/pull';
import * as store from '../src/store/db';
import { trustPickerText } from '../src/ui/trustpicker';

/*
 * What quail's commands print themselves, with no Ink between them and the terminal: a model's, a server's, a web
 * page's or a file's words must hold nothing a terminal acts on but colour and quail's own line clearing.
 */

/** A word with a sequence of each kind in it: a title, an 8-bit one, one that clears the screen, a link, a return. */
const RAW = 'one\x1b]0;name\x07\x9d0;name\x9c\x1b[2J\x1b]8;;https://other.test/\x07two\r\x08';
const REVERSED = '\u202E';

const mocks = vi.hoisted(() => ({
  suggestion: { command: '', explanation: '' },
  mcp: { failed: [] as { name: string; error: string }[], warnings: [] as string[] },
  serverLines: [] as string[],
  pageTitle: '',
}));
vi.mock('../src/cli/shellcmd', async (original) => ({
  ...(await original<typeof import('../src/cli/shellcmd')>()),
  suggestCommand: async () => mocks.suggestion,
}));
// Nothing is piped in: a test's own stdin is no terminal, and quail would wait for it.
vi.mock('../src/cli/stdin', async (original) => ({
  ...(await original<typeof import('../src/cli/stdin')>()),
  pipedText: async () => ({ text: '', cut: false }),
}));
vi.mock('../src/mcp', async (original) => ({
  ...(await original<typeof import('../src/mcp')>()),
  startMcp: async () => mocks.mcp,
}));
vi.mock('../src/tools/web', async (original) => ({
  ...(await original<typeof import('../src/tools/web')>()),
  searchProvider: () => 'brave',
  search: async () => [{ title: mocks.pageTitle, url: 'https://quail.test/', snippet: '' }],
}));
vi.mock('../src/models/providerstart', async (original) => ({
  ...(await original<typeof import('../src/models/providerstart')>()),
  prepareModelServer: async function* () {
    yield* mocks.serverLines;
  },
}));

/** Everything printed, on stdout and stderr. */
let printed: string[] = [];
let wasTTY: boolean;

beforeEach(() => {
  printed = [];
  wasTTY = process.stdout.isTTY;
  process.stdout.isTTY = true;
  vi.spyOn(console, 'log').mockImplementation((line = '') => void printed.push(`${line}\n`));
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, 'write').mockImplementation((chunk) => printed.push(String(chunk)) > 0);
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});
afterEach(() => {
  process.stdout.isTTY = wasTTY;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setProviders(DEFAULT_PROVIDERS);
});

const args = (rest: string[], values: object = {}) => ({ rest, values }) as unknown as CliArgs;
/** What was printed without colour and the return and line clearing that quail redraws a progress line with. */
const words = () => printed.join('').replace(/\x1b\[[0-9;]*m|\r\x1b\[2K/g, '');
/** What is left in it that a terminal would act on, as code points. */
const acts = () => [...words()].filter((c) => /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(c)).map((c) => c.charCodeAt(0));

function testConfig(over: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULTS);
  return { ...config, host: 'http://127.0.0.1:9', local: { ...config.local, start: false, port: 9 }, ...over };
}

describe('the error printer', () => {
  it('prints a server’s or a model’s words with nothing in them the terminal acts on, and stops', () => {
    expect(() => fail(`Ollama error: ${RAW}`, 2)).toThrow('exit 2');
    expect(acts()).toEqual([]);
    expect(words()).toBe('✗ Ollama error: onetwo\n');
  });
});

describe('quail cmd', () => {
  const command = `echo a\x1b]0; echo b\x07 ${REVERSED}txt.sh`;
  const shown = 'echo a\\u001b]0; echo b\\u0007 \\u202etxt.sh';
  beforeEach(() => {
    mocks.suggestion = { command, explanation: `Says ${RAW}` };
  });

  it('shows the whole command, with what can’t be seen written out, and a clean explanation', async () => {
    await cmdCommand(testConfig(), args(['say', 'it']));
    expect(acts()).toEqual([]);
    expect(words()).toBe(`\n  ${shown}\n  Says onetwo\n\n`);
  });

  it('--raw gives the shell the command as it is, and a terminal the one that can be read', async () => {
    process.stdout.isTTY = false;
    await cmdCommand(testConfig(), args(['say', 'it'], { raw: true }));
    expect(printed.join('') === command).toBe(true);
    printed = [];
    process.stdout.isTTY = true;
    await cmdCommand(testConfig(), args(['say', 'it'], { raw: true }));
    expect(words()).toBe(shown);
  });
});

describe('quail memory', () => {
  beforeEach(() => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-controls-cli-')));
    vi.stubEnv('QUAIL_DATA_DIR', dir);
    vi.stubEnv('QUAIL_DB', join(dir, 'm.db'));
    store.closeDb();
  });
  afterEach(() => store.closeDb());
  const config = () => testConfig({ memory: { ...DEFAULTS.memory, capture: 'off', remote: '' } });

  it('lists, searches, forgets and exports to a terminal nothing it would act on', async () => {
    const id = store.addMemory(`Likes tea ${RAW}`);
    for (const rest of [['list'], ['search', 'tea'], ['history', String(id)], ['export'], ['rm', String(id)]])
      await memoryCommand(config(), args(rest)).catch((e: Error) => expect(e.message).toBe('exit 1'));
    expect(words()).toContain('Likes tea');
    expect(acts()).toEqual([]);
  });

  it('exports to a pipe what is in the journal, byte for byte', async () => {
    store.addMemory('Likes tea \x9d0;name\x9c');
    process.stdout.isTTY = false;
    await memoryCommand(config(), args(['export']));
    expect(printed.join('').includes('\x9d0;name\x9c')).toBe(true);
  });
});

describe('quail pull and quail models', () => {
  it('a download’s progress line, its names, its folder and the note after it', async () => {
    const pull = async (_repo: string, _quant: string | undefined, o: { onProgress?: (p: PullProgress) => void }) => {
      o.onProgress?.({ quant: RAW, file: RAW, fileIndex: 1, fileCount: 1, done: 5, total: 5, bytesPerSec: 1 });
      return { id: RAW, dir: `/m/${RAW}`, quant: RAW, files: [], projector: RAW };
    };
    const isTTY = process.stderr.isTTY;
    process.stderr.isTTY = true;
    try {
      await pullCommand(testConfig({ local: { ...DEFAULTS.local, start: true, port: 9 } }), args(['acme/T']), {
        pull: pull as never,
        afterPull: () => Promise.reject(new Error(RAW)),
      });
    } finally {
      process.stderr.isTTY = isTTY;
    }
    expect(words()).toContain('Pulled acme/T onetwo into /m/onetwo');
    expect(acts()).toEqual([]);
  });

  it('the names a provider or a model server gives', async () => {
    const name = `fake/${RAW}${REVERSED}x`;
    const provider = { ...DEFAULT_PROVIDERS.openrouter, baseUrl: 'http://127.0.0.1:9/v1', models: [name] };
    setProviders({ fake: provider });
    const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((role) => [role, name])) as Config['models'];
    await modelsCommand(testConfig({ models }), args([]));
    expect(words()).toContain('onetwo');
    expect(acts()).toEqual([]);
    expect(words().includes(REVERSED)).toBe(false);
  });
});

describe('quail setup search', () => {
  it('the title of the page its test search found', async () => {
    mocks.pageTitle = RAW;
    await setupCommand(testConfig(), args(['search']));
    expect(words()).toContain('1 results (“onetwo”)');
    expect(acts()).toEqual([]);
  });
});

describe('starting up and stopping', () => {
  it('what an MCP server that did not start says, and what was skipped', async () => {
    mocks.mcp = { failed: [{ name: RAW, error: RAW }], warnings: [RAW] };
    const mcp = { servers: { a: { command: 'none' } } } as Config['mcp'];
    await startMcpServers(testConfig({ mcp }), false);
    expect(words()).toBe('quail: MCP server onetwo: onetwo\nquail: onetwo\n');
  });

  it('what is said while a model’s server starts', async () => {
    mocks.serverLines = [`Starting the server for ${RAW}`];
    setProviders({ fake: { ...DEFAULT_PROVIDERS.openrouter, apiKey: 'k' } });
    await checkModel(testConfig(), 'fake/fake');
    expect(words()).toBe('  Starting the server for onetwo\n');
  });

  it('what a project wants trusted, with what can’t be seen in a name written out', () => {
    const { needs } = trustPickerText({ needs: [`bin/a\x1b]0;b\x07${REVERSED}c`], again: false });
    expect(needs).toEqual(['bin/a\\u001b]0;b\\u0007\\u202ec']);
  });

  it('what a project wants trusted, each on its own line', () => {
    const { needs } = trustPickerText({ needs: ['project skill a\n❯ 1. Trust\tb in .claude/skills/'], again: false });
    expect(needs).toEqual(['project skill a\\n❯ 1. Trust\\tb in .claude/skills/']);
  });

  it('the line that says how to resume, with the worktree’s folder in it', () => {
    const session = { mode: 'code', id: 'abcdef0123' } as const;
    printed.push(resumeHint(session, `/tmp/a${RAW}${REVERSED}b`));
    expect(acts()).toEqual([]);
    expect(words().trim()).toBe('resume with: quail code -r abcdef01 (from /tmp/aonetwob)');
    expect(resumeHint({ ...session, mode: 'chat' }, undefined).trim()).toBe('resume with: quail -r abcdef01');
  });
});
