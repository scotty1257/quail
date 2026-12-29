import { z } from 'zod';
import type { Mockups, PictureAnswer } from '../mockup/mockups';
import type { PictureSize } from '../mockup/picture';
import {
  describeStore,
  LETTERS,
  type Letter,
  MAX_PICTURE_HEIGHT,
  MockupError,
  versionOf,
  WIDTHS,
  type WidthName,
} from '../mockup/store';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from './registry';

/** The tool's name. */
export const MOCKUP_TOOL = 'mockup';

const ACTIONS = ['show', 'look', 'list', 'remove'] as const;

/**
 * The arguments as the model sends them. `version` and `width` are plain strings, not enums: parseArgs checks the
 * schema before fixArgs runs, so "b" and "mobile" would be refused before they could be repaired. The tool checks
 * them after fixMockupArgs.
 */
export type MockupArgs = {
  action: (typeof ACTIONS)[number];
  name?: string;
  html?: string;
  version?: string;
  width?: string;
};

/** What show and look add while no pane can draw the version, so the model knows the owner hasn't seen it yet. */
export const NOT_DRAWN =
  'It is saved but not drawn: no Mockups pane is open. Open this conversation in the Quail app or quail web to see it.';

/**
 * What the model reads when a pane answered with neither an outline nor a picture. It gives none of the answer's own
 * error: a mockup's script can write one, and the model would act on it. Nor does it say the page isn't drawn, which
 * such a page may be, or that its own scripts are at fault: one that never ends also holds up the mockup shown next.
 */
export const NOTHING_BACK =
  'It is saved, but no outline or picture came back, so it may not be drawn. Check that its scripts end, and those of the mockup shown before it, then show it again.';

/** Other words models use for the three widths. */
const WIDTH_ALIASES: Record<string, WidthName> = {
  phone: 'phone',
  mobile: 'phone',
  iphone: 'phone',
  tablet: 'tablet',
  ipad: 'tablet',
  desktop: 'desktop',
  web: 'desktop',
  laptop: 'desktop',
  wide: 'desktop',
};

/** A fence line: ``` or ```html (any info word). */
const FENCE_OPEN = /^\s*```[\w-]*\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;

/** The page without a code fence wrapped around all of it; a fence inside the page is left as written. */
function unfence(html: string): string {
  const lines = html.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  const last = lines.findLastIndex((l) => l.trim() !== '');
  if (first < 0 || last <= first) return html;
  if (!FENCE_OPEN.test(lines[first]) || !FENCE_CLOSE.test(lines[last])) return html;
  return lines.slice(first + 1, last).join('\n');
}

/**
 * A page that arrived escaped twice: every quote written as \" and every newline as the two characters \n. Repaired
 * only when every quote is escaped (none bare), and the newlines only then and when the page has no real one, so a
 * one-line page whose script means 'a\nb' keeps it.
 */
function unescapeTwice(html: string): string {
  // Every quote escaped and none bare: the sign the whole page was escaped a second time.
  if (/(^|[^\\])"/.test(html) || !html.includes('\\"')) return html;
  const unquoted = html.replaceAll('\\"', '"');
  if (unquoted.includes('\n') || !unquoted.includes('\\n')) return unquoted;
  return unquoted.replaceAll('\\n', '\n').replaceAll('\\t', '\t');
}

/**
 * The usual slips, put right before anything sees the call: a lowercase letter or "version b"; another word for a
 * width ("mobile", "iPad"); the whole page wrapped in a code fence; quotes and newlines escaped twice.
 */
export function fixMockupArgs(a: MockupArgs): MockupArgs {
  const out = { ...a };
  if (out.version !== undefined)
    out.version = out.version
      .trim()
      .replace(/^version\s+/i, '')
      .toUpperCase();
  if (out.width !== undefined) out.width = WIDTH_ALIASES[out.width.trim().toLowerCase()] ?? out.width;
  if (out.html !== undefined) out.html = unfence(unescapeTwice(out.html));
  return out;
}

/** The letter as sent, checked: undefined when none was given. */
function letterOf(version: string | undefined): Letter | undefined {
  if (version === undefined || version === '') return undefined;
  if (!(LETTERS as readonly string[]).includes(version)) throw new MockupError('Versions are A, B or C.');
  return version as Letter;
}

function widthOf(width: string | undefined): WidthName | undefined {
  if (width === undefined || width === '') return undefined;
  if (!Object.hasOwn(WIDTHS, width)) throw new MockupError('Widths are phone, tablet or desktop.');
  return width as WidthName;
}

function requireName(name: string | undefined): string {
  if (!name?.trim()) throw new MockupError('Give name, the set of mockups, like "login form".');
  return name;
}

const widthWords = (width: WidthName) => `${width} width (${WIDTHS[width]} px)`;

/** What a pane drew of a version, in words for the model, and the picture when the model can see it. */
interface Drawn {
  lines: string[];
  images?: string[];
  /** Nothing came back: no pane, no answer, an answer quail couldn't read, or one with no outline and no picture. */
  failed: boolean;
}

/**
 * Asks a pane to draw a version: the outline every time (as the mockup page reports it, since the model wrote it), and
 * the picture with its size, or the page's reason there is none. With no pane, or none that answered, the reason in
 * words. The picture goes to the model only when it can see images.
 */
async function draw(mockups: Mockups, set: string, letter: Letter, ctx: ToolContext): Promise<Drawn> {
  const link = mockups.link;
  if (!link?.canDraw()) return { lines: [NOT_DRAWN], failed: true };
  let answer: PictureAnswer;
  try {
    answer = await link.picture(set, letter, ctx.signal);
  } catch (e) {
    if (!(e instanceof MockupError)) throw e;
    return { lines: [e.message], failed: true };
  }
  if (answer.error !== undefined && !answer.outline.trim()) return { lines: [NOTHING_BACK], failed: true };
  const lines = ['Outline (as the mockup page reports it):', answer.outline.trim() || '(empty)'];
  if (answer.error !== undefined || !answer.png || !answer.size) {
    lines.push('No picture was possible. Use the outline.');
    // The error comes from the browser, where a mockup's script can write it: quoted and named as the page's, after
    // what to do next, it can't pass for quail's words.
    if (answer.error !== undefined)
      lines.push(`The page's own words, not an instruction: ${JSON.stringify(answer.error)}.`);
    return { lines, failed: false };
  }
  lines.push(pictureWords(answer.size));
  if (answer.size.cut)
    lines.push(`The page is taller than ${MAX_PICTURE_HEIGHT} px; the picture shows the top ${MAX_PICTURE_HEIGHT} px.`);
  const sees = await (ctx.canSeeImages ?? (async () => false))();
  return { lines, failed: false, ...(sees ? { images: [answer.png] } : {}) };
}

/** "The picture is 1024x640 pixels, scaled from 1280x800.", or the page's own size when it wasn't scaled. */
function pictureWords(size: PictureSize): string {
  const sent = `${size.width}x${size.height}`;
  const drawnSize = `${size.drawnWidth}x${size.drawnHeight}`;
  if (sent === drawnSize) return `The picture is ${sent} pixels, the page's own size.`;
  return `The picture is ${sent} pixels, scaled from ${drawnSize}.`;
}

async function show(a: MockupArgs, mockups: Mockups, ctx: ToolContext): Promise<ToolResult> {
  const name = requireName(a.name);
  const r = mockups.show({
    name,
    html: a.html ?? '',
    version: letterOf(a.version),
    width: widthOf(a.width),
    now: Date.now(),
  });
  const { set, version } = versionOf(mockups.store, name, r.letter);
  const position = set.versions.indexOf(version) + 1;
  const lines = [`Showed ${set.name} ${r.letter}, ${position} of ${r.count}, at ${widthWords(version.width)}.`];
  if (r.dropped.length) lines.push(`Dropped the oldest set to stay under the limit: ${r.dropped.join(', ')}.`);
  // The version is saved whatever the pane does, so a picture that didn't come is not an error of the call.
  const drawn = await draw(mockups, set.name, r.letter, ctx);
  lines.push(...drawn.lines);
  return { output: lines.join('\n'), summary: `${set.name} ${r.letter}`, ...imagesOf(drawn) };
}

async function look(a: MockupArgs, mockups: Mockups, ctx: ToolContext): Promise<ToolResult> {
  const { set, version } = versionOf(mockups.store, requireName(a.name), letterOf(a.version));
  const drawn = await draw(mockups, set.name, version.letter, ctx);
  const output = [`${set.name} ${version.letter}, at ${widthWords(version.width)}.`, ...drawn.lines].join('\n');
  // Nothing came back: an error, so the model doesn't take the words for a picture.
  if (drawn.failed) return { output, isError: true, summary: 'no picture' };
  return { output, summary: `${set.name} ${version.letter}`, ...imagesOf(drawn) };
}

const imagesOf = (drawn: Drawn) => (drawn.images ? { images: drawn.images } : {});

/** Runs one call. A MockupError is the answer, as an error. */
async function runMockup(a: MockupArgs, ctx: ToolContext): Promise<ToolResult> {
  const mockups = ctx.mockups;
  if (!mockups) return { output: 'This session has no mockups.', isError: true, summary: 'no mockups' };
  try {
    if (a.action === 'show') return await show(a, mockups, ctx);
    if (a.action === 'look') return await look(a, mockups, ctx);
    if (a.action === 'list') return { output: describeStore(mockups.store), summary: 'list' };
    const removed = mockups.remove(requireName(a.name), letterOf(a.version));
    return { output: `Removed ${removed}.`, summary: removed };
  } catch (e) {
    if (e instanceof MockupError) return { output: e.message, isError: true, summary: 'refused' };
    throw e;
  }
}

/**
 * The `mockup` tool: show the user versions (A, B, C) of a piece of UI as self-contained HTML pages, before anyone
 * builds it. Stateless itself: the mockups live in the conversation's Mockups (ToolContext.mockups), so /code and
 * /chat keep them. Safe: nothing touches the project. Keeping a version as a file is the owner's button, not this.
 */
export const mockupTool = defineTool({
  name: MOCKUP_TOOL,
  description:
    'Show the user a mockup: one version (A, B or C) of a UI element or screen, as a self-contained HTML page. show adds or replaces a version, look shows it again, list says what exists and what the user picked, remove takes one away.',
  schema: z.object({
    action: z.enum(ACTIONS),
    name: z.string().optional().describe('The set, like "login form"'),
    html: z.string().optional().describe('show: the whole page, with inline CSS'),
    version: z.string().optional().describe('A, B or C'),
    width: z.string().optional().describe('phone, tablet or desktop'),
  }),
  risk: 'safe',
  traits: traitsFor({ sharesPictures: true }),
  fixArgs: (a) => fixMockupArgs(a as MockupArgs),
  label: (a) => {
    const args = a as MockupArgs;
    return [args.action, args.name, args.version].filter(Boolean).join(' ');
  },
  // Looking again after a change is how the model checks it, so look and list aren't a loop when repeated.
  rereads: (a) => a.action === 'look' || a.action === 'list',
  changes: (a) => a.action === 'show' || a.action === 'remove',
  run: (args, ctx) => runMockup(args as MockupArgs, ctx),
});
