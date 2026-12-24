import { join } from 'node:path';
import type { BufferAttribute, LineSegments, Mesh, MeshBasicMaterial, Object3D, WebGLRenderer } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildPart, type Part } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { newScene, select } from '../src/model3d/scene';
import { decodePart, encodePart } from '../src/model3d/wire';

/*
 * What the renderer hands the GPU, with everything but WebGL real: three's own objects, given to a stand-in that keeps
 * what it was last asked to draw and the colour it cleared to.
 */
const gpu = vi.hoisted(() => ({ view: undefined as Object3D | undefined, clear: '' }));
vi.mock('three', async (original) => ({
  ...(await original<object>()),
  WebGLRenderer: class implements Partial<WebGLRenderer> {
    setPixelRatio() {}
    setSize() {}
    setRenderTarget() {}
    setClearColor(color: unknown) {
      gpu.clear = String(color);
    }
    clear() {}
    render(view: Object3D) {
      gpu.view = view;
    }
  },
}));

let part: Part;
beforeAll(async () => {
  part = buildPart(await readModel(join(__dirname, 'fixtures', 'model3d', 'cube.stl')));
});

/** The colours of the drawing: each distinct one on the part's faces, and each set of lines' (the selection's too). */
function drawn() {
  const faces = new Set<string>();
  const outlines: string[] = [];
  gpu.view?.traverse((o) => {
    const color = (o as Mesh).geometry?.getAttribute('color') as BufferAttribute | undefined;
    if (color)
      for (let v = 0; v < color.count; v++)
        faces.add([color.getX(v), color.getY(v), color.getZ(v)].map((c) => c.toFixed(3)).join(' '));
    const m = (o as LineSegments).material as MeshBasicMaterial | undefined;
    if ((o as LineSegments).isLineSegments && m) outlines.push(`#${m.color.getHexString('')}`);
  });
  return { faces: [...faces], outlines };
}

describe('PartRenderer.setColors', () => {
  it('draws a part already on screen, and what is selected on it, in the new colours', async () => {
    const { PartRenderer } = await import('../web/src/viewer/renderer');
    const canvas = { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement;
    const renderer = new PartRenderer(canvas);
    const file = { path: '/p/cube.stl', format: 'stl', size: 1, mtimeMs: 1 } as const;
    renderer.setColors({ background: '#eeeeee', accent: '#ff0000' });
    renderer.setPart(decodePart(encodePart(part, 'mesh-1')), 'mesh-1');
    renderer.setScene(select(newScene(file, part), ['f1']));
    renderer.render();
    const light = drawn();
    expect(gpu.clear).toBe('#eeeeee');
    expect(light.outlines).toContain('#ff0000');

    renderer.setColors({ background: '#111111', accent: '#0000ff' });
    renderer.render();
    const dark = drawn();
    expect(gpu.clear).toBe('#111111');
    expect(dark.outlines).toContain('#0000ff');
    expect(dark.outlines).not.toContain('#ff0000');
    // One colour for the selected face and one for the rest: only the selected one's tint is the theme's.
    expect(light.faces).toHaveLength(2);
    expect(dark.faces).toHaveLength(2);
    expect(dark.faces.filter((c) => light.faces.includes(c))).toHaveLength(1);
  });
});
