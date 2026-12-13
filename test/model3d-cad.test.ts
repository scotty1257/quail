import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NodeWorker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelError } from '../src/model3d/mesh';
import { buildPart } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { readCad } from '../src/model3d/read/cad';

/** Every worker thread started in this file, with whether it has exited, so a test can see none is left running. */
const workers = vi.hoisted(() => [] as { worker: NodeWorker; exited: boolean }[]);

/** Called with each worker as it starts, so a test can act at a known point of a read. */
const onStart = vi.hoisted(() => ({ current: (_worker: NodeWorker) => {} }));

vi.mock('node:worker_threads', async (original) => {
  const actual = await original<typeof import('node:worker_threads')>();
  class TrackedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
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

/** Resolves once every worker started so far has exited. */
async function allExited(): Promise<boolean> {
  await vi.waitFor(() => expect(workers.every((w) => w.exited)).toBe(true));
  return true;
}

/** The size of a part's box along x, y and z. */
function extent(path: string) {
  return readModel(path).then((mesh) => {
    const { min, max } = buildPart(mesh).bounds;
    return [0, 1, 2].map((axis) => Math.round(max[axis] - min[axis]));
  });
}

describe('readCad', () => {
  it.each(['block.step', 'block.iges'])('%s is a block of 6 faces, 12 edges, 8 vertices', async (f) => {
    const p = buildPart(await readModel(fixture(f)));
    expect([p.faces.length, p.edges.length, p.vertices.length]).toEqual([6, 12, 8]);
    expect(p.faces.map((x) => Math.round(x.area)).sort((a, b) => a - b)).toEqual([200, 200, 300, 300, 600, 600]);
  });

  it.each(['block.step', 'block.iges'])('%s keeps its millimetres and says so', async (f) => {
    const mesh = await readCad(fixture(f), f.endsWith('step') ? 'step' : 'iges');
    expect(mesh.units).toBe('mm');
    expect(mesh.cadFace).toHaveLength(mesh.triangles.length / 3);
    expect(await extent(fixture(f))).toEqual([10, 20, 30]);
  });

  it('keeps the lengths of a part in metres or inches as the file has them, and names the unit', async () => {
    const step = readFileSync(fixture('block.step'), 'utf8').replace('SI_UNIT(.MILLI.,.METRE.)', 'SI_UNIT($,.METRE.)');
    const metres = temp('metres.step', step);
    expect((await readCad(metres, 'step')).units).toBe('m');
    expect(await extent(metres)).toEqual([10, 20, 30]);

    const iges = readFileSync(fixture('block.iges'), 'utf8').replace('1.0,2,2HMM,', '1.0,1,4HINCH,');
    const inches = temp('inches.iges', iges);
    expect((await readCad(inches, 'iges')).units).toBe('in');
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
      await expect(readCadWithLimit(fixture('block.step'), 'step')).rejects.toThrow('block.step has 12 triangles');
      expect(counted).toEqual([12]);
    } finally {
      vi.doUnmock('../src/model3d/mesh');
      vi.resetModules();
    }
  });

  it('starts one worker per read and none is left once it is done', async () => {
    await readCad(fixture('block.step'), 'step');
    expect(workers).toHaveLength(1);
    expect(await allExited()).toBe(true);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    onStart.current = (worker) => worker.once('online', () => controller.abort());
    const reading = readCad(fixture('block.step'), 'step', controller.signal);
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers).toHaveLength(1);
    expect(await allExited()).toBe(true);
  });

  it('does not start a worker when the signal is already aborted', async () => {
    await expect(readCad(fixture('block.step'), 'step', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(workers).toHaveLength(0);
  });

  it('the engine main thread stays responsive during a read', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    let ticksWhenDone = -1;
    try {
      await readCad(fixture('block.step'), 'step').then(() => {
        ticksWhenDone = ticks;
      });
    } finally {
      clearInterval(timer);
    }
    expect(ticksWhenDone).toBeGreaterThan(0);
  });
});
