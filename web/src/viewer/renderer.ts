import {
  AlwaysStencilFunc,
  AmbientLight,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  ColorManagement,
  DecrementWrapStencilOp,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  Group,
  IncrementWrapStencilOp,
  LessEqualDepth,
  LinearSRGBColorSpace,
  LineBasicMaterial,
  LineSegments,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  NotEqualStencilFunc,
  type Object3D,
  Plane,
  PlaneGeometry,
  Points,
  PointsMaterial,
  ReplaceStencilOp,
  Camera as ThreeCamera,
  Scene as ThreeScene,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
} from 'three';
import { FJORD } from '../../../src/art/palette';
import type { Camera } from '../../../src/model3d/camera';
import type { PieceKind } from '../../../src/model3d/part';
import { SNAPSHOT } from '../../../src/model3d/pick';
import type { Scene } from '../../../src/model3d/scene';
import type { WirePart } from '../../../src/model3d/wire';
import {
  capturePointScale,
  type DrawList,
  drawList,
  faceIndex,
  faceOutline,
  idKinds,
  labelsOnScreen,
  meshBuffers,
  rgbOf,
} from './drawlist';
import { drawFlags, flagMeasure, leaderCasing } from './flagdraw';
import { type FlagBox, flagAt, flagBoxesToAvoid, flagPins, layoutFlags, leaderOf, outlineOf } from './flaglayout';
import { idColor, nearestOfKind, pieceOfColor } from './idcolor';
import { type Anchor, pieceAnchors, placeTags, TAG_FONT, type TagBox } from './labels';
import { cameraMatrices, projectInPane } from './orbit';
import { type Capture, canDraw, pngBase64 } from './snapshot';

/**
 * The only module that touches three and WebGL: it turns a part and a scene into pictures, on screen, as a snapshot,
 * and as the colour-id pass that says which piece covers a pixel. Every decision a test can check (colours, the clip
 * plane, labels, the camera, ids) is made in drawlist.ts, orbit.ts and idcolor.ts; this file only hands their answers
 * to the GPU.
 *
 * Colour management is off and the output is linear: every colour quail gives three is already the sRGB value to show,
 * and the id pass must read back exactly the bytes it drew. With it on, three would convert on screen but not into a
 * render target, and a snapshot would come out darker than the pane.
 */
ColorManagement.enabled = false;

/** The pane's and the snapshot's colours that come from the page's theme. */
export interface ViewerColors {
  background: string;
  accent: string;
}

/** A snapshot's background: light and fixed, so the model sees the same picture whatever the owner's theme. */
const SNAPSHOT_BACKGROUND = '#f4f5f7';
/**
 * The part's drawn edges: dark enough to read as lines on any part colour, soft enough not to look like a
 * wireframe.
 */
const EDGE_COLOR = '#3a3f47';
/** How far around a click an edge or vertex is looked for, in CSS pixels. */
const PICK_RADIUS = 8;
/** Edges and vertices in the id pass: vertices as squares this many pixels wide so a snapshot can count them. */
const VERTEX_ID_SIZE = 7;
/** Selected vertices, drawn as accent squares this many pixels wide. */
const SELECTED_POINT_SIZE = 8;
/** The share of the accent mixed into a selected face, so a selection shows even where its outline is hidden. */
const SELECTED_TINT = 0.35;
/** The light's share of π, the intensity at which three's Lambert surface shows its full colour. */
const AMBIENT = 0.45;
const HEADLIGHT = 0.7;

/** The pieces of the part that are drawn, built once per part. */
interface PartObjects {
  part: WirePart;
  /** The mesh the part was sent as: a snapshot is drawn only when it is the scene's. */
  meshId: string;
  faceOf: Uint32Array;
  shaded: Mesh;
  edges: LineSegments;
  highlight: LineSegments;
  highlightPoints: Points;
  idFaces: Mesh;
  idEdges: LineSegments;
  idVertices: Points;
  /** The cut's stencil passes and cap, one set per three scene (an object has one parent). */
  caps: { group: Group; cap: Mesh }[];
  geometries: BufferGeometry[];
  materials: Material[];
}

/** Draws a part and its scene with three: the pane, snapshots, and picking. */
export class PartRenderer {
  private readonly renderer: WebGLRenderer;
  private readonly camera = new ThreeCamera();
  private readonly view = new ThreeScene();
  private readonly ids = new ThreeScene();
  private readonly light = new DirectionalLight(0xffffff, HEADLIGHT * Math.PI);
  private readonly clipPlane = new Plane();
  /** The planes every clipped material holds (the same array): the cut, or none. */
  private readonly clipPlanes: Plane[] = [];
  private objects?: PartObjects;
  private scene?: Scene;
  private list?: DrawList;
  /** The owner's camera while a hand move is not yet the engine's; undefined follows the scene. */
  private handCamera?: Camera;
  /** Whether the browser took the WebGL context away: nothing can be drawn or read back until it is restored. */
  private lost = false;
  private readonly onLost = (e: Event) => {
    // Without preventDefault the browser never restores the context.
    e.preventDefault();
    this.lost = true;
    this.onContext?.(true);
  };
  private readonly onRestored = () => {
    this.lost = false;
    // Every GPU handle died with the old context: the targets go, and the part is built again from the bytes kept.
    for (const t of this.targets.values()) t.dispose();
    this.targets.clear();
    const o = this.objects;
    if (o) this.setPart(o.part, o.meshId);
    this.onContext?.(false);
  };
  /** The flags drawn on the pane's overlay, in CSS pixels, for flagAt. */
  private paneFlags: FlagBox[] = [];
  /** Fjord's light surface and accent, until the pane's theme is read; see themeColors in views/Viewer.tsx. */
  private colors: ViewerColors = { background: FJORD.light.surface, accent: FJORD.light.accent };
  private size = { width: 1, height: 1, ratio: 1 };
  private readonly targets = new Map<string, WebGLRenderTarget>();

  /**
   * `labels` is a 2D canvas laid over `canvas` for piece numbers. `onContext` hears when the WebGL context is lost
   * (true) and when it is back and the part rebuilt (false). Throws when the browser gives no WebGL context; the pane
   * then shows why, and answers a snapshot with the reason (NO_WEBGL).
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly labels?: HTMLCanvasElement,
    private readonly onContext?: (lost: boolean) => void,
  ) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, stencil: true });
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
    this.renderer.outputColorSpace = LinearSRGBColorSpace;
    this.renderer.localClippingEnabled = true;
    this.camera.matrixAutoUpdate = false;
    this.view.add(new AmbientLight(0xffffff, AMBIENT * Math.PI), this.light, this.light.target);
  }

  /** Takes the theme's colours, for a part already drawn too: a selected face's tint is in its buffers. */
  setColors(colors: ViewerColors): void {
    this.colors = colors;
    this.update();
  }

  /** The canvas's size in CSS pixels and the display's pixel ratio. The canvas's CSS size is the stylesheet's. */
  resize(width: number, height: number, ratio: number): void {
    this.size = { width: Math.max(1, width), height: Math.max(1, height), ratio };
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(this.size.width, this.size.height, false);
  }

  /** Builds the GPU buffers for a part sent as mesh `meshId`, freeing the last one's. */
  setPart(part: WirePart, meshId: string): void {
    this.freePart();
    this.objects = { ...buildObjects(part, this.clipPlanes), meshId };
    const o = this.objects;
    this.view.add(o.shaded, o.edges, o.highlight, o.highlightPoints, o.caps[0].group, o.caps[0].cap);
    this.ids.add(o.idFaces, o.idEdges, o.idVertices, o.caps[1].group, o.caps[1].cap);
    this.update();
  }

  /** Takes the engine's scene: colours, clip, selection, numbers and camera. Snapshots always draw this one. */
  setScene(scene: Scene): void {
    this.scene = scene;
    this.update();
  }

  /** Frees the part, for a scene whose mesh is not the one drawn: the old part must not be shown under it. */
  dropPart(): void {
    this.freePart();
    this.list = undefined;
  }

  /** The camera the pane shows while the owner's hand move is not yet the engine's; undefined follows the scene. */
  setHandCamera(camera: Camera | undefined): void {
    this.handCamera = camera;
  }

  private update(): void {
    const scene = this.scene;
    if (!this.objects || !scene) return;
    this.list = drawList(scene, this.objects.part);
    this.applyColors(this.list);
    this.applyClip(this.list);
    this.applyHighlight(this.list);
  }

  /** Whether there is something to draw on screen: a part, its scene, and a live context. */
  get ready(): boolean {
    return this.objects !== undefined && this.scene !== undefined && !this.lost;
  }

  /** Whether the browser has taken the WebGL context back and not given another yet. */
  get contextLost(): boolean {
    return this.lost;
  }

  /** Whether a snapshot of the scene with mesh `sceneMeshId` can be drawn now (see canDraw). */
  canSnapshot(sceneMeshId: string | undefined): boolean {
    return (
      this.scene !== undefined && canDraw({ sceneMeshId, partMeshId: this.objects?.meshId, contextLost: this.lost })
    );
  }

  /** Draws the pane, and its piece numbers when the scene asks for them. */
  render(): void {
    if (this.lost) return;
    if (!this.ready) {
      this.renderer.setClearColor(this.colors.background, 1);
      this.renderer.clear();
      this.clearLabels();
      return;
    }
    const aspect = this.size.width / this.size.height;
    this.place(this.currentCamera(), aspect);
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(this.colors.background, 1);
    this.renderer.render(this.view, this.camera);
    this.drawPaneLabels(aspect);
  }

  /** The piece of `kind` under CSS pixel (x, y) of the pane, by the id pass; undefined over the background. */
  pieceAt(x: number, y: number, kind: PieceKind): string | undefined {
    if (!this.ready) return undefined;
    const { width, height, ratio } = this.size;
    const w = Math.round(width * ratio);
    const h = Math.round(height * ratio);
    const pixels = this.idPass(this.currentCamera(), w, h, kind === 'face' ? ['face'] : ['face', kind]);
    // Rows come back bottom first.
    return nearestOfKind(pixels, w, h, x * ratio, h - 1 - y * ratio, kind, Math.round(PICK_RADIUS * ratio));
  }

  /** The id of the flag whose box is under CSS pixel (x, y) of the pane, as last drawn; undefined elsewhere. */
  flagAt(x: number, y: number): number | undefined {
    return flagAt(this.paneFlags, x, y);
  }

  /**
   * Draws the scene's camera to an off-screen picture of exactly SNAPSHOT.width × SNAPSHOT.height, whatever the pane's
   * size or the display's pixel ratio, with piece numbers of the kind asked for on top. `scale` below 1 draws at that
   * resolution and stretches it to the full size, for a PNG too large at full detail. `visible` comes from the id
   * pass (the kinds idKinds names for the numbers asked), with slivers and specks left out as pieceAnchors leaves
   * them out. The scene's flags go on top, and those whose piece the id pass does not show are `hiddenFlags`.
   */
  capture(numbers: Scene['numbers'], scale = 1): Capture {
    this.scalePoints(capturePointScale(this.renderer.getPixelRatio()));
    try {
      return this.drawCapture(numbers, scale);
    } finally {
      this.scalePoints(1);
    }
  }

  /** Points' sizes times `factor`: three multiplies them by the pixel ratio, which a capture must not inherit. */
  private scalePoints(factor: number): void {
    const o = this.objects;
    if (!o) return;
    (o.idVertices.material as PointsMaterial).size = VERTEX_ID_SIZE * factor;
    (o.highlightPoints.material as PointsMaterial).size = SELECTED_POINT_SIZE * factor;
  }

  private drawCapture(numbers: Scene['numbers'], scale: number): Capture {
    const o = this.objects;
    const scene = this.scene;
    if (!o || !scene || this.lost) throw new Error('no part is drawn yet');
    // The GPU already holds the scene's colours and clip; only the numbers asked for differ from the pane's.
    const list = drawList({ ...scene, numbers }, o.part);
    const camera = scene.camera;
    const { width, height } = SNAPSHOT;
    const aspect = width / height;
    const ids = topFirst(this.idPass(camera, width, height, idKinds(numbers, flagged(list))), width, height);
    const anchors = anchorsFor(ids, width, height, list, camera, aspect);
    // Edges or vertices drawn only so that flags on them can be found are left out of `visible`. Drawing them still
    // takes their pixels from the faces they lie on, so flagging an edge or vertex trims the faces' shares a little.
    const reported = new Set(idKinds(numbers).map((k) => k[0]));
    const visible = anchors.filter((a) => reported.has(a.name[0])).map(({ name, share }) => ({ name, share }));

    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const target = this.target('picture', w, h, 4);
    this.place(camera, aspect);
    this.renderer.setRenderTarget(target);
    this.renderer.setClearColor(SNAPSHOT_BACKGROUND, 1);
    this.renderer.clear();
    this.renderer.render(this.view, this.camera);
    const pixels = new Uint8Array(4 * w * h);
    this.renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
    this.renderer.setRenderTarget(null);

    const picture = canvasOf(w, h);
    const image = new ImageData(w, h);
    // Rows come back bottom first; an image's top row is first.
    for (let row = 0; row < h; row++)
      image.data.set(pixels.subarray(4 * w * (h - 1 - row), 4 * w * (h - row)), 4 * w * row);
    picture.getContext('2d')?.putImageData(image, 0, 0);
    const out = scale === 1 ? picture : canvasOf(width, height);
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('the browser gave no 2D canvas');
    if (out !== picture) ctx.drawImage(picture, 0, 0, width, height);

    const idPicture = { ids, w: width, h: height, ratio: 1, anchors };
    const flags = flagsFor(idPicture, { list, camera, aspect }, flagMeasure(ctx));
    drawTags(ctx, tagsFor(idPicture, list, flags), 1);
    drawFlags(ctx, flags, 1);
    const hiddenFlags = flags.filter((f) => f.hidden).map((f) => f.id);
    return { png: pngBase64(out.toDataURL('image/png')), visible, hiddenFlags };
  }

  /** Frees every GPU resource: the part's buffers, the off-screen targets, and the WebGL context itself. */
  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    this.freePart();
    for (const t of this.targets.values()) t.dispose();
    this.targets.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  private currentCamera(): Camera {
    return this.handCamera ?? (this.scene as Scene).camera;
  }

  /** Puts three's camera and the headlight where the engine's camera is. */
  private place(c: Camera, aspect: number): void {
    const m = cameraMatrices(c, aspect);
    this.camera.matrix.fromArray(m.world);
    this.camera.matrixWorld.fromArray(m.world);
    this.camera.matrixWorldInverse.fromArray(m.worldInverse);
    this.camera.projectionMatrix.fromArray(m.projection);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    this.light.position.set(m.world[12], m.world[13], m.world[14]);
    this.light.target.position.set(...c.target);
    this.light.target.updateMatrixWorld();
  }

  /**
   * Draws the id pass at w × h into an off-screen target without antialiasing (so every pixel is one piece's exact
   * colour) and returns its RGBA pixels, rows bottom first. `kinds` says what is drawn besides faces (idKinds).
   */
  private idPass(c: Camera, w: number, h: number, kinds: PieceKind[]): Uint8Array {
    const o = this.objects as PartObjects;
    o.idEdges.visible = kinds.includes('edge');
    o.idVertices.visible = kinds.includes('vertex');
    const target = this.target('ids', w, h, 0);
    this.place(c, w / h);
    this.renderer.setRenderTarget(target);
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.clear();
    this.renderer.render(this.ids, this.camera);
    const pixels = new Uint8Array(4 * w * h);
    this.renderer.readRenderTargetPixels(target, 0, 0, w, h, pixels);
    this.renderer.setRenderTarget(null);
    return pixels;
  }

  /** An off-screen target of this size, kept for the next call of the same kind. */
  private target(kind: string, w: number, h: number, samples: number): WebGLRenderTarget {
    const known = this.targets.get(kind);
    if (known && known.width === w && known.height === h) return known;
    known?.dispose();
    const made = new WebGLRenderTarget(w, h, { samples, stencilBuffer: true });
    this.targets.set(kind, made);
    return made;
  }

  /** Each face's colour into the shaded mesh's per-vertex colours; selected faces take a tint of the accent. */
  private applyColors(list: DrawList): void {
    const o = this.objects as PartObjects;
    const selected = new Set(list.highlighted.map((n) => faceIndex(n, o.part)).filter((i) => i !== undefined));
    const accent = rgbOf(this.colors.accent);
    const attribute = o.shaded.geometry.getAttribute('color') as BufferAttribute;
    for (let v = 0; v < o.faceOf.length; v++) {
      const f = o.faceOf[v];
      for (let k = 0; k < 3; k++) {
        const own = list.faceColors[3 * f + k];
        attribute.array[3 * v + k] = selected.has(f) ? own + (accent[k] - own) * SELECTED_TINT : own;
      }
    }
    attribute.needsUpdate = true;
    (o.caps[0].cap.material as MeshLambertMaterial).color.setRGB(...rgbOf((this.scene as Scene).partColor));
  }

  /** The cutting plane on every clipped material, and the cap placed on it; all of it hidden with no clip. */
  private applyClip(list: DrawList): void {
    const o = this.objects as PartObjects;
    const clip = list.clip;
    this.clipPlanes.length = 0;
    if (clip) this.clipPlanes.push(this.clipPlane.set(new Vector3(...clip.normal), clip.constant));
    for (const { group, cap } of o.caps) {
      group.visible = clip !== undefined;
      cap.visible = clip !== undefined;
      if (!clip) continue;
      const centre = new Vector3(
        (o.part.bounds.min[0] + o.part.bounds.max[0]) / 2,
        (o.part.bounds.min[1] + o.part.bounds.max[1]) / 2,
        (o.part.bounds.min[2] + o.part.bounds.max[2]) / 2,
      );
      this.clipPlane.projectPoint(centre, cap.position);
      // The cap faces the side that was cut away, where the viewer looks into the cut from.
      cap.lookAt(cap.position.clone().sub(this.clipPlane.normal));
      cap.updateMatrixWorld();
    }
  }

  /** The selection outlined in the accent colour: selected faces' borders, selected edges, selected vertices. */
  private applyHighlight(list: DrawList): void {
    const o = this.objects as PartObjects;
    const segments: number[] = [];
    const points: number[] = [];
    for (const name of list.highlighted) {
      const face = faceIndex(name, o.part);
      if (face !== undefined) segments.push(...faceOutline(o.part, face));
      const edge = /^e([1-9]\d*)$/.exec(name);
      const points3 = edge ? o.part.edges[Number(edge[1]) - 1]?.points : undefined;
      if (points3) for (let i = 0; i + 3 < points3.length; i += 3) segments.push(...points3.subarray(i, i + 6));
      const vertex = /^v([1-9]\d*)$/.exec(name);
      const at = vertex ? o.part.vertices[Number(vertex[1]) - 1]?.position : undefined;
      if (at) points.push(...at);
    }
    // New geometries, the old ones freed: a replaced attribute would keep its GPU buffer until its geometry went.
    o.highlight.geometry.dispose();
    o.highlight.geometry = new BufferGeometry().setAttribute(
      'position',
      new BufferAttribute(new Float32Array(segments), 3),
    );
    o.highlightPoints.geometry.dispose();
    o.highlightPoints.geometry = new BufferGeometry().setAttribute(
      'position',
      new BufferAttribute(new Float32Array(points), 3),
    );
    for (const m of [o.highlight.material, o.highlightPoints.material] as (LineBasicMaterial | PointsMaterial)[])
      m.color.setRGB(...rgbOf(this.colors.accent));
  }

  private clearLabels(): void {
    this.paneFlags = [];
    const ctx = this.labels?.getContext('2d');
    if (this.labels && ctx) ctx.clearRect(0, 0, this.labels.width, this.labels.height);
  }

  /**
   * The pane's piece numbers (for visible pieces only, when the scene asks for numbers) and the scene's flags on the
   * overlay canvas, from one id pass at the overlay's resolution.
   */
  private drawPaneLabels(aspect: number): void {
    const canvas = this.labels;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !this.list || !this.scene) return;

    const { width, height, ratio } = this.size;
    const w = Math.round(width * ratio);
    const h = Math.round(height * ratio);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);
    this.paneFlags = [];
    const list = this.list;
    if (list.labels.length === 0 && list.flags.length === 0) return;
    const camera = this.currentCamera();
    const ids = topFirst(this.idPass(camera, w, h, idKinds(this.scene.numbers, flagged(list))), w, h);
    const anchors = anchorsFor(ids, w, h, list, camera, aspect);
    const picture = { ids, w, h, ratio, anchors };
    this.paneFlags = flagsFor(picture, { list, camera, aspect }, flagMeasure(ctx));
    drawTags(ctx, tagsFor(picture, list, this.paneFlags), ratio);
    drawFlags(ctx, this.paneFlags, ratio, leaderCasing(this.colors.background));
  }

  private freePart(): void {
    const o = this.objects;
    if (!o) return;
    this.view.remove(o.shaded, o.edges, o.highlight, o.highlightPoints, o.caps[0].group, o.caps[0].cap);
    this.ids.remove(o.idFaces, o.idEdges, o.idVertices, o.caps[1].group, o.caps[1].cap);
    for (const g of o.geometries) g.dispose();
    o.highlight.geometry.dispose();
    o.highlightPoints.geometry.dispose();
    for (const m of o.materials) m.dispose();
    this.objects = undefined;
  }
}

/** A canvas that is never put on the page, for building a snapshot. Its size is set through attributes. */
function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** An id picture with its rows turned top first, as labels.ts reads it (WebGL reads them bottom first). */
function topFirst(pixels: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(pixels.length);
  for (let row = 0; row < h; row++) out.set(pixels.subarray(4 * w * (h - 1 - row), 4 * w * (h - row)), 4 * w * row);
  return out;
}

/** The pieces the scene's flags are on. */
function flagged(list: DrawList): string[] {
  return list.flags.map((f) => f.target);
}

/**
 * The pieces an id picture shows, with anchors aimed at each label's and flag's projected point (a face's centre, an
 * edge's middle), so a number or a pin sits as near its geometric place as the piece's own pixels allow.
 */
function anchorsFor(ids: Uint8Array, w: number, h: number, list: DrawList, camera: Camera, aspect: number): Anchor[] {
  const points = [...list.labels, ...list.flags.map((f) => ({ name: f.target, at: f.at }))];
  const all = new Set(points.map((l) => l.name));
  const hints = new Map(labelsOnScreen(points, all, camera, aspect).map((l) => [l.name, { x: l.x * w, y: l.y * h }]));
  return pieceAnchors(ids, w, h, hints);
}

/** An id pass read back (top row first, w × h pixels, `ratio` pixels to a layout unit) and the anchors found in it. */
interface IdPicture {
  ids: Uint8Array;
  w: number;
  h: number;
  ratio: number;
  anchors: Anchor[];
}

/**
 * The scene's flags laid out over an id picture: pinned at their pieces' anchors (hidden, at their projected points,
 * when the picture shows no anchor), boxed around the part's outline. In layout units.
 */
function flagsFor(
  { ids, w, h, ratio, anchors }: IdPicture,
  { list, camera, aspect }: { list: DrawList; camera: Camera; aspect: number },
  measure: (text: string) => number,
): FlagBox[] {
  if (list.flags.length === 0) return [];
  const frame = { width: w / ratio, height: h / ratio };
  const seen = new Map(anchors.map((a) => [a.name, { x: a.x / ratio, y: a.y / ratio }]));
  const projected = list.flags.map((f) => {
    const p = projectInPane(camera, aspect, f.at);
    return { ...f, at: { x: p.x * frame.width, y: p.y * frame.height } };
  });
  return layoutFlags(flagPins(projected, seen, frame), frame, outlineOf(ids, w, h, ratio), measure);
}

/**
 * The numbered pieces' tags, placed so none overlaps another or a flag's box or pin, no leader runs through one, and
 * each sits on its own piece.
 */
function tagsFor({ ids, w, h, ratio: scale, anchors }: IdPicture, list: DrawList, flags: FlagBox[]): TagBox[] {
  const numbered = new Set(list.labels.map((l) => l.name));
  const owns = (name: string, x: number, y: number) => {
    const i = 4 * (y * w + x);
    return pieceOfColor(ids[i], ids[i + 1], ids[i + 2]) === name;
  };
  return placeTags(
    anchors.filter((a) => numbered.has(a.name)),
    owns,
    w,
    h,
    scale,
    flagBoxesToAvoid(flags, scale),
    flags.map((f) => leaderOf(f, scale)),
  );
}

/** Piece numbers as small dark tags in the boxes placeTags chose; `ratio` scales the text for a dense display. */
function drawTags(ctx: CanvasRenderingContext2D, tags: TagBox[], ratio: number): void {
  ctx.font = `600 ${TAG_FONT * ratio}px ui-monospace, Menlo, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const tag of tags) {
    ctx.fillStyle = 'rgba(20, 22, 28, 0.82)';
    ctx.beginPath();
    ctx.roundRect(tag.x - tag.w / 2, tag.y - tag.h / 2, tag.w, tag.h, 4 * ratio);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(tag.name, tag.x, tag.y + 0.5 * ratio);
  }
}

/** Every three object a part needs, sharing buffers between the shaded view and the id pass. */
function buildObjects(part: WirePart, clipPlanes: Plane[]): Omit<PartObjects, 'meshId'> {
  const b = meshBuffers(part);
  const position = new BufferAttribute(b.positions, 3);
  const index = new BufferAttribute(b.index, 1);
  const geometries: BufferGeometry[] = [];
  const materials: Material[] = [];
  const geometry = (attributes: Record<string, BufferAttribute>, withIndex = false) => {
    const g = new BufferGeometry();
    for (const [name, a] of Object.entries(attributes)) g.setAttribute(name, a);
    if (withIndex) g.setIndex(index);
    geometries.push(g);
    return g;
  };
  const material = <M extends Material>(m: M) => {
    materials.push(m);
    return m;
  };

  // The shaded part: per-vertex colours (set per scene), pushed back a little so its edges draw on top of it.
  const surface = geometry(
    {
      position,
      normal: new BufferAttribute(b.normals, 3),
      color: new BufferAttribute(new Float32Array(b.positions.length), 3),
    },
    true,
  );
  const shaded = new Mesh(
    surface,
    material(
      new MeshLambertMaterial({
        vertexColors: true,
        side: DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        clippingPlanes: clipPlanes,
      }),
    ),
  );

  const faceIds = new Uint8Array(3 * b.faceOf.length);
  for (let v = 0; v < b.faceOf.length; v++) faceIds.set(idColor('face', b.faceOf[v]), 3 * v);
  const idFaces = new Mesh(
    geometry({ position, color: new BufferAttribute(faceIds, 3, true) }, true),
    material(
      new MeshBasicMaterial({
        vertexColors: true,
        // Both sides, as the engine's visibility test counts them: STL winding is often inconsistent and nothing
        // reorients it, so front-only would cull a face wound inwards (or a whole part exported inside out) and name
        // far faces at near faces' pixels. The one-pixel tie a back face can win along the silhouette is a sliver,
        // which pieceAnchors leaves out of the numbers and of `visible`.
        side: DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        clippingPlanes: clipPlanes,
      }),
    ),
  );

  // Edges: every polyline as segments, with each segment's id colour beside it.
  const edgePoints: number[] = [];
  const edgeIds: number[] = [];
  part.edges.forEach((e, i) => {
    const id = idColor('edge', i);
    for (let p = 0; p + 3 < e.points.length; p += 3) {
      edgePoints.push(...e.points.subarray(p, p + 6));
      edgeIds.push(...id, ...id);
    }
  });
  const edgePosition = new BufferAttribute(new Float32Array(edgePoints), 3);
  const edges = new LineSegments(
    geometry({ position: edgePosition }),
    material(new LineBasicMaterial({ color: EDGE_COLOR, clippingPlanes: clipPlanes })),
  );
  const idEdges = new LineSegments(
    geometry({ position: edgePosition, color: new BufferAttribute(new Uint8Array(edgeIds), 3, true) }),
    material(new LineBasicMaterial({ vertexColors: true, clippingPlanes: clipPlanes })),
  );

  const vertexIds = new Uint8Array(3 * part.vertices.length);
  for (let i = 0; i < part.vertices.length; i++) vertexIds.set(idColor('vertex', i), 3 * i);
  const idVertices = new Points(
    geometry({
      position: new BufferAttribute(new Float32Array(part.vertices.flatMap((v) => [...v.position])), 3),
      color: new BufferAttribute(vertexIds, 3, true),
    }),
    material(
      new PointsMaterial({
        vertexColors: true,
        size: VERTEX_ID_SIZE,
        sizeAttenuation: false,
        clippingPlanes: clipPlanes,
      }),
    ),
  );

  // The selection: always on top of the part's own edges, never hidden by its polygon offset.
  const highlight = new LineSegments(
    new BufferGeometry(),
    material(new LineBasicMaterial({ clippingPlanes: clipPlanes, depthFunc: LessEqualDepth })),
  );
  const highlightPoints = new Points(
    new BufferGeometry(),
    material(new PointsMaterial({ size: SELECTED_POINT_SIZE, sizeAttenuation: false, clippingPlanes: clipPlanes })),
  );

  const caps = [0, 1].map((n) => capFor(part, surface, n === 1, clipPlanes, material, geometries));
  for (const o of [shaded, idFaces, edges, idEdges, idVertices, highlight, highlightPoints] as Object3D[]) {
    o.renderOrder = 2;
    o.frustumCulled = false;
  }
  highlight.renderOrder = 3;
  highlightPoints.renderOrder = 3;
  return {
    part,
    faceOf: b.faceOf,
    shaded,
    edges,
    highlight,
    highlightPoints,
    idFaces,
    idEdges,
    idVertices,
    caps,
    geometries,
    materials,
  };
}

/**
 * The cap over a cut, by three's stencil method (examples/webgl_clipping_stencil): the part's back faces add one to
 * the stencil and its front faces take one away, so inside the solid the count is not zero; a plane on the cut is then
 * drawn only there. In the id pass the cap is black, the background: it hides what lies behind it but is no piece.
 * `clipPlanes` is the shared array the renderer fills with the cut, so the plane follows the scene.
 */
function capFor(
  part: WirePart,
  surface: BufferGeometry,
  forIds: boolean,
  clipPlanes: Plane[],
  material: <M extends Material>(m: M) => M,
  geometries: BufferGeometry[],
): { group: Group; cap: Mesh } {
  const group = new Group();
  for (const [side, op] of [
    [BackSide, IncrementWrapStencilOp],
    [FrontSide, DecrementWrapStencilOp],
  ] as const) {
    const pass = new Mesh(
      surface,
      material(
        new MeshBasicMaterial({
          side,
          clippingPlanes: clipPlanes,
          depthWrite: false,
          depthTest: false,
          colorWrite: false,
          stencilWrite: true,
          stencilFunc: AlwaysStencilFunc,
          stencilFail: op,
          stencilZFail: op,
          stencilZPass: op,
        }),
      ),
    );
    pass.renderOrder = 1;
    pass.frustumCulled = false;
    group.add(pass);
  }
  const size = 4 * Math.hypot(...[0, 1, 2].map((i) => part.bounds.max[i] - part.bounds.min[i])) || 1;
  const plane = new PlaneGeometry(size, size);
  geometries.push(plane);
  const stencil = {
    stencilWrite: true,
    stencilRef: 0,
    stencilFunc: NotEqualStencilFunc,
    stencilFail: ReplaceStencilOp,
    stencilZFail: ReplaceStencilOp,
    stencilZPass: ReplaceStencilOp,
    side: DoubleSide,
  } as const;
  const cap = new Mesh(
    plane,
    material(forIds ? new MeshBasicMaterial({ color: 0x000000, ...stencil }) : new MeshLambertMaterial(stencil)),
  );
  cap.renderOrder = 1.1;
  cap.frustumCulled = false;
  cap.onAfterRender = (renderer) => renderer.clearStencil();
  return { group, cap };
}
