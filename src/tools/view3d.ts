import { stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { PRESETS } from '../model3d/camera';
import { ModelError } from '../model3d/mesh';
import { describePart, describePiece, type Part, type PieceKind, parseTargets } from '../model3d/part';
import { pickAt, SNAPSHOT } from '../model3d/pick';
import { readPlacedModel } from '../model3d/read';
import {
  addFlag,
  COLOR_NAMES,
  colorWords,
  DEFAULT_PART_COLOR,
  editFlag,
  onlyFlagOn,
  pan,
  parseColor,
  removeFlag,
  resetView,
  type Scene,
  select,
  setClip,
  setColor,
  setView,
  showsPart,
  zoom,
} from '../model3d/scene';
import type { ReadPartFile, Viewer3d } from '../model3d/viewer';
import { resolvePath } from '../pathutil';
import { countOf } from '../util/count';
import { defineTool, givenNumber, type ToolContext, type ToolResult, traitsFor } from './registry';
import { displayPath, readTaintReason, secretPathReason } from './sensitive';

/** The tool's name. */
export const VIEW3D_TOOL = 'view3d';

const ACTIONS = [
  'open',
  'info',
  'view',
  'zoom',
  'pan',
  'clip',
  'color',
  'select',
  'flag',
  'snapshot',
  'reset',
] as const;
type Action = (typeof ACTIONS)[number];

type Args = {
  action: Action;
  path?: string;
  target?: string | number;
  preset?: keyof typeof PRESETS;
  azimuth?: number;
  elevation?: number;
  factor?: number;
  direction?: 'left' | 'right' | 'up' | 'down';
  amount?: number;
  axis?: 'x' | 'y' | 'z';
  position?: number | string;
  flip?: boolean;
  off?: boolean;
  color?: string;
  near?: string;
  kind?: PieceKind;
  text?: string;
  id?: number;
  remove?: boolean;
  numbers?: Scene['numbers'];
};

/** What every action but open answers when nothing is open. */
export const NO_PART = 'No part is open. Use action open with a path first.';

/** What snapshot answers, as an error, when no viewer is connected to draw the picture. */
export const NO_VIEWER =
  'The 3D viewer is not open. Open this conversation in the Quail app or quail web, or type /view3d.';

/** How far pan moves when no amount is given: a quarter of the picture, enough to see it move, not lose the part. */
const DEFAULT_PAN = 0.25;

/** The most visible pieces a snapshot names: the largest first, enough to orient by without a wall of names. */
const MAX_VISIBLE_NAMED = 40;

/** The most pieces a select answer describes one by one; beyond this it only names them. */
const MAX_DESCRIBED = 10;

/**
 * The view3d tool's file reader: the mesh, where its file really is, and the file's size and modified time for the
 * scene's fingerprint. Those two are taken before the read, so a file written while it is read looks changed at the
 * next resume rather than unchanged.
 */
export const readPartFile: ReadPartFile = async (path, signal) => {
  const info = await stat(path).catch(() => undefined);
  const { mesh, place } = await readPlacedModel(path, signal);
  return { mesh, place, size: info?.size ?? 0, mtimeMs: info?.mtimeMs ?? 0 };
};

const PIECE_WORD = /\b(face|faces|edge|edges|vertex|vertices)\s+(\d+)\b/gi;

/**
 * The usual slips in `target`, put right before anything sees the call: a number alone (a face: `12` → `f12`),
 * upper case (`F12`), a kind word before the number (`face 12`, `edge 3`), and lists written with "and" or spaces
 * (`f1 and f2` → `f1, f2`). A clip position that is certainly a percentage (50, "50%") becomes a fraction.
 */
export function fixView3dArgs(a: Args): Args {
  const out = { ...a };
  if (out.target !== undefined) out.target = fixTarget(out.target);
  if (out.position !== undefined) out.position = fixPosition(out.position);
  return out;
}

/**
 * A clip position as a fraction, when it certainly is a percentage: "30%", or a whole number from 2 to 100 (1 is
 * already the far end). Anything else is left as sent, for the clip action to refuse when it is outside 0–1: 1.5
 * could mean 1.5% or a slip, and a guess would cut the part in the wrong place.
 */
function fixPosition(position: number | string): number | string {
  const text = typeof position === 'string' ? position.trim() : undefined;
  const percent = text !== undefined ? /^(\d+(?:\.\d+)?)\s*%$/.exec(text)?.[1] : undefined;
  if (percent !== undefined) return Number(percent) / 100;
  const n = text !== undefined && /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : position;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 2 && n <= 100) return n / 100;
  return n;
}

/** One target as piece names separated by ", " (see fixView3dArgs); words it can't read are left for parseTargets. */
function fixTarget(target: string | number): string {
  if (typeof target === 'number') return `f${target}`;
  if (target.trim().toLowerCase() === 'part') return 'part';
  const joined = target.replace(PIECE_WORD, (_m, word: string, n: string) => `${word[0].toLowerCase()}${n}`);
  const words = joined.split(/[\s,;]+|\band\b/i).filter(Boolean);
  return words.map((w) => (/^\d+$/.test(w) ? `f${w}` : /^[fev]\d+$/i.test(w) ? w.toLowerCase() : w)).join(', ');
}

/** The piece kind a snapshot's numbers are for, in the singular. */
const NUMBER_WORDS = { faces: 'face', edges: 'edge', vertices: 'vertex' } as const;

const round = (n: number) => String(Number(n.toPrecision(4)) || 0);

/** The preset the camera's angles are, if any. */
function presetOf(scene: Scene): string | undefined {
  const { azimuth, elevation } = scene.camera;
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  return Object.entries(PRESETS).find(([, p]) => near(p.azimuth, azimuth) && near(p.elevation, elevation))?.[0];
}

/**
 * The scene in words, for a model that can't see the picture and for every answer that changes the view: which way
 * it looks, the clip, the colours, the selection, the flags and the piece numbers.
 */
export function describeView(scene: Scene, part: Part): string {
  const { camera } = scene;
  const preset = presetOf(scene);
  const angles = `azimuth ${round(camera.azimuth)}°, elevation ${round(camera.elevation)}°`;
  const lines = [
    `View: ${preset ? `the ${preset} view (${angles})` : angles}, ${camera.projection}, looking at ` +
      `(${camera.target.map(round).join(', ')}) from ${round(camera.distance)} away.`,
  ];
  if (scene.clip) {
    const i = { x: 0, y: 1, z: 2 }[scene.clip.axis];
    const cut = part.bounds.min[i] + scene.clip.position * (part.bounds.max[i] - part.bounds.min[i]);
    lines.push(
      `Clipped across ${scene.clip.axis} = ${round(cut)} (${round(scene.clip.position)} of the way through), ` +
        `keeping the part ${scene.clip.flip ? 'above' : 'below'} the cut.`,
    );
  }
  const colored = Object.entries(scene.colors).map(([name, hex]) => `${name} ${colorWords(hex)}`);
  const partColor = scene.partColor === DEFAULT_PART_COLOR ? 'the default grey' : colorWords(scene.partColor);
  lines.push(`Colours: the part ${partColor}${colored.length ? `; ${colored.join(', ')}` : ''}.`);
  if (scene.selection.length) lines.push(`Selected: ${scene.selection.join(', ')}.`);
  if (scene.flags.length)
    lines.push(`Flags: ${scene.flags.map((f) => `${f.id} on ${f.target} ${JSON.stringify(f.text)}`).join('; ')}.`);
  if (scene.numbers !== 'none') lines.push(`Snapshots show ${NUMBER_WORDS[scene.numbers]} numbers.`);
  return lines.join('\n');
}

/** A piece's facts, and what the scene does with it: its colour, whether it is selected, the flags on it. */
function pieceWithScene(part: Part, scene: Scene, name: string): string {
  const notes: string[] = [];
  if (scene.colors[name]) notes.push(`coloured ${colorWords(scene.colors[name])}`);
  if (scene.selection.includes(name)) notes.push('selected');
  for (const f of scene.flags.filter((f) => f.target === name)) notes.push(`flag ${f.id} ${JSON.stringify(f.text)}`);
  return describePiece(part, name) + (notes.length ? ` It is ${notes.join(', ')}.` : '');
}

/** The pieces `target` names, or a ModelError (from parseTargets) naming the valid range. */
const targetsOf = (part: Part, target: string | number | undefined) => parseTargets(part, String(target ?? ''));

/** One piece, or a ModelError when several or none are named. */
function oneTarget(part: Part, target: string | number | undefined, what: string): string {
  const names = targetsOf(part, target);
  if (names.length > 1) throw new ModelError(`${what} takes one piece; you named ${names.join(', ')}. Name one.`);
  return names[0];
}

/** "x,y" (or "x y") as snapshot pixels, or a ModelError saying how to write it. */
function pixelOf(near: string): { x: number; y: number } {
  const m = /^\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*$/.exec(near);
  const x = Number(m?.[1]);
  const y = Number(m?.[2]);
  if (!m || x < 0 || y < 0 || x > SNAPSHOT.width || y > SNAPSHOT.height)
    throw new ModelError(
      `near "${near}" isn't a point of a snapshot. Give "x,y" in pixels, x 0 to ${SNAPSHOT.width} and y 0 to ${SNAPSHOT.height}.`,
    );
  return { x, y };
}

/** A colour error that lists the names there are. */
function unknownColor(color: string): ModelError {
  const names = Object.keys(COLOR_NAMES).join(', ');
  return new ModelError(`"${color}" isn't a colour quail knows. Use one of ${names}, or hex like #rrggbb.`);
}

/** Runs one action on an open part; scene changes go through viewer.update only once the action has succeeded. */
async function runOnPart(a: Args, viewer: Viewer3d, part: Part, scene: Scene, ctx: ToolContext): Promise<ToolResult> {
  const changed = (next: Scene, said: string): ToolResult => {
    viewer.update(next);
    // From one picture without the part to another, nothing the model could see has changed.
    const moved = !isDeepStrictEqual(next, scene) && (showsPart(scene, part) || showsPart(next, part));
    return { output: `${said}\n${describeView(next, part)}`, summary: said, moved };
  };
  switch (a.action) {
    case 'open':
      throw new Error('open is handled before a part is needed');
    case 'info': {
      if (a.target === undefined || a.target === 'part')
        return { output: `${describePart(part)}\n${describeView(scene, part)}`, summary: 'the part' };
      const names = targetsOf(part, a.target);
      return { output: names.map((n) => pieceWithScene(part, scene, n)).join('\n'), summary: names.join(', ') };
    }
    case 'view': {
      if (a.target !== undefined) {
        const face = oneTarget(part, a.target, 'view with target');
        return changed(setView(scene, {}, part, face), `Looking straight at ${face}.`);
      }
      if (!a.preset && a.azimuth === undefined && a.elevation === undefined)
        throw new ModelError('Give preset (front, back, left, right, top, bottom, iso), or azimuth and elevation.');
      // Both angles as 0 beside a preset are a model filling in every parameter: taken as sent, "top" showed the front.
      const unused = a.preset && a.azimuth === 0 && a.elevation === 0;
      const angles = unused ? {} : { azimuth: a.azimuth, elevation: a.elevation };
      const next = setView(scene, { preset: a.preset, ...angles }, part);
      return changed(next, a.preset ? `Turned to the ${a.preset} view.` : 'Turned the view.');
    }
    case 'zoom': {
      // A factor of 0 is one the model doesn't use, so it fits the target or the part. A negative one is refused.
      if (a.factor) return changed(zoom(scene, part, { factor: a.factor }), `Zoomed by ${a.factor}.`);
      if (a.target !== undefined && a.target !== 'part') {
        const name = oneTarget(part, a.target, 'zoom');
        return changed(zoom(scene, part, { target: name }), `Zoomed to fit ${name}.`);
      }
      return changed(zoom(scene, part, {}), 'Zoomed to fit the part.');
    }
    case 'pan': {
      if (!a.direction) throw new ModelError('Give direction: left, right, up or down.');
      const amount = a.amount || DEFAULT_PAN;
      if (!(amount > 0 && amount <= 2))
        throw new ModelError(`Pan amount ${amount} can't be used. Give a share of the view, like 0.25.`);
      return changed(pan(scene, a.direction, amount), `Panned ${a.direction} by ${amount} of the view.`);
    }
    case 'clip': {
      if (a.off) return changed(setClip(scene, undefined), 'Clip off.');
      if (!a.axis) throw new ModelError('Give axis (x, y or z) and position (0 to 1 through the part), or off.');
      const position = a.position ?? 0.5;
      if (typeof position !== 'number' || !(position >= 0 && position <= 1))
        throw new ModelError(
          `Clip position ${position} can't be used. Give 0 to 1 through the part (0.5 is the middle), or a percentage like 50%.`,
        );
      const clip = { axis: a.axis, position, flip: a.flip ?? false };
      return changed(setClip(scene, clip), `Clipped across ${a.axis}.`);
    }
    case 'color': {
      if (a.target === undefined) throw new ModelError('Give target: pieces like f12, or part for the whole part.');
      const targets = a.target === 'part' ? ('part' as const) : targetsOf(part, a.target);
      const what = targets === 'part' ? 'the part' : targets.join(', ');
      if (a.off || a.color === undefined || /^(none|reset|default)$/i.test(a.color.trim()))
        return changed(setColor(scene, targets, undefined), `Took the colour off ${what}.`);
      const hex = parseColor(a.color);
      if (!hex) throw unknownColor(a.color);
      return changed(setColor(scene, targets, hex), `Coloured ${what} ${colorWords(hex)}.`);
    }
    case 'select': {
      if (a.off) return changed(select(scene, []), 'Cleared the selection.');
      let names: string[];
      if (a.near !== undefined) {
        const { x, y } = pixelOf(a.near);
        const kind = a.kind ?? 'face';
        const picked = pickAt(part, scene, x, y, kind);
        if (!picked)
          throw new ModelError(
            `No ${kind} of the part is at ${x},${y} in this view. Take a snapshot to see where the part is, or name pieces with target.`,
          );
        names = [picked];
      } else {
        if (a.target === undefined) throw new ModelError('Give target (pieces like f12), near and kind, or off.');
        names = targetsOf(part, a.target);
      }
      const next = select(scene, names);
      viewer.update(next);
      const described = names.slice(0, MAX_DESCRIBED).map((n) => describePiece(part, n));
      const more = names.length > MAX_DESCRIBED ? [`… and ${names.length - MAX_DESCRIBED} more.`] : [];
      return { output: [`Selected ${names.join(', ')}.`, ...described, ...more].join('\n'), summary: names.join(', ') };
    }
    case 'flag': {
      if (a.remove) {
        // The id counts as sent, 0 too: a wrong one is refused, never read as another flag.
        const gone = a.id ?? onlyFlagOn(scene, a.target ? oneTarget(part, a.target, 'A flag') : undefined);
        viewer.update(removeFlag(scene, gone));
        return { output: `Removed flag ${gone}.`, summary: `removed flag ${gone}` };
      }
      // Flags are numbered from 1, so id 0 is one the model doesn't use, and the call adds a flag.
      const id = givenNumber(a.id);
      if (id !== undefined) {
        if (a.text === undefined) throw new ModelError(`Give text to change flag ${id}, or remove true to remove it.`);
        const next = editFlag(scene, id, a.text);
        viewer.update(next);
        const flag = next.flags.find((f) => f.id === id)!;
        return {
          output: `Changed flag ${id} on ${flag.target}: ${JSON.stringify(flag.text)}.`,
          summary: `flag ${id}`,
        };
      }
      const target = oneTarget(part, a.target, 'A flag');
      if (a.text === undefined) throw new ModelError('Give text, a short note to pin to the piece.');
      const { scene: next, id: added } = addFlag(scene, target, a.text);
      viewer.update(next);
      const text = next.flags.at(-1)!.text;
      return {
        output: `Added flag ${added} on ${target}: ${JSON.stringify(text)}.`,
        summary: `flag ${added} on ${target}`,
      };
    }
    case 'snapshot':
      return snapshot(a, viewer, part, scene, ctx);
    case 'reset':
      return changed(resetView(scene, part), 'Reset the view, clip, colours and selection. Flags are kept.');
  }
}

/** A piece's share of a snapshot as a whole percentage; a sliver that rounds to nothing still shows it is there. */
const percent = (share: number) => (share > 0 && share < 0.005 ? '<1%' : `${Math.round(share * 100)}%`);

/**
 * A picture from the connected viewer: the view in words, then "Visible:" with the largest pieces first, then the
 * flags on hidden pieces. The picture goes to the model only when it can see images. With no viewer, or none that
 * answered, it is an error that says what to do, followed by the view in words, so a model still learns what the
 * picture would have shown.
 */
async function snapshot(a: Args, viewer: Viewer3d, part: Part, scene: Scene, ctx: ToolContext): Promise<ToolResult> {
  const next = a.numbers && a.numbers !== scene.numbers ? { ...scene, numbers: a.numbers } : scene;
  if (next !== scene) viewer.update(next);
  const link = viewer.link;
  if (!link) return { output: `${NO_VIEWER}\n${describeView(next, part)}`, isError: true, summary: 'no viewer' };
  const place = viewer.part === part ? viewer.place : undefined;
  let answer: Awaited<ReturnType<typeof link.snapshot>>;
  try {
    answer = await link.snapshot(next.numbers, ctx.signal);
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    return { output: `${e.message}\n${describeView(next, part)}`, isError: true, summary: 'no snapshot' };
  }
  const visible = [...answer.visible].sort((a, b) => b.share - a.share);
  const shown = visible.slice(0, MAX_VISIBLE_NAMED).map((v) => `${v.name} ${percent(v.share)}`);
  const more = visible.length > MAX_VISIBLE_NAMED ? `, and ${visible.length - MAX_VISIBLE_NAMED} more` : '';
  const lines = [describeView(next, part), `Visible: ${shown.join(', ') || 'nothing'}${more}.`];
  if (answer.hiddenFlags.length) lines.push(`Hidden flags: ${answer.hiddenFlags.join(', ')}.`);
  lines.push(`The snapshot is ${SNAPSHOT.width}x${SNAPSHOT.height} pixels; select near takes a point in it.`);
  // Another part opened while this one was drawn may be the one in the picture, so then it is of no known file.
  const pictureOf = viewer.part === part ? place : undefined;
  const sees = await (ctx.canSeeImages ?? (async () => false))(pictureOf);
  return { output: lines.join('\n'), summary: 'snapshot', ...(sees ? { images: [answer.png], pictureOf } : {}) };
}

/** Runs one call: open reads a file; every other action needs a part. A ModelError is the answer, as an error. */
async function runView3d(a: Args, ctx: ToolContext): Promise<ToolResult> {
  const viewer = ctx.viewer3d;
  if (!viewer) return { output: 'This session has no 3D viewer.', isError: true, summary: 'no viewer' };
  await viewer.settled();
  try {
    if (a.action === 'open') {
      if (!a.path) throw new ModelError('Give path, the part file to open (STEP, IGES, STL, OBJ, PLY, 3MF or glTF).');
      const abs = resolvePath(ctx.cwd, a.path);
      const part = await viewer.open(abs, ctx.signal);
      const shown = displayPath(ctx.cwd, abs);
      return {
        output: `Opened ${shown}.\n${describePart(part)}\nSnapshot with numbers faces to see which face is which.`,
        summary: countOf(part.faces.length, 'face'),
      };
    }
    const { part, scene } = viewer;
    if (!part || !scene) return { output: NO_PART, isError: true, summary: 'no part' };
    return await runOnPart(a, viewer, part, scene, ctx);
  } catch (e) {
    if (e instanceof ModelError) return { output: e.message, isError: true, summary: 'refused' };
    throw e;
  }
}

/**
 * What a view3d call shows the model that must not leave the machine, for the egress guard. open reads its path, as
 * read_file does. Every other action answers about the part the viewer has open (its facts, a picture of it), so it
 * counts as reading that file. Without the viewer (a saved conversation scanned on resume) quail can't tell which
 * file that was, so it taints (fails closed). `secretsOnly` leaves out an ordinary file outside the project (readsOf).
 */
export function view3dReadTaint(
  args: Record<string, unknown>,
  cwd: string,
  viewer?: Viewer3d,
  secretsOnly?: boolean,
): string | undefined {
  if (args.action === 'open') {
    if (typeof args.path !== 'string' || !args.path) return undefined;
    const read = readTaintReason(resolvePath(cwd, args.path), cwd, { secretsOnly });
    return read && `opened ${read} in view3d`;
  }
  if (!viewer) return "used view3d on a 3D part quail can't check now";
  const path = viewer.path;
  if (!path) return undefined;
  const read = readTaintReason(path, cwd, { secretsOnly });
  return read && `looked at ${read} in view3d`;
}

/** The actions that only read the open part and its view; every other one changes them. */
const VIEW3D_READS: ReadonlySet<string> = new Set(['info', 'snapshot']);

/**
 * The `view3d` tool: open a 3D part and work in the viewer the owner also sees. Stateless itself: the part and the
 * scene live in the conversation's Viewer3d (ToolContext.viewer3d), so /code and /chat, which build a new Session,
 * keep them. Every action answers in words, so a model that can't see images can still use it.
 */
export const view3dTool = defineTool({
  name: VIEW3D_TOOL,
  description:
    'Look at a 3D part (STEP, IGES, STL, OBJ, PLY). open a file, then info, view, zoom, pan, clip, color, select and flag pieces named like f12, e40, v7. snapshot shows the view. Every action answers in words.',
  schema: z.object({
    action: z.enum(ACTIONS),
    path: z.string().optional().describe('open: the part file'),
    target: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Pieces like f12, e40, v7 (several with commas), or part'),
    preset: z.enum(['front', 'back', 'left', 'right', 'top', 'bottom', 'iso']).optional(),
    azimuth: z.number().optional().describe('view: degrees around, 0 front, 90 right'),
    elevation: z.number().optional().describe('view: degrees up, 90 top'),
    factor: z.number().optional().describe('zoom: 2 is closer, 0.5 farther'),
    direction: z.enum(['left', 'right', 'up', 'down']).optional().describe('pan'),
    amount: z.number().optional().describe('pan: share of the view, default 0.25'),
    axis: z.enum(['x', 'y', 'z']).optional().describe('clip'),
    position: z
      .union([z.number(), z.string()])
      .optional()
      .describe('clip: 0 to 1 through the part, or a percentage like 50%'),
    flip: z.boolean().optional().describe('clip: keep the part above the cut'),
    off: z.boolean().optional().describe('clip off, color reset, select clear'),
    color: z.string().optional().describe('A name like red or steel, or #rrggbb'),
    near: z.string().optional().describe('select: "x,y" pixel of the last snapshot'),
    kind: z.enum(['face', 'edge', 'vertex']).optional().describe('select near: what to take'),
    text: z.string().optional().describe('flag text'),
    id: z.number().int().optional().describe('flag id'),
    remove: z.boolean().optional().describe('flag: remove the flag id'),
    numbers: z.enum(['faces', 'edges', 'vertices', 'none']).optional().describe('snapshot: piece numbers to draw'),
  }),
  risk: 'safe',
  traits: traitsFor({ underReadRules: true, sharesPictures: true }),
  fixArgs: (a) => fixView3dArgs(a as Args),
  label: (a) => {
    const args = a as Args;
    const detail = args.action === 'open' ? args.path : args.target !== undefined ? String(args.target) : args.preset;
    return detail ? `${args.action} ${detail}` : args.action;
  },
  // Every action reads a file, as read_file does: open its path, the rest the part the viewer has open. Deny and ask
  // rules match that file through its traits (underReadRules) and ruleTarget; a secret location asks.
  ruleTarget: (a, ctx) => (a.action === 'open' ? undefined : ctx.viewer3d?.path),
  alwaysAsk: (a, ctx) => {
    const path = a.action === 'open' ? (a.path ? resolvePath(ctx.cwd, a.path) : undefined) : ctx.viewer3d?.path;
    return path ? secretPathReason(path, ctx.cwd) : undefined;
  },
  // Checking after a change is how the model sees what it did, so info and snapshot aren't a loop when repeated.
  rereads: (a) => VIEW3D_READS.has(String(a.action)),
  changes: (a) => !VIEW3D_READS.has(String(a.action)),
  run: (args, ctx) => runView3d(args as Args, ctx),
});
