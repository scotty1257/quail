import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { HELP } from '../src/cli/help';
import { serveCommand } from '../src/cli/serve';
import { DEFAULTS } from '../src/config';
import { startServer } from '../src/serve';

vi.mock('../src/serve', async (original) => ({
  ...(await original<typeof import('../src/serve')>()),
  startServer: vi.fn(async () => ({ address: () => ({ address: '127.0.0.1', port: 1 }) })),
}));

let printed = '';

beforeEach(() => {
  printed = '';
  vi.mocked(startServer).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    printed += text;
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});
afterEach(() => vi.restoreAllMocks());

/** Runs `quail serve` with these words, as typed after it; the port it asked the server to listen on. */
async function portFor(...words: string[]): Promise<number | undefined> {
  await serveCommand(structuredClone(DEFAULTS), parseCliArgs(['serve', '--token', 'test-token', ...words]));
  return vi.mocked(startServer).mock.calls[0][1].port;
}

describe("quail serve's port", () => {
  it('is the one given with --port or as the word after serve, else 4317', async () => {
    expect(await portFor('--port', '4541')).toBe(4541);
    vi.mocked(startServer).mockClear();
    expect(await portFor('4541')).toBe(4541);
    vi.mocked(startServer).mockClear();
    expect(await portFor()).toBe(4317);
  });

  it.each([
    [['--port', 'eighty'], 'eighty'],
    [['--port', '65536'], '65536'],
    [['--port', '80.5'], '80.5'],
    [['--port=-1'], '-1'],
    [['--port='], '""'],
    [['eighty'], 'eighty'],
  ])('%j is refused in a sentence that names it, and nothing starts', async (words, named) => {
    await expect(portFor(...words)).rejects.toThrow('exit 1');
    expect(printed).toContain(named);
    expect(printed).toMatch(/0 to 65535/);
    expect(startServer).not.toHaveBeenCalled();
  });

  it('is refused when it is given twice and the two differ', async () => {
    await expect(portFor('4541', '--port', '4542')).rejects.toThrow('exit 1');
    expect(printed).toMatch(/4541.*4542/);
    expect(startServer).not.toHaveBeenCalled();
    expect(await portFor('4541', '--port', '4541')).toBe(4541);
  });

  it('is in quail --help, both ways of giving it', () => {
    expect(HELP).toMatch(/quail serve \[port\]/);
    expect(HELP).toMatch(/--port <n> +serve/);
  });
});
