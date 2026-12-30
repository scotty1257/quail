import { readFile, stat } from 'node:fs/promises';
import { basename, relative } from 'node:path';
import { drawn } from '../images/follow';
import { readPicture } from '../images/library';
import type { Pictures } from '../images/pictures';
import { stopped } from '../images/server';
import { resolvePath } from '../pathutil';
import type { ToolContext, ToolDef, ToolResult } from './registry';
import { readTaintReason } from './sensitive';
import { MAX_TOOL_IMAGE_BYTES, saveToolImage } from './toolimages';
import { traitsFor } from './traits';

/** `generate_image` where the pictures are drawn on this Mac (src/images). Nothing here can send anything out. */

/** A picture to edit. Throws a sentence when it can't be used; what kind it is shows when it is drawn from. */
async function readSource(cwd: string, path: string): Promise<Buffer> {
  const abs = resolvePath(cwd, path);
  const info = await stat(abs).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`Image not found: ${path}.`);
  if (info.size > MAX_TOOL_IMAGE_BYTES) throw new Error(`${path} is over 20 MB, more than quail can edit.`);
  return readFile(abs);
}

/** Draws the picture, keeps it in the library and saves it in the project, where the model can use it. */
async function draw(
  { prompt, image }: { prompt: string; image?: string },
  { cwd, signal, progress }: ToolContext,
  pictures: Pictures,
): Promise<ToolResult> {
  const source = image ? await readSource(cwd, image) : undefined;
  const { id } = await drawn(pictures, { prompt, shape: 'square', quality: 'quick', source }, { signal, progress });
  // The turn was stopped as the picture was kept: the project gets none of it.
  if (signal.aborted) throw stopped();
  const bytes = readPicture(id, 'full');
  if (!bytes) throw new Error('The picture was deleted before it was saved in the project.');
  const saved = saveToolImage(cwd, bytes);
  return {
    output: `Saved the picture to ${relative(cwd, saved.path)}.`,
    summary: basename(saved.path),
    shownImages: [saved],
  };
}

/** Why there is no picture, for the model to tell the owner. */
function notDrawn(e: unknown): ToolResult {
  if (e instanceof Error && e.name === 'AbortError')
    return { output: 'The user stopped the drawing.', summary: 'stopped', isError: true };
  return { output: e instanceof Error ? e.message : String(e), summary: 'not drawn', isError: true };
}

/**
 * `hosted`, the tool that asks OpenRouter, as it is where the pictures are drawn here. The model is told the same of
 * both. This one costs nothing and sends nothing, so it asks nothing, also in a conversation that has read a secret. A
 * secret picture to edit still asks, and the rules for read_file still cover it. It is no tool of its own to the
 * registry (defineTool), so code that has only the name goes by the traits of the one that sends.
 */
export function drawnHere(hosted: ToolDef, pictures: () => Pictures): ToolDef {
  return {
    ...hosted,
    // A write in plan mode, which refuses those: the picture is a new file in the project. A saved call has no context.
    risk: (_, ctx: ToolContext | undefined) => (ctx?.planMode ? 'write' : 'safe'),
    // Measured although its risk is none that writes: the file is quail's, for /rewind and for what a subagent leaves.
    traits: traitsFor({ pathIs: 'file', underReadRules: true, measured: 'always' }),
    // A copy of the picture lies in the project afterwards, where nothing shows what it was made from.
    readTaint: ({ image }, cwd, secretsOnly) => {
      const read = typeof image === 'string' && readTaintReason(resolvePath(cwd, image), cwd, { secretsOnly });
      return read ? `read ${read}` : undefined;
    },
    async run(args, ctx) {
      try {
        return await draw(args as { prompt: string; image?: string }, ctx, pictures());
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        return notDrawn(e);
      }
    },
  };
}
