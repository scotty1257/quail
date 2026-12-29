import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Worker as NodeWorker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelError } from '../src/model3d/mesh';
import { buildPart } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { CAD_READ_TIMEOUT_MS, type CadFormat, readCad } from '../src/model3d/read/cad';

/** Every worker thread started in this file, with whether it has exited, so a test can see none is left running. */
const workers = vi.hoisted(() => [] as { worker: NodeWorker; exited: boolean }[]);

/** Called with each worker as it starts, so a test can act at a known point of a read. */
const onStart = vi.hoisted(() => ({ current: (_worker: NodeWorker) => {} }));

/** When set, the next worker runs a script that never answers in place of the CAD worker. */
const hang = vi.hoisted(() => ({ current: false }));

vi.mock('node:worker_threads', async (original) => {
  const actual = await original<typeof import('node:worker_threads')>();
  class TrackedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      if (hang.current) super('setInterval(() => {}, 1000);', { eval: true });
      else super(...args);
      const entry = { worker: this as NodeWorker, exited: false };
      workers.push(entry);
      this.on('exit', () => {
        entry.exited = true;
      });
      onStart.current(this as NodeWorker);
    }
  }
  return { ...actual, Worker: TrackedWorker };
});

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'quail-model3d-cad-'));
  workers.length = 0;
  onStart.current = () => {};
  hang.current = false;
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Writes `text` into the temp directory under `name` and returns the path. */
function temp(name: string, text: string): string {
  const path = join(tmp, name);
  writeFileSync(path, text);
  return path;
}

/**
 * Resolves once every worker started so far has exited. A worker that has run OpenCascade exits only after V8 has
 * finished the WebAssembly tier-up compiles the read set off on background threads: Node drains them as the thread
 * ends. On the Mac that is a few milliseconds, but with a 2-thread V8 pool and every core busy it measured 0.8 to
 * 1.2 s, over vi.waitFor's default 1 s, and the CI runner (4 vCPUs, test files in parallel) missed it there (#216).
 * The worker still exits; it is only late, so the wait is 10 s.
 */
async function allExited(): Promise<boolean> {
  await vi.waitFor(() => expect(workers.every((w) => w.exited)).toBe(true), { timeout: 10_000 });
  return true;
}

/** What readCad makes of the file at `path`. */
const cadIn = (path: string, format: CadFormat, signal?: AbortSignal) =>
  readCad(readFileSync(path), basename(path), format, signal);

/** The size of a part's box along x, y and z. */
function extent(path: string) {
  return readModel(path).then((mesh) => {
    const { min, max } = buildPart(mesh).bounds;
    return [0, 1, 2].map((axis) => Math.round(max[axis] - min[axis]));
  });
}

// Most tests here start OpenCascade in a worker, some several times; under a busy full suite one start can take
// seconds, so vitest's default 5 s timed out. The reads themselves are fast: this only stops a slow machine failing.
describe('readCad', { timeout: 30_000 }, () => {
  it.each(['block.step', 'block.iges'])('%s is a block of 6 faces, 12 edges, 8 vertices', async (f) => {
    const p = buildPart(await readModel(fixture(f)));
    expect([p.faces.length, p.edges.length, p.vertices.length]).toEqual([6, 12, 8]);
    expect(p.faces.map((x) => Math.round(x.area)).sort((a, b) => a - b)).toEqual([200, 200, 300, 300, 600, 600]);
  });

  it.each(['block.step', 'block.iges'])('%s keeps its millimetres and says so', async (f) => {
    const mesh = await cadIn(fixture(f), f.endsWith('step') ? 'step' : 'iges');
    expect(mesh.units).toBe('mm');
    expect(mesh.cadFace).toHaveLength(mesh.triangles.length / 3);
    expect(await extent(fixture(f))).toEqual([10, 20, 30]);
  });

  it('keeps the lengths of a part in metres or inches as the file has them, and names the unit', async () => {
    const step = readFileSync(fixture('block.step'), 'utf8').replace('SI_UNIT(.MILLI.,.METRE.)', 'SI_UNIT($,.METRE.)');
    const metres = temp('metres.step', step);
    expect((await cadIn(metres, 'step')).units).toBe('m');
    expect(await extent(metres)).toEqual([10, 20, 30]);

    const iges = readFileSync(fixture('block.iges'), 'utf8').replace('1.0,2,2HMM,', '1.0,1,4HINCH,');
    const inches = temp('inches.iges', iges);
    expect((await cadIn(inches, 'iges')).units).toBe('in');
    expect(await extent(inches)).toEqual([10, 20, 30]);
  });

  it('refuses a .step that is not STEP, in words', async () => {
    const error = await readModel(fixture('not-step.step')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as Error).message).toContain('not-step.step');
    expect((error as Error).message).toMatch(/Check that it is a STEP file/);
    expect(await allExited()).toBe(true);
  });

  it('refuses a .brep that is not BREP, and an .iges that is not IGES', async () => {
    await expect(readModel(temp('notes.brep', 'just some notes\n'))).rejects.toThrow(
      /notes\.brep.*Check that it is a BREP file/,
    );
    await expect(readModel(temp('notes.igs', 'just some notes\n'))).rejects.toThrow(
      /notes\.igs.*Check that it is an IGES file/,
    );
  });

  it('refuses a part that tessellates to more than MAX_TRIANGLES before it is copied into one mesh', async () => {
    vi.resetModules();
    const counted: number[] = [];
    vi.doMock('../src/model3d/mesh', async (original) => ({
      ...(await original<typeof import('../src/model3d/mesh')>()),
      MAX_TRIANGLES: 10,
      checkTriangleCount: (count: number, name: string) => {
        counted.push(count);
        throw new ModelError(`${name} has ${count} triangles`);
      },
    }));
    try {
      const { readCad: readCadWithLimit } = await import('../src/model3d/read/cad');
      const block = readFileSync(fixture('block.step'));
      await expect(readCadWithLimit(block, 'block.step', 'step')).rejects.toThrow('block.step has 12 triangles');
      expect(counted).toEqual([12]);
    } finally {
      vi.doUnmock('../src/model3d/mesh');
      vi.resetModules();
    }
  });

  it.each([
    ['block.iges', 0.6],
    ['block.iges', 0.9],
    ['block.step', 0.6],
  ])('refuses %s cut short to %s of its length, naming the file', async (f, share) => {
    const text = readFileSync(fixture(f), 'utf8');
    const name = `cut-${f}`;
    const error = await readModel(temp(name, text.slice(0, Math.floor(text.length * share)))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).toMatch(/cut short/);
  });

  it.each(['block.iges', 'block.step'])('still reads %s with CRLF line endings and trailing whitespace', async (f) => {
    const text = `${readFileSync(fixture(f), 'utf8').replace(/\n/g, '\r\n')}  \r\n\n`;
    const p = buildPart(await readModel(temp(`crlf-${f}`, text)));
    expect(p.faces).toHaveLength(6);
  });

  it.each([
    ['bom.step', 'block.step', (t: string) => `\uFEFF${t}`],
    ['comment.step', 'block.step', (t: string) => `/* exported for a test */\n${t}`],
    ['trailing.step', 'block.step', (t: string) => `${t}/* after the end */\n${'\0'.repeat(16)}`],
    ['bom.iges', 'block.iges', (t: string) => `\uFEFF${t}`],
    ['cr.iges', 'block.iges', (t: string) => t.replace(/\n/g, '\r')],
  ])('reads %s, a valid variant of the block, as 6 faces in millimetres', async (name, f, change) => {
    const p = buildPart(await readModel(temp(name, change(readFileSync(fixture(f), 'utf8')))));
    expect(p.faces).toHaveLength(6);
    expect(p.units).toBe('mm');
  });

  it('gives up on a read that takes longer than CAD_READ_TIMEOUT_MS, in words, and ends its worker', async () => {
    hang.current = true;
    let started = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    onStart.current = () => started();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reading = cadIn(fixture('block.step'), 'step').catch((e: unknown) => e);
      await workerStarted;
      vi.advanceTimersByTime(CAD_READ_TIMEOUT_MS);
      const error = await reading;
      expect(error).toBeInstanceOf(ModelError);
      expect((error as Error).message).toMatch(/block\.step took longer than \d+ minutes/);
    } finally {
      vi.useRealTimers();
    }
    expect(workers).toHaveLength(1);
    expect(await allExited()).toBe(true);
  });

  it('starts one worker per read and none is left once it is done', async () => {
    await cadIn(fixture('block.step'), 'step');
    expect(workers).toHaveLength(1);
    expect(await allExited()).toBe(true);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    onStart.current = (worker) => worker.once('online', () => controller.abort());
    const reading = cadIn(fixture('block.step'), 'step', controller.signal);
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers).toHaveLength(1);
    expect(await allExited()).toBe(true);
  });

  it('does not start a worker when the signal is already aborted', async () => {
    await expect(cadIn(fixture('block.step'), 'step', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(workers).toHaveLength(0);
  });

  it('the engine main thread stays responsive during a read', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    let ticksWhenDone = -1;
    try {
      await cadIn(fixture('block.step'), 'step').then(() => {
        ticksWhenDone = ticks;
      });
    } finally {
      clearInterval(timer);
    }
    expect(ticksWhenDone).toBeGreaterThan(0);
  });
});
