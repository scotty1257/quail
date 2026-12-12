import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { pullCommand } from '../src/cli/pull';
import { DEFAULTS } from '../src/config';
import type { pullModel, routerAfterPull } from '../src/pull';

afterEach(() => {
  vi.restoreAllMocks();
});

const args = (rest: string[], values: Record<string, unknown> = {}) => ({ rest, values }) as unknown as CliArgs;
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((s?: unknown) => {
    out.push(plain(String(s ?? '')));
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
    err.push(plain(String(s)));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Error(`exit ${code}`);
  });
  return { out, err };
}

describe('quail pull', () => {
  it('passes the repo, quant and flags through and says what the model is called', async () => {
    const { out } = capture();
    const pull = vi.fn<typeof pullModel>(async () => ({
      id: 'tiny-gguf',
      dir: '/m/tiny-gguf',
      quant: 'Q8_0',
      files: ['/m/tiny-gguf/Tiny-Q8_0.gguf'],
    }));
    const afterPull = vi.fn<typeof routerAfterPull>(async () => ({ kind: 'busy', loaded: 'ornith-35b-gguf' }));
    await pullCommand(structuredClone(DEFAULTS), args(['acme/Tiny-GGUF', 'q8_0'], { force: true, vision: true }), {
      pull,
      afterPull,
    });
    expect(afterPull.mock.calls[0][1]).toBe('tiny-gguf');
    expect(pull.mock.calls[0][0]).toBe('acme/Tiny-GGUF');
    expect(pull.mock.calls[0][1]).toBe('q8_0');
    expect(pull.mock.calls[0][2]).toMatchObject({
      folder: join(process.env.HOME ?? '', 'models'),
      force: true,
      projector: true,
    });
    const text = out.join('\n');
    expect(text).toMatch(/Pulled acme\/Tiny-GGUF Q8_0 into \/m\/tiny-gguf/);
    expect(text).toMatch(/\/model local\/tiny-gguf/);
    expect(text).toMatch(/has ornith-35b-gguf loaded: .*pkill llama-server/);
  });

  it('says when it restarted llama-server, and warns rather than fails when the restart fails', async () => {
    const { out } = capture();
    const pull = vi.fn<typeof pullModel>(async () => ({ id: 't', dir: '/m/t', quant: 'Q4_K_M', files: [] }));
    await pullCommand(structuredClone(DEFAULTS), args(['acme/T']), {
      pull,
      afterPull: async () => ({ kind: 'restarted' }),
    });
    expect(out.join('\n')).toMatch(/Restarted llama-server/);
    await pullCommand(structuredClone(DEFAULTS), args(['acme/T']), {
      pull,
      afterPull: async () => {
        throw new Error('it would not stop');
      },
    });
    expect(out.join('\n')).toMatch(/Couldn't restart llama-server: it would not stop/);
  });

  it('keeps the part files on ctrl+c and says how to resume', async () => {
    const { err } = capture();
    const pull = vi.fn<typeof pullModel>(async (_repo, _quant, opts) => {
      process.emit('SIGINT');
      expect(opts.signal?.aborted).toBe(true);
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(pullCommand(structuredClone(DEFAULTS), args(['acme/Tiny-GGUF']), { pull })).rejects.toThrow('exit 1');
    expect(err.join('')).toMatch(/Stopped.*kept as \.part files under .*models.*run the same command to resume/);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('exits at once on a second ctrl+c', async () => {
    capture();
    const pull = vi.fn<typeof pullModel>(async () => {
      process.emit('SIGINT');
      process.emit('SIGINT');
      return { id: 't', dir: '/m/t', quant: 'Q4_K_M', files: [] };
    });
    await expect(pullCommand(structuredClone(DEFAULTS), args(['acme/T']), { pull })).rejects.toThrow();
    expect(vi.mocked(process.exit).mock.calls[0]).toEqual([130]);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('no longer holds ctrl+c once the download is done, while it sees to the router', async () => {
    capture();
    const pull = vi.fn<typeof pullModel>(async () => ({ id: 't', dir: '/m/t', quant: 'Q4_K_M', files: [] }));
    let listeners = -1;
    await pullCommand(structuredClone(DEFAULTS), args(['acme/T']), {
      pull,
      afterPull: async () => {
        listeners = process.listenerCount('SIGINT');
        return { kind: 'listed' };
      },
    });
    expect(listeners).toBe(0);
  });

  it('asks for a repo when none is given', async () => {
    const { err } = capture();
    await expect(pullCommand(structuredClone(DEFAULTS), args([]))).rejects.toThrow('exit 1');
    expect(err.join('')).toMatch(/quail pull <owner\/repo>/);
  });
});
